'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const Yarn = require('../../shared/yarn.js');
const Engine = require('../../shared/engine.js');

/* 构造一张“全金”确认图：576 格全为 gold，可再覆盖若干格为别的颜色 */
function allGoldState(overrides) {
  const s = Engine.createInitialState();
  const cells = [];
  for (let r = 0; r < 24; r++) {
    for (let c = 0; c < 24; c++) cells.push({ row: r, col: c });
  }
  Engine.applyOp(s, { id: 'all-gold', type: 'paint', author: 'A', color: 'gold', cells });
  (overrides || []).forEach((o, i) => {
    Engine.applyOp(s, {
      id: 'ov-' + i, type: 'paint', author: 'A', color: o.color,
      cells: o.cells
    });
  });
  return s;
}

function cone(tubeId, color, dyeLot, remainingCm) {
  return { tubeId, color, dyeLot, remainingCm };
}

function seedCones(yarnState, list) {
  list.forEach((c) => {
    const r = Yarn.upsertCone(yarnState, c);
    assert.ok(r.ok, '测试纱筒应合法: ' + r.reason);
  });
}

describe('备纱：录入校验与色格计数', () => {
  test('筒号/色号/染批/余纱校验', () => {
    assert.ok(Yarn.validateCone(cone('T1', 'gold', 'L1', 100)).ok);
    assert.strictEqual(Yarn.validateCone(cone('', 'gold', 'L1', 100)).ok, false);
    assert.strictEqual(Yarn.validateCone(cone('T2', 'no-color', 'L1', 100)).ok, false);
    assert.strictEqual(Yarn.validateCone(cone('T3', 'gold', '', 100)).ok, false);
    assert.strictEqual(Yarn.validateCone(cone('T4', 'gold', 'L1', -1)).ok, false);
    assert.strictEqual(Yarn.validateCone(cone('T4b', 'gold', 'L1', NaN)).ok, false);
    // 余纱只要求非负厘米数，允许小数（题目只对“每格纱长”明确要求正整数）
    assert.ok(Yarn.validateCone(cone('T5', 'gold', 'L1', 1.5)).ok);
    assert.ok(Yarn.validateCone({ tubeId: 'T6', color: 'gold', dyeLot: 'L', remainingCm: '120' }).ok);
    assert.ok(Yarn.validateCone({ tubeId: 'T7', color: 'gold', dyeLot: 'L', remainingCm: '12000.5' }).ok);
    assert.strictEqual(Yarn.validateCone({ tubeId: 'T8', color: 'gold', dyeLot: 'L', remainingCm: 'abc' }).ok, false);
  });

  test('片数必须 1～6，纱长必须正整数', () => {
    assert.ok(Yarn.normalizeLengths([{ lengthCm: 1 }]).ok);
    assert.ok(Yarn.normalizeLengths([1, 2, 3, 4, 5, 6]).ok);
    assert.strictEqual(Yarn.normalizeLengths([]).ok, false);
    assert.strictEqual(Yarn.normalizeLengths([1, 2, 3, 4, 5, 6, 7]).ok, false);
    assert.strictEqual(Yarn.normalizeLengths([0]).ok, false);
    assert.strictEqual(Yarn.normalizeLengths([-3]).ok, false);
    assert.strictEqual(Yarn.normalizeLengths([1.2]).ok, false);
    assert.strictEqual(Yarn.normalizeLengths(['abc']).ok, false);
  });

  test('服务端确认图各色格数（含底图色与改色覆盖）', () => {
    const counts = Yarn.currentCounts(allGoldState());
    assert.strictEqual(counts.gold, 576);
    assert.strictEqual(counts.crimson, 0);

    const s2 = allGoldState([{ color: 'crimson', cells: [{ row: 0, col: 0 }, { row: 0, col: 1 }] }]);
    const counts2 = Yarn.currentCounts(s2);
    assert.strictEqual(counts2.gold, 574);
    assert.strictEqual(counts2.crimson, 2);
  });
});

describe('备纱：分配规则（同染批 / 不拆筒 / 一筒多片）', () => {
  test('同染批分筒：两片各 576cm，同批两筒各 576，必须分到两个筒', () => {
    const ys = Yarn.createYarnState();
    seedCones(ys, [
      cone('G1', 'gold', 'LOT-X', 576),
      cone('G2', 'gold', 'LOT-X', 576)
    ]);
    // 抽象成“1 格 × 每格 576cm”，即每片需求 576cm
    const plan = Yarn.allocate({ gold: 1 }, [576, 576], Yarn.listCones(ys));
    const gold = plan.colors.find((c) => c.color === 'gold');
    assert.strictEqual(plan.feasible, true);
    assert.strictEqual(gold.status, 'ok');
    assert.strictEqual(gold.dyeLot, 'LOT-X');
    const coneIds = gold.assignments.map((a) => a.coneId).sort();
    assert.deepStrictEqual(coneIds, ['G1', 'G2']);
    assert.ok(gold.assignments.every((a) => a.dyeLot === 'LOT-X'));
  });

  test('一筒可供多片：两片需求 100+100，一筒 250 即可', () => {
    const ys = Yarn.createYarnState();
    seedCones(ys, [cone('G1', 'gold', 'L1', 250)]);
    const plan = Yarn.allocate({ gold: 1 }, [100, 100], Yarn.listCones(ys));
    const gold = plan.colors.find((c) => c.color === 'gold');
    assert.strictEqual(plan.feasible, true);
    assert.deepStrictEqual(gold.assignments.map((a) => a.coneId), ['G1', 'G1']);
    assert.strictEqual(gold.coneSummary[0].amountCm, 200);
  });

  test('每片每色不可拆筒：单片需 100，两个 60 的同批筒也配不齐', () => {
    const ys = Yarn.createYarnState();
    seedCones(ys, [
      cone('G1', 'gold', 'L1', 60),
      cone('G2', 'gold', 'L1', 60)
    ]);
    const plan = Yarn.allocate({ gold: 100 }, [1], Yarn.listCones(ys));
    assert.strictEqual(plan.feasible, false);
    assert.deepStrictEqual(plan.shortColors, ['gold']);
  });

  test('每色只能用一个染批：两个染批各一筒 60，两片各需 60 仍判缺', () => {
    const ys = Yarn.createYarnState();
    seedCones(ys, [
      cone('G1', 'gold', 'LOT-A', 60),
      cone('G2', 'gold', 'LOT-B', 60)
    ]);
    const plan = Yarn.allocate({ gold: 1 }, [60, 60], Yarn.listCones(ys));
    assert.strictEqual(plan.feasible, false, '不允许同色跨染批拼配');
    assert.deepStrictEqual(plan.shortColors, ['gold']);

    // 但若指定其中一个染批且其容量足够两片，则可行
    const ys2 = Yarn.createYarnState();
    seedCones(ys2, [
      cone('G1', 'gold', 'LOT-A', 120),
      cone('G2', 'gold', 'LOT-B', 60)
    ]);
    const plan2 = Yarn.allocate({ gold: 1 }, [60, 60], Yarn.listCones(ys2), { gold: 'LOT-A' });
    assert.strictEqual(plan2.feasible, true);
    assert.strictEqual(plan2.colors[0].dyeLot, 'LOT-A');
  });

  test('多颜色独立配：一色缺不影响另一色给出方案，总单不可行并标出色号', () => {
    const ys = Yarn.createYarnState();
    seedCones(ys, [cone('C1', 'crimson', 'L1', 100000)]); // 不给 gold 筒
    const plan = Yarn.allocate({ gold: 576, crimson: 10 }, [2], Yarn.listCones(ys));
    assert.strictEqual(plan.feasible, false);
    assert.deepStrictEqual(plan.shortColors, ['gold']);
    const crimson = plan.colors.find((c) => c.color === 'crimson');
    assert.strictEqual(crimson.status, 'ok');
    assert.strictEqual(crimson.assignments[0].amountCm, 20);
    // 逐片视图里 gold 标 short、crimson 有筒号
    const items = plan.pieces[0].items;
    const goldItem = items.find((i) => i.color === 'gold');
    const crimsonItem = items.find((i) => i.color === 'crimson');
    assert.strictEqual(goldItem.status, 'short');
    assert.strictEqual(crimsonItem.coneId, 'C1');
  });
});

describe('备纱：确认发纱核验、原子扣减与幂等', () => {
  test('确认成功按原方案逐筒扣足', () => {
    const ys = Yarn.createYarnState();
    seedCones(ys, [
      cone('G1', 'gold', 'LX', 1000),
      cone('G2', 'gold', 'LX', 1000)
    ]);
    const es = allGoldState();
    const trial = Yarn.createTrial(ys, es, { station: 'A', pieces: [{ lengthCm: 1 }] }).trial;
    assert.strictEqual(trial.plan.feasible, true);
    // 576 需求，best-fit 先试小余量筒（两筒同为 1000，取筒号小者 G1）
    assert.deepStrictEqual(trial.plan.colors[0].assignments.map((a) => a.coneId), ['G1']);

    const r = Yarn.confirmIssue(ys, es, { confirmId: 'cfm-1', trialId: trial.id, station: 'A' });
    assert.strictEqual(r.replay, false);
    assert.strictEqual(r.outcome.status, 'confirmed');
    assert.strictEqual(ys.cones.G1.remainingCm, 424);
    assert.strictEqual(ys.cones.G2.remainingCm, 1000);
  });

  test('小数余纱可录入，扣减后余额消除浮点误差', () => {
    const ys = Yarn.createYarnState();
    seedCones(ys, [cone('GD', 'gold', 'LD', 600.1)]);
    const es = allGoldState();
    const trial = Yarn.createTrial(ys, es, { pieces: [1] }).trial; // 576
    const r = Yarn.confirmIssue(ys, es, { confirmId: 'cfm-dec', trialId: trial.id });
    assert.strictEqual(r.outcome.status, 'confirmed');
    assert.strictEqual(ys.cones.GD.remainingCm, 24.1);
  });

  test('同一 confirmId 重发只返回原结果，不二次扣纱', () => {
    const ys = Yarn.createYarnState();
    seedCones(ys, [cone('G1', 'gold', 'L1', 1000)]);
    const es = allGoldState();
    const trial = Yarn.createTrial(ys, es, { pieces: [1] }).trial;

    const first = Yarn.confirmIssue(ys, es, { confirmId: 'cfm-dup', trialId: trial.id });
    assert.strictEqual(first.outcome.status, 'confirmed');
    assert.strictEqual(ys.cones.G1.remainingCm, 424);

    const again = Yarn.confirmIssue(ys, es, { confirmId: 'cfm-dup', trialId: trial.id });
    assert.strictEqual(again.replay, true);
    assert.strictEqual(again.outcome.status, 'confirmed');
    assert.strictEqual(again.outcome.at, first.outcome.at);
    assert.strictEqual(ys.cones.G1.remainingCm, 424, '重放不得再次扣减');
  });

  test('试配后改图导致用量变化：整单退回且余量不变', () => {
    const ys = Yarn.createYarnState();
    seedCones(ys, [cone('G1', 'gold', 'L1', 100000), cone('C1', 'crimson', 'L1', 100000)]);
    const es = allGoldState();
    const trial = Yarn.createTrial(ys, es, { pieces: [1] }).trial;
    assert.strictEqual(trial.usage.gold, 576);

    // 试配后把 2 格 gold 改成 crimson
    Engine.applyOp(es, {
      id: 'change-1', type: 'paint', author: 'B', color: 'crimson',
      cells: [{ row: 1, col: 1 }, { row: 1, col: 2 }]
    });

    const r = Yarn.confirmIssue(ys, es, { confirmId: 'cfm-chg', trialId: trial.id });
    assert.strictEqual(r.outcome.status, 'rejected');
    assert.strictEqual(r.outcome.code, 'usage_changed');
    assert.ok(r.outcome.usageChanges.some((u) => u.color === 'gold' && u.trialCm === 576 && u.nowCm === 574));
    assert.ok(r.outcome.usageChanges.some((u) => u.color === 'crimson' && u.trialCm === 0 && u.nowCm === 2));
    assert.strictEqual(ys.cones.G1.remainingCm, 100000);
    assert.strictEqual(ys.cones.C1.remainingCm, 100000);

    // 同一确认号重发：返回同一个退回结果，仍不动账
    const replay = Yarn.confirmIssue(ys, es, { confirmId: 'cfm-chg', trialId: trial.id });
    assert.strictEqual(replay.replay, true);
    assert.strictEqual(replay.outcome.code, 'usage_changed');
    assert.strictEqual(ys.cones.G1.remainingCm, 100000);
  });

  test('两工位争用一筒：A 先扣后 B 的原方案余量不足，整单退回不动账', () => {
    const ys = Yarn.createYarnState();
    seedCones(ys, [cone('G1', 'gold', 'L1', 600)]); // 一筒只够一单 576
    const es = allGoldState();

    const trialA = Yarn.createTrial(ys, es, { station: 'A', pieces: [1] }).trial;
    const trialB = Yarn.createTrial(ys, es, { station: 'B', pieces: [1] }).trial;
    assert.strictEqual(trialA.plan.feasible, true);
    assert.strictEqual(trialB.plan.feasible, true);

    const a = Yarn.confirmIssue(ys, es, { confirmId: 'A-1', trialId: trialA.id });
    assert.strictEqual(a.outcome.status, 'confirmed');
    assert.strictEqual(ys.cones.G1.remainingCm, 24);

    const b = Yarn.confirmIssue(ys, es, { confirmId: 'B-1', trialId: trialB.id });
    assert.strictEqual(b.outcome.status, 'rejected');
    assert.strictEqual(b.outcome.code, 'cones_unavailable');
    assert.match(b.outcome.reason, /G1/);
    assert.strictEqual(ys.cones.G1.remainingCm, 24, 'B 整单退回，不能部分扣减');

    // B 按现状重算：24 < 576，方案不可行并标出 gold
    const reTrial = Yarn.createTrial(ys, es, { station: 'B', pieces: [1] }).trial;
    assert.strictEqual(reTrial.plan.feasible, false);
    assert.deepStrictEqual(reTrial.plan.shortColors, ['gold']);
  });

  test('多筒方案遇一筒不足：原子性——所有筒都不扣', () => {
    const ys = Yarn.createYarnState();
    // 两片各 576，必须分用两筒
    seedCones(ys, [
      cone('G1', 'gold', 'L1', 576),
      cone('G2', 'gold', 'L1', 576)
    ]);
    const es = allGoldState();
    // 全金图 576 格，两片每格 1cm → 每片 576，必须分用两筒
    const trial = Yarn.createTrial(ys, es, { pieces: [1, 1] }).trial;
    assert.strictEqual(trial.plan.feasible, true);
    assert.strictEqual(trial.plan.colors[0].assignments.length, 2);

    // 别的工位先从 G1 扣掉 1cm（盘点/另一单），使 G1=575
    ys.cones.G1.remainingCm = 575;
    const r = Yarn.confirmIssue(ys, es, { confirmId: 'cfm-atom', trialId: trial.id });
    assert.strictEqual(r.outcome.status, 'rejected');
    assert.strictEqual(r.outcome.code, 'cones_unavailable');
    assert.strictEqual(ys.cones.G1.remainingCm, 575, '不足时 G1 不得被扣');
    assert.strictEqual(ys.cones.G2.remainingCm, 576, '充足的 G2 也不得被扣（整单退回）');
  });

  test('试配单不存在时确认被拒绝且可重放该结果', () => {
    const ys = Yarn.createYarnState();
    const es = allGoldState();
    const r = Yarn.confirmIssue(ys, es, { confirmId: 'cfm-x', trialId: 'nope' });
    assert.strictEqual(r.outcome.status, 'rejected');
    assert.strictEqual(r.outcome.code, 'trial_not_found');
    const again = Yarn.confirmIssue(ys, es, { confirmId: 'cfm-x', trialId: 'nope' });
    assert.strictEqual(again.replay, true);
  });
});
