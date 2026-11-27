/*
 * 试织备纱领域逻辑（浏览器与 Node 共用，UMD，纯函数式）。
 *
 * 业务规则（与页面“试织备纱”面板对应）：
 *  1. 纱筒库存：筒号唯一，录入 色号 / 染批 / 余纱厘米数。
 *  2. 一次备 1～6 片样，每片给出“织一格要用的纱长”（正整数 cm）。
 *  3. 用量按【服务端确认图】当前有效色格数计算：
 *       第 i 片颜色 c 用量 = 确认图中 c 色格数 × 第 i 片每格纱长。
 *  4. 同一种颜色在整批样中只能使用一个染批；
 *     每片样的每种颜色必须整笔从【一个筒】取（不可拆筒）；
 *     同一个筒可以同时供多片样。
 *  5. 试配只生成方案，不扣库存。确认发纱时服务端重新核验：
 *       - 当前各色用量必须与试配单一致（试配后改图导致格数变化则拒绝）；
 *       - 原方案中的每个筒按当前余量都必须仍然够扣。
 *     两项都满足才按原方案一次性扣足；否则整单退回，余量不变。
 *  6. 每个确认带客户端生成的 confirmId，服务端保存首次结果；
 *     同一 confirmId 重发只返回原结果，绝不二次扣纱。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./pattern.js'), require('./engine.js'));
  } else {
    root.YarnPrep = factory(root.JacquardPattern, root.Engine);
  }
})(typeof self !== 'undefined' ? self : this, function (Pattern, Engine) {
  'use strict';

  var MIN_PIECES = 1;
  var MAX_PIECES = 6;
  var MAX_LEN_CM = 1000000;
  var MAX_REMAIN_CM = 1000000000;
  var MAX_ID_LEN = 64;
  var MAX_LOT_LEN = 40;
  var DFS_NODE_LIMIT = 200000; // 片数 ≤6，正常永远不会触顶

  var HEX_TO_ID = Object.keys(Pattern.HEX_BY_ID).reduce(function (m, id) {
    m[Pattern.HEX_BY_ID[id]] = id;
    return m;
  }, {});

  /* ---------------- 状态容器（仅服务端长期持有） ---------------- */

  function createYarnState() {
    return {
      cones: {},       // tubeId -> { tubeId, color, dyeLot, remainingCm }
      coneOrder: [],   // 录入顺序
      trials: {},      // trialId -> 试配单
      trialOrder: [],
      confirms: {},    // confirmId -> 首次确认结果（幂等重放）
      confirmOrder: [],
      trialSeq: 0
    };
  }

  /* ---------------- 校验与库存录入 ---------------- */

  function cleanText(v) {
    return typeof v === 'string' ? v.trim() : '';
  }

  function isPositiveInt(v, max) {
    return typeof v === 'number' && Number.isInteger(v) && v >= 1 &&
      (max == null || v <= max);
  }

  // 解析表单/报文里的整数：允许数字或纯整数字符串
  function parseCm(v) {
    if (typeof v === 'number') return v;
    if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) return parseInt(v.trim(), 10);
    return NaN;
  }

  // 余纱厘米数：非负数值即可（允许小数，如盘点得到 12000.5cm），也接受数字字符串
  function parseRemainingCm(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
    if (typeof v === 'string') {
      var t = v.trim();
      if (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(t)) return parseFloat(t);
    }
    return NaN;
  }

  // 扣减后消掉浮点误差，保留到 0.001cm
  function roundCm(v) {
    return Math.round(v * 1000) / 1000;
  }

  function validateCone(input) {
    if (!input || typeof input !== 'object') {
      return { ok: false, reason: '纱筒信息不是对象' };
    }
    var tubeId = cleanText(input.tubeId);
    if (!tubeId) return { ok: false, reason: '筒号不能为空' };
    if (tubeId.length > MAX_ID_LEN) return { ok: false, reason: '筒号最长 ' + MAX_ID_LEN + ' 字符' };

    var color = cleanText(input.color);
    if (!Object.prototype.hasOwnProperty.call(Pattern.HEX_BY_ID, color)) {
      return { ok: false, reason: '未知色号: ' + color };
    }
    var dyeLot = cleanText(input.dyeLot);
    if (!dyeLot) return { ok: false, reason: '染批不能为空' };
    if (dyeLot.length > MAX_LOT_LEN) return { ok: false, reason: '染批最长 ' + MAX_LOT_LEN + ' 字符' };

    var remainingCm = parseRemainingCm(input.remainingCm);
    if (!(remainingCm >= 0) || remainingCm > MAX_REMAIN_CM) {
      return { ok: false, reason: '余纱须为不超过 ' + MAX_REMAIN_CM + ' 的非负厘米数' };
    }
    return {
      ok: true,
      cone: { tubeId: tubeId, color: color, dyeLot: dyeLot, remainingCm: remainingCm }
    };
  }

  // 新增或按筒号覆盖更新（织样师盘点/补录余量也走这里）
  function upsertCone(yarnState, input) {
    var check = validateCone(input);
    if (!check.ok) return check;
    var cone = check.cone;
    if (!Object.prototype.hasOwnProperty.call(yarnState.cones, cone.tubeId)) {
      yarnState.coneOrder.push(cone.tubeId);
    }
    yarnState.cones[cone.tubeId] = cone;
    return { ok: true, cone: cone };
  }

  function deleteCone(yarnState, tubeId) {
    tubeId = cleanText(tubeId);
    if (!Object.prototype.hasOwnProperty.call(yarnState.cones, tubeId)) {
      return { ok: false, reason: '筒号不存在: ' + tubeId };
    }
    delete yarnState.cones[tubeId];
    var i = yarnState.coneOrder.indexOf(tubeId);
    if (i >= 0) yarnState.coneOrder.splice(i, 1);
    return { ok: true };
  }

  // 稳定排序：按筒号排序，方便页面与测试断言
  function listCones(yarnState) {
    return yarnState.coneOrder
      .map(function (id) { return yarnState.cones[id]; })
      .filter(Boolean)
      .sort(function (a, b) { return a.tubeId < b.tubeId ? -1 : a.tubeId > b.tubeId ? 1 : 0; });
  }

  function getCone(yarnState, tubeId) {
    return yarnState.cones[tubeId] || null;
  }

  /* ---------------- 片长与色格计数 ---------------- */

  // 校验 1～6 片的每格纱长，返回 { ok, lengths:[int] } / { ok:false, reason }
  function normalizeLengths(pieces) {
    if (!Array.isArray(pieces)) return { ok: false, reason: 'pieces 必须是数组' };
    if (pieces.length < MIN_PIECES || pieces.length > MAX_PIECES) {
      return { ok: false, reason: '一次只能备 1～' + MAX_PIECES + ' 片样' };
    }
    var lengths = [];
    for (var i = 0; i < pieces.length; i++) {
      var raw = pieces[i] && Object.prototype.hasOwnProperty.call(pieces[i], 'lengthCm')
        ? pieces[i].lengthCm : pieces[i];
      var len = parseCm(raw);
      if (!isPositiveInt(len, MAX_LEN_CM)) {
        return { ok: false, reason: '第 ' + (i + 1) + ' 片的每格纱长须为正整数厘米' };
      }
      lengths.push(len);
    }
    return { ok: true, lengths: lengths };
  }

  // 服务端确认图当前各色【有效显示】格数（含内置底图色与有效改色层）
  function currentCounts(engineState) {
    var grid = Engine.viewGrid(engineState);
    var counts = {};
    Pattern.PALETTE.forEach(function (c) { counts[c.id] = 0; });
    for (var r = 0; r < grid.length; r++) {
      for (var col = 0; col < grid[r].length; col++) {
        var id = HEX_TO_ID[grid[r][col].hex];
        if (id) counts[id] += 1;
      }
    }
    return counts;
  }

  function totalUsageByColor(counts, lengths) {
    var sumLen = lengths.reduce(function (a, b) { return a + b; }, 0);
    var usage = {};
    Object.keys(counts).forEach(function (c) {
      usage[c] = counts[c] * sumLen;
    });
    return usage;
  }

  /* ---------------- 分配算法 ----------------
   * 约束（对每种颜色独立求解）：
   *  - 只能选一个染批（候选 = 该色某一染批下的全部纱筒，或指定染批）；
   *  - 每片的用量必须整笔放进同一个筒（不可拆筒）；
   *  - 一个筒可承接多片，承重量之和 ≤ 余纱。
   * 片数 ≤6，使用带“同余量筒等价去重”的 DFS 求任意可行分配。
   * ------------------------------------------------ */

  // demands: [{ idx, piece, amount }]（amount 降序）；lotCones: 该染批纱筒
  function assignWithinLot(demands, lotCones) {
    var bins = lotCones
      .map(function (c) { return { tubeId: c.tubeId, cap: c.remainingCm, left: c.remainingCm }; })
      .sort(function (a, b) {
        // 余量小的筒优先尝试（best-fit 倾向），更容易把大筒留给后续
        return a.cap - b.cap || (a.tubeId < b.tubeId ? -1 : 1);
      });
    var byDescAmount = demands.slice().sort(function (a, b) {
      return b.amount - a.amount || a.idx - b.idx;
    });
    var assignBySorted = new Array(byDescAmount.length).fill(null);
    var nodes = 0;

    function dfs(k) {
      if (k === byDescAmount.length) return true;
      nodes += 1;
      if (nodes > DFS_NODE_LIMIT) return false;
      var amount = byDescAmount[k].amount;
      var triedLeft = Object.create(null); // 同层：当前余量相同的筒等价，只试一次
      for (var i = 0; i < bins.length; i++) {
        var bin = bins[i];
        if (bin.left < amount) continue;
        if (triedLeft[bin.left]) continue;
        triedLeft[bin.left] = true;

        bin.left -= amount;
        assignBySorted[k] = bin.tubeId;
        if (dfs(k + 1)) return true;
        bin.left += amount;
        assignBySorted[k] = null;
      }
      return false;
    }

    if (!dfs(0)) return null;

    // 还原成按片序（idx）的筒号
    var byPiece = new Array(demands.length).fill(null);
    for (var k = 0; k < byDescAmount.length; k++) {
      byPiece[byDescAmount[k].idx] = assignBySorted[k];
    }
    return byPiece;
  }

  function groupLots(colorCones) {
    var lots = Object.create(null);
    colorCones.forEach(function (c) {
      if (!lots[c.dyeLot]) lots[c.dyeLot] = [];
      lots[c.dyeLot].push(c);
    });
    return lots;
  }

  // 生成整批备纱方案。counts 可只含部分色号（内部补 0）。
  function allocate(counts, lengths, cones, lotChoice) {
    lotChoice = lotChoice || {};
    var fullCounts = {};
    Pattern.PALETTE.forEach(function (c) {
      fullCounts[c.id] = counts[c.id] | 0;
    });

    var coneList = Array.isArray(cones) ? cones : listCones(cones);
    var colors = [];
    var piecesView = lengths.map(function (len, i) {
      return { piece: i + 1, lengthCm: len, items: [] };
    });
    var shortColors = [];
    var feasible = true;

    Pattern.PALETTE.forEach(function (colorDef) {
      var color = colorDef.id;
      var count = fullCounts[color];
      if (!count) return; // 图上没有的颜色不参与备纱

      var perPiece = lengths.map(function (len, i) {
        return { piece: i + 1, lengthCm: len, amountCm: count * len };
      });
      var totalCm = perPiece.reduce(function (s, p) { return s + p.amountCm; }, 0);
      var demands = perPiece.map(function (p, i) {
        return { idx: i, piece: p.piece, amount: p.amountCm };
      });

      var colorCones = coneList.filter(function (c) { return c.color === color; });
      var lots = groupLots(colorCones);
      var lotNames = Object.keys(lots).sort();
      var specified = cleanText(lotChoice[color]);
      var candidateNames = specified ? [specified] : lotNames;

      var colorResult = {
        color: color,
        colorName: colorDef.name,
        hex: colorDef.hex,
        count: count,
        perPiece: perPiece,
        totalCm: totalCm,
        status: 'short',
        dyeLot: specified || null,
        assignments: [],
        coneSummary: [],
        candidateLots: lotNames.map(function (name) {
          return {
            dyeLot: name,
            coneIds: lots[name].map(function (c) { return c.tubeId; }),
            capacityCm: lots[name].reduce(function (s, c) { return s + c.remainingCm; }, 0)
          };
        })
      };

      var solved = null;
      for (var li = 0; li < candidateNames.length; li++) {
        var lotName = candidateNames[li];
        var lotCones = lots[lotName];
        if (!lotCones) continue; // 指定了不存在/无筒的染批
        var byPiece = assignWithinLot(demands, lotCones);
        if (byPiece) { solved = { lotName: lotName, byPiece: byPiece, lotCones: lotCones }; break; }
      }

      if (solved) {
        colorResult.status = 'ok';
        colorResult.dyeLot = solved.lotName;
        colorResult.assignments = perPiece.map(function (p, i) {
          var coneId = solved.byPiece[i];
          var cone = solved.lotCones.filter(function (c) { return c.tubeId === coneId; })[0];
          return {
            piece: p.piece,
            color: color,
            dyeLot: solved.lotName,
            coneId: coneId,
            amountCm: p.amountCm,
            coneRemainingBefore: cone ? cone.remainingCm : null
          };
        });
        // 按筒汇总（一筒供多片时合并展示/扣减）
        var sumByCone = Object.create(null);
        colorResult.assignments.forEach(function (a) {
          if (!sumByCone[a.coneId]) {
            sumByCone[a.coneId] = { coneId: a.coneId, dyeLot: a.dyeLot, amountCm: 0, pieces: [] };
          }
          sumByCone[a.coneId].amountCm += a.amountCm;
          sumByCone[a.coneId].pieces.push(a.piece);
        });
        colorResult.coneSummary = Object.keys(sumByCone).map(function (id) { return sumByCone[id]; });

        colorResult.assignments.forEach(function (a) {
          piecesView[a.piece - 1].items.push({
            color: color,
            colorName: colorDef.name,
            hex: colorDef.hex,
            count: count,
            lengthCm: lengths[a.piece - 1],
            amountCm: a.amountCm,
            status: 'ok',
            dyeLot: a.dyeLot,
            coneId: a.coneId
          });
        });
      } else {
        feasible = false;
        shortColors.push(color);
        colorResult.reason = specified
          ? '指定染批「' + specified + '」配不齐（每片不可拆筒，且只能用同一染批）'
          : '所有染批都配不齐（每片不可拆筒，且只能用同一染批）';
        perPiece.forEach(function (p) {
          piecesView[p.piece - 1].items.push({
            color: color,
            colorName: colorDef.name,
            hex: colorDef.hex,
            count: count,
            lengthCm: p.lengthCm,
            amountCm: p.amountCm,
            status: 'short',
            dyeLot: null,
            coneId: null
          });
        });
      }
      colors.push(colorResult);
    });

    return {
      feasible: feasible,
      pieceCount: lengths.length,
      lengths: lengths,
      counts: fullCounts,
      usage: totalUsageByColor(fullCounts, lengths),
      colors: colors,
      shortColors: shortColors,
      pieces: piecesView
    };
  }

  /* ---------------- 试配单 ---------------- */

  // 服务端创建并保存试配单。payload: { station, pieces, lots }
  function createTrial(yarnState, engineState, payload) {
    payload = payload || {};
    var norm = normalizeLengths(payload.pieces);
    if (!norm.ok) return { ok: false, code: 'bad_lengths', reason: norm.reason };

    var counts = currentCounts(engineState);
    var cones = listCones(yarnState);
    var plan = allocate(counts, norm.lengths, cones, payload.lots || {});

    yarnState.trialSeq += 1;
    var trial = {
      id: 'trial-' + Date.now().toString(36) + '-' + yarnState.trialSeq,
      station: payload.station || null,
      at: Date.now(),
      engineSeq: engineState.seq | 0,
      lengths: norm.lengths,
      counts: counts,
      usage: plan.usage,
      plan: plan
    };
    yarnState.trials[trial.id] = trial;
    yarnState.trialOrder.push(trial.id);
    // 演示内存态：只保留最近 200 张试配单，避免无限增长
    while (yarnState.trialOrder.length > 200) {
      var old = yarnState.trialOrder.shift();
      delete yarnState.trials[old];
    }
    return { ok: true, trial: trial };
  }

  /* ---------------- 确认发纱（核验 + 原子扣减 + 幂等） ---------------- */

  function badOutcome(code, reason, extra) {
    return Object.assign({ status: 'rejected', code: code, reason: reason }, extra || {});
  }

  // 返回 { replay:boolean, outcome }。同一 confirmId 永远返回首次结果。
  function confirmIssue(yarnState, engineState, payload) {
    payload = payload || {};
    var confirmId = cleanText(payload.confirmId);
    if (!confirmId) {
      return { replay: false, outcome: badOutcome('bad_request', '缺少确认编号 confirmId') };
    }
    if (confirmId.length > MAX_ID_LEN + 40) {
      return { replay: false, outcome: badOutcome('bad_request', 'confirmId 过长') };
    }

    // 幂等：重发同次确认，直接回首次结果，不再核验/扣减
    if (Object.prototype.hasOwnProperty.call(yarnState.confirms, confirmId)) {
      return { replay: true, outcome: yarnState.confirms[confirmId] };
    }

    var remember = function (outcome) {
      outcome.confirmId = confirmId;
      outcome.at = Date.now();
      outcome.station = payload.station || null;
      yarnState.confirms[confirmId] = outcome;
      yarnState.confirmOrder.push(confirmId);
      while (yarnState.confirmOrder.length > 500) {
        var old = yarnState.confirmOrder.shift();
        delete yarnState.confirms[old];
      }
      return { replay: false, outcome: outcome };
    };

    var trialId = cleanText(payload.trialId);
    var trial = trialId ? yarnState.trials[trialId] : null;
    if (!trial) {
      return remember(badOutcome('trial_not_found', '试配单不存在或已失效，请按现状重新试配'));
    }

    // 核验一：当前各色用量必须与试配时一致
    var nowCounts = currentCounts(engineState);
    var nowUsage = totalUsageByColor(nowCounts, trial.lengths);
    var usageChanges = [];
    Pattern.PALETTE.forEach(function (c) {
      var before = trial.usage[c.id] | 0;
      var after = nowUsage[c.id] | 0;
      if (before !== after) {
        usageChanges.push({
          color: c.id,
          colorName: c.name,
          trialCm: before,
          nowCm: after,
          deltaCm: after - before
        });
      }
    });
    if (usageChanges.length) {
      var labels = usageChanges.map(function (u) {
        return u.color + '（试配 ' + u.trialCm + 'cm → 现在 ' + u.nowCm + 'cm）';
      }).join('、');
      return remember(badOutcome(
        'usage_changed',
        '试配后确认图的色格数已变化，当前各色用量与试配单不一致：' + labels +
        '。整单退回，库存未动，可按现状重算。',
        { usageChanges: usageChanges, trialId: trialId }
      ));
    }

    // 核验二：原方案各筒当前仍须够用（先汇总每筒应扣，再逐筒检查）
    var needByCone = Object.create(null);
    trial.plan.colors.forEach(function (colorResult) {
      if (colorResult.status !== 'ok') return;
      colorResult.assignments.forEach(function (a) {
        if (!needByCone[a.coneId]) {
          needByCone[a.coneId] = {
            coneId: a.coneId, color: a.color, dyeLot: a.dyeLot, amountCm: 0
          };
        }
        needByCone[a.coneId].amountCm += a.amountCm;
      });
    });

    var coneProblems = [];
    var needs = Object.keys(needByCone).map(function (id) { return needByCone[id]; });
    needs.forEach(function (n) {
      var cone = getCone(yarnState, n.coneId);
      if (!cone) {
        coneProblems.push({
          coneId: n.coneId, kind: 'missing',
          needCm: n.amountCm, remainingCm: 0,
          message: '筒 ' + n.coneId + ' 已不存在'
        });
        return;
      }
      if (cone.color !== n.color || cone.dyeLot !== n.dyeLot) {
        coneProblems.push({
          coneId: n.coneId, kind: 'changed',
          needCm: n.amountCm, remainingCm: cone.remainingCm,
          message: '筒 ' + n.coneId + ' 的色号/染批与原方案不符'
        });
        return;
      }
      if (cone.remainingCm < n.amountCm) {
        coneProblems.push({
          coneId: n.coneId, kind: 'short',
          needCm: n.amountCm, remainingCm: cone.remainingCm,
          shortageCm: n.amountCm - cone.remainingCm,
          message: '筒 ' + n.coneId + ' 余量不足：需 ' + n.amountCm +
            'cm，余 ' + cone.remainingCm + 'cm，缺 ' + (n.amountCm - cone.remainingCm) + 'cm'
        });
      }
    });

    if (coneProblems.length) {
      return remember(badOutcome(
        'cones_unavailable',
        '原方案中的纱筒当前余量不足或已变动（' +
        coneProblems.map(function (p) { return p.message; }).join('；') +
        '）。整单退回，全部余量不变，可按现状重算。',
        { coneProblems: coneProblems, trialId: trialId }
      ));
    }

    // 两项核验通过：按原单一次扣足（同步执行，Node 单线程内检查与扣减之间不会插入别的工位消息）
    var deductions = [];
    needs.forEach(function (n) {
      var cone = yarnState.cones[n.coneId];
      var beforeCm = cone.remainingCm;
      cone.remainingCm = roundCm(beforeCm - n.amountCm);
      deductions.push({
        coneId: n.coneId,
        color: cone.color,
        colorName: Pattern.PALETTE.filter(function (c) { return c.id === cone.color; })[0].name,
        dyeLot: cone.dyeLot,
        amountCm: n.amountCm,
        beforeCm: beforeCm,
        afterCm: cone.remainingCm
      });
    });

    return remember({
      status: 'confirmed',
      code: 'ok',
      reason: '发纱成功，已按原方案一次扣足。',
      trialId: trialId,
      pieceCount: trial.plan.pieceCount,
      lengths: trial.lengths,
      usage: trial.usage,
      deductions: deductions,
      plan: trial.plan
    });
  }

  return {
    MIN_PIECES: MIN_PIECES,
    MAX_PIECES: MAX_PIECES,
    createYarnState: createYarnState,
    validateCone: validateCone,
    upsertCone: upsertCone,
    deleteCone: deleteCone,
    listCones: listCones,
    normalizeLengths: normalizeLengths,
    parseCm: parseCm,
    currentCounts: currentCounts,
    totalUsageByColor: totalUsageByColor,
    allocate: allocate,
    assignWithinLot: assignWithinLot,
    createTrial: createTrial,
    confirmIssue: confirmIssue
  };
});
