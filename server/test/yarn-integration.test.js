'use strict';

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');

process.env.PORT = '0';
const { server, wss, yarnState } = require('../server.js');

let baseUrl;

function openClient(station) {
  const ws = new WebSocket(baseUrl + '/ws');
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    const hit = waiters.find((w) => w.pred(msg));
    if (hit) {
      clearTimeout(hit.timer);
      waiters.splice(waiters.indexOf(hit), 1);
      hit.resolve(msg);
    } else {
      inbox.push(msg);
    }
  });

  function waitFor(pred, timeoutMs) {
    const found = inbox.find(pred);
    if (found) {
      inbox.splice(inbox.indexOf(found), 1);
      return Promise.resolve(found);
    }
    return new Promise((resolve, reject) => {
      const w = { pred, resolve, timer: null };
      w.timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(w), 1);
        reject(new Error('等待消息超时 (' + (timeoutMs || 4000) + 'ms)'));
      }, timeoutMs || 4000);
      w.reject = reject;
      waiters.push(w);
    });
  }

  return new Promise((resolve, reject) => {
    ws.once('open', async () => {
      ws.send(JSON.stringify({ type: 'hello', author: station }));
      try {
        const snap = await waitFor((m) => m.type === 'snapshot');
        resolve({ ws, waitFor, snap });
      } catch (e) {
        reject(e);
      }
    });
    ws.once('error', reject);
  });
}

function req(ws, type, body) {
  const reqId = 'req-' + Math.random().toString(36).slice(2, 10);
  ws.send(JSON.stringify(Object.assign({ type, reqId }, body)));
  return reqId;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = 'ws://127.0.0.1:' + server.address().port;
});

after(async () => {
  wss.close();
  await new Promise((resolve) => server.close(resolve));
});

describe('备纱 WS：库存同步与两工位争用一筒', () => {
  test('hello 快照带 yarn；录入纱筒后另一工位收到 inventory 广播', async () => {
    const a = await openClient('A');
    const b = await openClient('B');
    assert.ok(Array.isArray(a.snap.yarn.cones), '快照应包含 yarn.cones');

    const reqId = req(a.ws, 'yarn:upsertCone', {
      cone: { tubeId: 'WS-SYNC-1', color: 'gold', dyeLot: 'L', remainingCm: 10 }
    });
    const mutation = await a.waitFor((m) => m.type === 'yarn:mutationResult' && m.reqId === reqId);
    assert.strictEqual(mutation.ok, true);

    const inv = await b.waitFor((m) => m.type === 'yarn:inventory' &&
      m.yarn.cones.some((c) => c.tubeId === 'WS-SYNC-1'));
    assert.ok(inv.yarn.cones.some((c) => c.remainingCm === 10));

    // 非法录入返回 yarn:error 且带 reqId
    const badReq = req(a.ws, 'yarn:upsertCone', { cone: { tubeId: '', color: 'gold', dyeLot: 'L', remainingCm: 1 } });
    const errMsg = await a.waitFor((m) => m.type === 'yarn:error' && m.reqId === badReq);
    assert.match(errMsg.reason, /筒号/);

    a.ws.close();
    b.ws.close();
  });

  test('同染批分筒试配 + 两工位争用一筒 + 确认幂等重放 + 改图退回 + 按现状重算成功', async () => {
    const a = await openClient('A');
    const b = await openClient('B');

    // 把整图刷成 gold（576 格），保证用量确定
    const allCells = [];
    for (let r = 0; r < 24; r++) for (let c = 0; c < 24; c++) allCells.push({ row: r, col: c });
    const paintId = 'ws-yarn-allgold';
    a.ws.send(JSON.stringify({
      type: 'op', op: { id: paintId, type: 'paint', author: 'A', color: 'gold', cells: allCells }
    }));
    await a.waitFor((m) => m.type === 'ack' && m.opId === paintId);
    await wait(80); // 让广播/状态稳定

    /* ---- 场景一：同染批分筒 ---- */
    for (const [tube, rem] of [['WS-SPLIT-1', 576], ['WS-SPLIT-2', 576]]) {
      const rid = req(a.ws, 'yarn:upsertCone', {
        cone: { tubeId: tube, color: 'gold', dyeLot: 'WS-SPLIT-LOT', remainingCm: rem }
      });
      await a.waitFor((m) => m.type === 'yarn:mutationResult' && m.reqId === rid);
    }
    // 指定该染批，两片每格 1cm → 每片 576，必须分两筒
    const trialSplitReq = req(a.ws, 'yarn:trial', {
      pieces: [{ lengthCm: 1 }, { lengthCm: 1 }],
      lots: { gold: 'WS-SPLIT-LOT' }
    });
    const trialSplitMsg = await a.waitFor((m) => m.type === 'yarn:trialResult' && m.reqId === trialSplitReq);
    const splitPlan = trialSplitMsg.trial.plan;
    assert.strictEqual(splitPlan.feasible, true, '同染批两筒应可分配');
    const goldColor = splitPlan.colors.find((c) => c.color === 'gold');
    assert.strictEqual(goldColor.dyeLot, 'WS-SPLIT-LOT');
    assert.deepStrictEqual(goldColor.assignments.map((x) => x.coneId).sort(),
      ['WS-SPLIT-1', 'WS-SPLIT-2']);
    assert.ok(goldColor.assignments.every((x) => x.amountCm === 576));

    const cfmSplitReq = req(a.ws, 'yarn:confirm', {
      confirmId: 'WS-CFM-SPLIT-1', trialId: trialSplitMsg.trial.id
    });
    const cfmSplit = await a.waitFor((m) => m.type === 'yarn:confirmResult' && m.reqId === cfmSplitReq);
    assert.strictEqual(cfmSplit.result.status, 'confirmed');
    assert.strictEqual(yarnState.cones['WS-SPLIT-1'].remainingCm, 0);
    assert.strictEqual(yarnState.cones['WS-SPLIT-2'].remainingCm, 0);

    /* ---- 场景二：两工位争用一筒（600cm，仅够一单 576） ---- */
    const coneRid = req(a.ws, 'yarn:upsertCone', {
      cone: { tubeId: 'WS-CONTEND-1', color: 'gold', dyeLot: 'WS-C-LOT', remainingCm: 600 }
    });
    await a.waitFor((m) => m.type === 'yarn:mutationResult' && m.reqId === coneRid);
    // 确保 B 已收到该筒广播后再试配
    await b.waitFor((m) => m.type === 'yarn:inventory' &&
      m.yarn.cones.some((c) => c.tubeId === 'WS-CONTEND-1')).catch(() => {});

    const trialAReq = req(a.ws, 'yarn:trial', { pieces: [{ lengthCm: 1 }], lots: { gold: 'WS-C-LOT' } });
    const trialAMsg = await a.waitFor((m) => m.type === 'yarn:trialResult' && m.reqId === trialAReq);
    assert.strictEqual(trialAMsg.trial.plan.feasible, true);

    const trialBReq = req(b.ws, 'yarn:trial', { pieces: [{ lengthCm: 1 }], lots: { gold: 'WS-C-LOT' } });
    const trialBMsg = await b.waitFor((m) => m.type === 'yarn:trialResult' && m.reqId === trialBReq);
    assert.strictEqual(trialBMsg.trial.plan.feasible, true, 'B 试配时 A 尚未扣纱，也应可行');

    // A 先确认 → 成功，余 24
    const cfmAReq = req(a.ws, 'yarn:confirm', { confirmId: 'WS-CFM-A-1', trialId: trialAMsg.trial.id });
    const cfmA = await a.waitFor((m) => m.type === 'yarn:confirmResult' && m.reqId === cfmAReq);
    assert.strictEqual(cfmA.result.status, 'confirmed');
    assert.strictEqual(yarnState.cones['WS-CONTEND-1'].remainingCm, 24);

    // B 确认自己的原方案 → 余量不足，整单退回
    const cfmBReq = req(b.ws, 'yarn:confirm', { confirmId: 'WS-CFM-B-1', trialId: trialBMsg.trial.id });
    const cfmB = await b.waitFor((m) => m.type === 'yarn:confirmResult' && m.reqId === cfmBReq);
    assert.strictEqual(cfmB.result.status, 'rejected');
    assert.strictEqual(cfmB.result.code, 'cones_unavailable');
    assert.ok(cfmB.result.coneProblems.some((p) => p.coneId === 'WS-CONTEND-1' && p.shortageCm === 552));
    assert.strictEqual(yarnState.cones['WS-CONTEND-1'].remainingCm, 24, '退回后余量不变');

    // B 重发同次确认（同一 confirmId）→ 查原退回结果，仍不动账
    const replayBReq = req(b.ws, 'yarn:confirm', { confirmId: 'WS-CFM-B-1', trialId: trialBMsg.trial.id });
    const replayB = await b.waitFor((m) => m.type === 'yarn:confirmResult' && m.reqId === replayBReq);
    assert.strictEqual(replayB.replay, true);
    assert.strictEqual(replayB.result.code, 'cones_unavailable');
    assert.strictEqual(yarnState.cones['WS-CONTEND-1'].remainingCm, 24);

    // A 重发同次确认 → 原成功结果重放，不二次扣减
    const replayAReq = req(a.ws, 'yarn:confirm', { confirmId: 'WS-CFM-A-1', trialId: trialAMsg.trial.id });
    const replayA = await a.waitFor((m) => m.type === 'yarn:confirmResult' && m.reqId === replayAReq);
    assert.strictEqual(replayA.replay, true);
    assert.strictEqual(replayA.result.status, 'confirmed');
    assert.strictEqual(yarnState.cones['WS-CONTEND-1'].remainingCm, 24);

    // B 按现状重算 → 24 < 576，gold 被标出配不齐
    const reTrialReq = req(b.ws, 'yarn:trial', { pieces: [{ lengthCm: 1 }], lots: { gold: 'WS-C-LOT' } });
    const reTrial = await b.waitFor((m) => m.type === 'yarn:trialResult' && m.reqId === reTrialReq);
    assert.strictEqual(reTrial.trial.plan.feasible, false);
    assert.deepStrictEqual(reTrial.trial.plan.shortColors, ['gold']);

    /* ---- 场景三：试配后改图 → 用量不一致退回；按现状重算并补充库存后成功 ---- */
    const g2 = req(a.ws, 'yarn:upsertCone', {
      cone: { tubeId: 'WS-G2', color: 'gold', dyeLot: 'WS-G2-LOT', remainingCm: 100000 }
    });
    await a.waitFor((m) => m.type === 'yarn:mutationResult' && m.reqId === g2);
    const c1 = req(a.ws, 'yarn:upsertCone', {
      cone: { tubeId: 'WS-C1', color: 'crimson', dyeLot: 'WS-C1-LOT', remainingCm: 100000 }
    });
    await a.waitFor((m) => m.type === 'yarn:mutationResult' && m.reqId === c1);

    // B 在“全金”现状下试配（自动染批：WS-G2-LOT 的大筒可行）
    const t2req = req(b.ws, 'yarn:trial', { pieces: [{ lengthCm: 1 }] });
    const t2 = await b.waitFor((m) => m.type === 'yarn:trialResult' && m.reqId === t2req);
    assert.strictEqual(t2.trial.plan.feasible, true);
    assert.strictEqual(t2.trial.usage.gold, 576);

    // 试配期间照常改图：A 把两格改成 crimson
    a.ws.send(JSON.stringify({
      type: 'op',
      op: { id: 'ws-yarn-change-2', type: 'paint', author: 'A', color: 'crimson',
        cells: [{ row: 3, col: 3 }, { row: 3, col: 4 }] }
    }));
    await a.waitFor((m) => m.type === 'ack' && m.opId === 'ws-yarn-change-2');
    await wait(80);

    const cfmCReq = req(b.ws, 'yarn:confirm', { confirmId: 'WS-CFM-C-1', trialId: t2.trial.id });
    const cfmC = await b.waitFor((m) => m.type === 'yarn:confirmResult' && m.reqId === cfmCReq);
    assert.strictEqual(cfmC.result.status, 'rejected');
    assert.strictEqual(cfmC.result.code, 'usage_changed');
    assert.strictEqual(yarnState.cones['WS-G2'].remainingCm, 100000, '用量变化退回不得扣纱');

    // 按现状重算：gold 574、crimson 2，两色都有筒 → 可行并确认成功
    const t3req = req(b.ws, 'yarn:trial', { pieces: [{ lengthCm: 1 }] });
    const t3 = await b.waitFor((m) => m.type === 'yarn:trialResult' && m.reqId === t3req);
    assert.strictEqual(t3.trial.usage.gold, 574);
    assert.strictEqual(t3.trial.usage.crimson, 2);
    assert.strictEqual(t3.trial.plan.feasible, true);

    const cfmDReq = req(b.ws, 'yarn:confirm', { confirmId: 'WS-CFM-D-1', trialId: t3.trial.id });
    const cfmD = await b.waitFor((m) => m.type === 'yarn:confirmResult' && m.reqId === cfmDReq);
    assert.strictEqual(cfmD.result.status, 'confirmed');
    assert.strictEqual(yarnState.cones['WS-G2'].remainingCm, 100000 - 574);
    assert.strictEqual(yarnState.cones['WS-C1'].remainingCm, 100000 - 2);

    a.ws.close();
    b.ws.close();
  });

  test('真并发：A/B 同一拍发出确认，恰好一单成功一单整单退回，余额只扣一次', async () => {
    const a = await openClient('A');
    const b = await openClient('B');

    const rid = req(a.ws, 'yarn:upsertCone', {
      cone: { tubeId: 'WS-RACE-1', color: 'gold', dyeLot: 'WS-RACE-LOT', remainingCm: 600 }
    });
    await a.waitFor((m) => m.type === 'yarn:mutationResult' && m.reqId === rid);

    // 当前图已被前一测试改为 gold 574 + crimson 2；指定染批后只有 gold 需求，574 ≤ 600
    const taReq = req(a.ws, 'yarn:trial', { pieces: [{ lengthCm: 1 }], lots: { gold: 'WS-RACE-LOT' } });
    const ta = await a.waitFor((m) => m.type === 'yarn:trialResult' && m.reqId === taReq);
    const tbReq = req(b.ws, 'yarn:trial', { pieces: [{ lengthCm: 1 }], lots: { gold: 'WS-RACE-LOT' } });
    const tb = await b.waitFor((m) => m.type === 'yarn:trialResult' && m.reqId === tbReq);
    assert.strictEqual(ta.trial.plan.feasible, true);
    assert.strictEqual(tb.trial.plan.feasible, true);

    // 同一拍把两个确认帧都发出去（不先等 A 结果），服务端同步处理保证只有一单扣成功
    const idA = 'WS-RACE-CFM-A';
    const idB = 'WS-RACE-CFM-B';
    const pA = a.waitFor((m) => m.type === 'yarn:confirmResult' && m.result && m.result.confirmId === idA);
    const pB = b.waitFor((m) => m.type === 'yarn:confirmResult' && m.result && m.result.confirmId === idB);
    req(a.ws, 'yarn:confirm', { confirmId: idA, trialId: ta.trial.id });
    req(b.ws, 'yarn:confirm', { confirmId: idB, trialId: tb.trial.id });
    const [ra, rb] = await Promise.all([pA, pB]);

    const statuses = [ra.result.status, rb.result.status].sort();
    assert.deepStrictEqual(statuses, ['confirmed', 'rejected'], '必须恰好一成一败');
    const aWon = ra.result.status === 'confirmed';
    const winner = aWon ? ra : rb;
    const loser = aWon ? rb : ra;
    assert.strictEqual(loser.result.code, 'cones_unavailable');
    // gold 格数为 574（前一测试的改色结果），扣后 600-574=26
    assert.strictEqual(yarnState.cones['WS-RACE-1'].remainingCm, 26);
    assert.ok(winner.result.deductions.some((d) => d.coneId === 'WS-RACE-1' && d.amountCm === 574));

    // 输家同号重放仍是原退回；赢家同号重放仍是原成功；余额始终 26
    const loserClient = aWon ? b : a;
    const winnerClient = aWon ? a : b;
    const loserTrialId = aWon ? tb.trial.id : ta.trial.id;
    const winnerTrialId = aWon ? ta.trial.id : tb.trial.id;

    const loserReplayReq = req(loserClient.ws, 'yarn:confirm', {
      confirmId: loser.result.confirmId, trialId: loserTrialId
    });
    const replayLoser = await loserClient.waitFor((m) =>
      m.type === 'yarn:confirmResult' && m.reqId === loserReplayReq);
    assert.strictEqual(replayLoser.replay === true, true);
    assert.strictEqual(replayLoser.result.code, 'cones_unavailable');

    const winnerReplayReq = req(winnerClient.ws, 'yarn:confirm', {
      confirmId: winner.result.confirmId, trialId: winnerTrialId
    });
    const replayWinner = await winnerClient.waitFor((m) =>
      m.type === 'yarn:confirmResult' && m.reqId === winnerReplayReq);
    assert.strictEqual(replayWinner.replay, true);
    assert.strictEqual(replayWinner.result.status, 'confirmed');
    assert.strictEqual(yarnState.cones['WS-RACE-1'].remainingCm, 26);

    a.ws.close();
    b.ws.close();
  });
});
