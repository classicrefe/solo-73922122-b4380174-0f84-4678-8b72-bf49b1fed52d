#!/usr/bin/env node
/*
 * 试织备纱 · 实测脚本（对已运行的服务端跑真实 WebSocket 流程）。
 *
 * 重点实测题目要求的两件事：
 *   A. 同染批分筒：同一色号同一染批的两个筒共同配齐两片样（每片不可拆筒）。
 *   B. 两工位争用一筒纱：A/B 都试配成功，A 先确认扣足后，B 确认被拒、余量不变，
 *      且 B 重发同一确认号只能查到原退回结果。
 * 另测：试配后改图导致用量变化 → 整单退回；按现状重算补筒后成功。
 *
 * 用法：node scripts/yarn-check.js [baseUrl]   默认 http://127.0.0.1:8080
 */
'use strict';

const WebSocket = require('ws');
const http = require('http');

const base = process.argv[2] || 'http://127.0.0.1:8080';
const wsBase = base.replace(/^http/, 'ws') + '/ws';
const run = Date.now().toString(36);

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log('  \x1b[32m✓\x1b[0m ' + name);
  else {
    failures += 1;
    console.error('  \x1b[31m✗ ' + name + '\x1b[0m' + (extra ? ' -> ' + extra : ''));
  }
}
function section(t) { console.log('\n\x1b[1m' + t + '\x1b[0m'); }

function openStation(station) {
  const ws = new WebSocket(wsBase);
  ws.messages = [];
  ws.on('message', (raw) => ws.messages.push(JSON.parse(raw.toString())));
  return new Promise((resolve, reject) => {
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'hello', author: station }));
      waitFor(ws, 'snapshot').then(() => resolve(ws)).catch(reject);
    });
    ws.once('error', reject);
  });
}

function waitFor(ws, type, pred, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('等待 ' + type + ' 超时')), timeoutMs || 5000);
    const tick = () => {
      const i = ws.messages.findIndex((m) => m.type === type && (!pred || pred(m)));
      if (i >= 0) { clearTimeout(t); resolve(ws.messages.splice(i, 1)[0]); }
      else setTimeout(tick, 10);
    };
    tick();
  });
}

let reqSeq = 0;
function request(ws, type, body) {
  const reqId = 'live-' + run + '-' + (++reqSeq);
  ws.send(JSON.stringify(Object.assign({ type, reqId }, body)));
  return waitFor(ws, type === 'yarn:trial' ? 'yarn:trialResult'
    : type === 'yarn:confirm' ? 'yarn:confirmResult'
    : 'yarn:mutationResult', (m) => m.reqId === reqId);
}

async function addCone(ws, tubeId, color, dyeLot, remainingCm) {
  const m = await request(ws, 'yarn:upsertCone', {
    cone: { tubeId, color, dyeLot, remainingCm }
  });
  if (!m.ok) throw new Error('录入纱筒失败: ' + JSON.stringify(m));
  return m.yarn.cones.find((c) => c.tubeId === tubeId);
}

function coneFromMsg(msg, tubeId) {
  return (msg.yarn && msg.yarn.cones || []).find((c) => c.tubeId === tubeId);
}

function printPiecePlan(trial) {
  trial.plan.pieces.forEach((p) => {
    console.log('    第' + p.piece + '片（每格' + p.lengthCm + 'cm）:');
    p.items.forEach((it) => {
      if (it.status === 'ok') {
        console.log('      ' + it.color + ' ' + it.count + '格×' + it.lengthCm +
          '=' + it.amountCm + 'cm → 筒 ' + it.coneId + '（染批 ' + it.dyeLot + '）');
      } else {
        console.log('      \x1b[31m' + it.color + ' ' + it.count + '格×' + it.lengthCm +
          '=' + it.amountCm + 'cm → 配不齐，标出色号 ' + it.color + '\x1b[0m');
      }
    });
  });
}

(async () => {
  // 0. 健康检查
  await new Promise((resolve, reject) => {
    http.get(base + '/healthz', (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        check('GET /healthz 200', res.statusCode === 200, body);
        resolve();
      });
    }).on('error', reject);
  });

  const A = await openStation('A');
  const B = await openStation('B');
  console.log('  工位 A/B 已连接并拿到含 yarn 库存的快照');

  // 统一把整图刷成 gold（576 格），用量确定为 576cm（1cm/格/片）
  const allCells = [];
  for (let r = 0; r < 24; r++) for (let c = 0; c < 24; c++) allCells.push({ row: r, col: c });
  const paintId = 'live-allgold-' + run;
  A.send(JSON.stringify({
    type: 'op', op: { id: paintId, type: 'paint', author: 'A', color: 'gold', cells: allCells }
  }));
  await waitFor(A, 'ack', (m) => m.opId === paintId);
  await new Promise((r) => setTimeout(r, 120));
  console.log('  已把服务端确认图 576 格全部刷为 gold（每片 1cm/格 → 用 576cm）');

  /* ============ 实测一：同染批分筒 ============ */
  section('实测一：同染批分筒（同一染批 LOT-SPLIT 的两个筒合供两片）');
  const s1 = 'LIVE-S1-' + run, s2 = 'LIVE-S2-' + run, lotSplit = 'LOT-SPLIT-' + run;
  await addCone(A, s1, 'gold', lotSplit, 576);
  await addCone(A, s2, 'gold', lotSplit, 576);
  console.log('  录入筒 ' + s1 + '=576cm、' + s2 + '=576cm，均为 gold / ' + lotSplit);

  const trialSplit = await request(A, 'yarn:trial', {
    pieces: [{ lengthCm: 1 }, { lengthCm: 1 }],
    lots: { gold: lotSplit }
  });
  const tp = trialSplit.trial;
  check('两片试配均可行', tp.plan.feasible === true);
  const gold = tp.plan.colors.find((c) => c.color === 'gold');
  check('gold 只使用一个染批 ' + lotSplit, gold.dyeLot === lotSplit);
  check('每片各占一个筒（同染批分筒）',
    JSON.stringify(gold.assignments.map((a) => a.coneId).sort()) === JSON.stringify([s1, s2].sort()),
    JSON.stringify(gold.assignments.map((a) => a.coneId)));
  printPiecePlan(tp);

  const cfmSplit = await request(A, 'yarn:confirm', { confirmId: 'LIVE-CFM-SPLIT-' + run, trialId: tp.id });
  check('确认发纱成功', cfmSplit.result.status === 'confirmed', cfmSplit.result.reason);
  check(s1 + ' 扣到 0', coneFromMsg(cfmSplit, s1).remainingCm === 0);
  check(s2 + ' 扣到 0', coneFromMsg(cfmSplit, s2).remainingCm === 0);

  /* ============ 实测二：两工位争用一筒 ============ */
  section('实测二：两工位争用一筒纱（' + 'LIVE-ONE-' + run + '，600cm，仅够一单 576）');
  const one = 'LIVE-ONE-' + run, lotOne = 'LOT-ONE-' + run;
  await addCone(A, one, 'gold', lotOne, 600);
  console.log('  录入唯一筒 ' + one + '：gold / ' + lotOne + ' / 600cm');

  const ta = await request(A, 'yarn:trial', { pieces: [{ lengthCm: 1 }], lots: { gold: lotOne } });
  const tb = await request(B, 'yarn:trial', { pieces: [{ lengthCm: 1 }], lots: { gold: lotOne } });
  check('工位 A 试配成功（占用 ' + ta.trial.plan.colors[0].assignments[0].coneId + '）',
    ta.trial.plan.feasible === true);
  check('工位 B 在 A 确认前独立试配也成功', tb.trial.plan.feasible === true);

  // A/B 在同一拍把确认帧都发出（真实争用，不预设谁先被服务端受理）
  const cfmAId = 'LIVE-CFM-A-' + run, cfmBId = 'LIVE-CFM-B-' + run;
  const reqA = 'race-req-A-' + run, reqB = 'race-req-B-' + run;
  const pCA = waitFor(A, 'yarn:confirmResult', (m) => m.reqId === reqA);
  const pCB = waitFor(B, 'yarn:confirmResult', (m) => m.reqId === reqB);
  A.send(JSON.stringify({ type: 'yarn:confirm', reqId: reqA, confirmId: cfmAId, trialId: ta.trial.id }));
  B.send(JSON.stringify({ type: 'yarn:confirm', reqId: reqB, confirmId: cfmBId, trialId: tb.trial.id }));
  const ca = await pCA, cb = await pCB;

  const aWon = ca.result.status === 'confirmed';
  const winMsg = aWon ? ca : cb;
  const loseMsg = aWon ? cb : ca;
  const winStation = aWon ? 'A' : 'B';
  check('同一拍两个确认：恰好一个成功（本次工位 ' + winStation + ' 先被受理）',
    (ca.result.status === 'confirmed') !== (cb.result.status === 'confirmed') &&
    winMsg.result.status === 'confirmed' && loseMsg.result.status === 'rejected');
  check('成功方按 576cm 扣足，该筒余 24cm', coneFromMsg(winMsg, one).remainingCm === 24,
    '实际 ' + coneFromMsg(winMsg, one).remainingCm);
  check('失败方整单退回 cones_unavailable', loseMsg.result.code === 'cones_unavailable',
    loseMsg.result.code);
  const problem = loseMsg.result.coneProblems[0];
  check('退回原因标明该筒需576/余24/缺552',
    problem.coneId === one && problem.needCm === 576 &&
    problem.remainingCm === 24 && problem.shortageCm === 552,
    JSON.stringify(problem));
  check('退回响应里余量仍是 24cm（未部分扣减）', coneFromMsg(loseMsg, one).remainingCm === 24);
  console.log('  服务端提示（工位 ' + (aWon ? 'B' : 'A') + '）：' + loseMsg.result.reason);

  // 两工位各自重发同次确认（相同 confirmId）→ 查到各自首次结果，余额不变
  const caReplay = await request(A, 'yarn:confirm', { confirmId: cfmAId, trialId: ta.trial.id });
  const cbReplay = await request(B, 'yarn:confirm', { confirmId: cfmBId, trialId: tb.trial.id });
  check('两工位重发同次确认均 replay=true，且结果与首次一致',
    caReplay.replay === true && cbReplay.replay === true &&
    caReplay.result.status === ca.result.status &&
    cbReplay.result.status === cb.result.status);
  check('重放后该筒余量仍为 24cm（幂等不重复扣）',
    coneFromMsg(caReplay, one).remainingCm === 24 &&
    coneFromMsg(cbReplay, one).remainingCm === 24);

  // B 按现状重算（无论 B 是输是赢，24cm 都不够再开一单 576）
  const rb = await request(B, 'yarn:trial', { pieces: [{ lengthCm: 1 }], lots: { gold: lotOne } });
  check('B 按现状重算 → 配不齐并标出 gold',
    rb.trial.plan.feasible === false && JSON.stringify(rb.trial.plan.shortColors) === '["gold"]');

  /* ============ 附加实测：试配期间改图 → 用量不一致退回 → 重算成功 ============ */
  section('附加：试配期间照常改图，确认时用量不一致被退回');
  const lotG2 = 'LOT-G2-' + run, lotC1 = 'LOT-C1-' + run;
  const g2 = 'LIVE-G2-' + run, c1 = 'LIVE-C1-' + run;
  await addCone(A, g2, 'gold', lotG2, 100000);
  await addCone(A, c1, 'crimson', lotC1, 100000);
  // 指定本次运行专属染批，避免在多次复跑的脏库存里自动选到旧筒
  const lots3 = { gold: lotG2, crimson: lotC1 };

  const t2 = await request(B, 'yarn:trial', { pieces: [{ lengthCm: 1 }], lots: lots3 });
  check('改图前 B 试配成功，gold 用量 576cm',
    t2.trial.plan.feasible === true && t2.trial.usage.gold === 576);

  const changeId = 'live-change-' + run;
  A.send(JSON.stringify({
    type: 'op', op: { id: changeId, type: 'paint', author: 'A', color: 'crimson',
      cells: [{ row: 3, col: 3 }, { row: 3, col: 4 }] }
  }));
  await waitFor(A, 'ack', (m) => m.opId === changeId);
  await new Promise((r) => setTimeout(r, 120));

  const cc = await request(B, 'yarn:confirm', { confirmId: 'LIVE-CFM-C-' + run, trialId: t2.trial.id });
  check('改图后用旧试配单确认 → usage_changed 整单退回',
    cc.result.status === 'rejected' && cc.result.code === 'usage_changed');
  check('退回时新筒未被扣纱', coneFromMsg(cc, g2).remainingCm === 100000);
  console.log('  服务端提示：' + cc.result.reason);

  const t3 = await request(B, 'yarn:trial', { pieces: [{ lengthCm: 1 }], lots: lots3 });
  check('按现状重算：gold=574格用量574、crimson=2格用量2，方案可行',
    t3.trial.usage.gold === 574 && t3.trial.usage.crimson === 2 && t3.trial.plan.feasible === true);
  const cd = await request(B, 'yarn:confirm', { confirmId: 'LIVE-CFM-D-' + run, trialId: t3.trial.id });
  check('按新单确认成功：G2 余 99426、C1 余 99998',
    cd.result.status === 'confirmed' &&
    coneFromMsg(cd, g2).remainingCm === 99426 &&
    coneFromMsg(cd, c1).remainingCm === 99998,
    JSON.stringify(cd.result.deductions));

  A.close(); B.close();
  console.log('\n' + (failures === 0
    ? '\x1b[32m备纱实测全部通过 ✅（同染批分筒、两工位争用一筒均已真实验证）\x1b[0m'
    : '\x1b[31m有 ' + failures + ' 项失败 ❌\x1b[0m'));
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
