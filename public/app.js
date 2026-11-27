/* 双工位协同提花色格前端 */
(function () {
  'use strict';

  var G = JacquardPattern.GRID_SIZE;
  var session = null;
  var ws = null;
  var reconnectDelay = 500;
  var reconnectTimer = null;
  var stopped = false; // 同工位被顶掉后停止自动重连

  var canvas = document.getElementById('grid-canvas');
  var ctx = canvas.getContext('2d');
  var paletteEl = document.getElementById('palette');
  var currentColorEl = document.getElementById('current-color');
  var historyEl = document.getElementById('history');
  var cellInfoEl = document.getElementById('cell-info');
  var connDot = document.getElementById('conn-dot');
  var connText = document.getElementById('conn-text');
  var peerCountEl = document.getElementById('peer-count');
  var pendingCountEl = document.getElementById('pending-count');
  var resendBtn = document.getElementById('resend-btn');
  var picker = document.getElementById('picker');
  var errorToast = document.getElementById('error-toast');
  var toastTimer = null;

  var currentColor = JacquardPattern.PALETTE[0].id;
  var strokeCells = [];
  var strokeSeen = Object.create(null);
  var stroking = false;
  var hoverRC = null;

  /* ---------------- 工位与连接 ---------------- */

  function pickStation(station) {
    if (session) return;
    picker.classList.add('hidden');
    session = new SyncSession(station);
    session.onChange = renderAll;
    document.querySelectorAll('.station-btn').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.station === station);
    });
    stopped = false;
    connect();
  }

  function connect() {
    if (!session || stopped) return;
    var url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
    ws = new WebSocket(url);

    ws.addEventListener('open', function () {
      reconnectDelay = 500;
      session.attach(ws); // hello + 快照对账/补交都在会话内完成
    });

    ws.addEventListener('message', function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'snapshot' && msg.yarn) setYarnInventory(msg.yarn.cones);
      handleYarnProtocol(msg);
      session.handleMessage(msg);
      if (msg.type === 'error' && !msg.duplicate) showError(msg.reason);
    });

    ws.addEventListener('close', function (ev) {
      if (session) session.markDisconnected();
      if (ev.code === 4002) {
        stopped = true;
        alert('本工位已在别处接入，此页面停止同步。请回到新标签操作，或重新选择工位。');
        session = null;
        picker.classList.remove('hidden');
        document.querySelectorAll('.station-btn').forEach(function (b) {
          b.classList.remove('active');
        });
        draw(); // session 为空时回退渲染内置底图
        return;
      }
      scheduleReconnect();
    });

    ws.addEventListener('error', function () {
      try { ws.close(); } catch (e) { /* ignore */ }
    });
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      reconnectDelay = Math.min(reconnectDelay * 2, 8000);
      connect();
    }, reconnectDelay);
  }

  /* ---------------- 配色盘 ---------------- */

  function buildPalette() {
    JacquardPattern.PALETTE.forEach(function (c) {
      var b = document.createElement('button');
      b.className = 'swatch' + (c.id === currentColor ? ' selected' : '');
      b.style.background = c.hex;
      b.dataset.color = c.id;
      b.innerHTML = '<span class="sw-name">' + c.name + '</span>';
      b.addEventListener('click', function () {
        currentColor = c.id;
        paletteEl.querySelectorAll('.swatch').forEach(function (x) {
          x.classList.toggle('selected', x.dataset.color === currentColor);
        });
        renderCurrentColor();
      });
      paletteEl.appendChild(b);
    });
    renderCurrentColor();
  }

  function renderCurrentColor() {
    var c = JacquardPattern.HEX_BY_ID[currentColor];
    currentColorEl.textContent = currentColor;
    currentColorEl.style.background = c;
  }

  /* ---------------- 画布与拖笔 ---------------- */

  function resizeCanvas() {
    var dpr = window.devicePixelRatio || 1;
    var rect = canvas.getBoundingClientRect();
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }
  window.addEventListener('resize', resizeCanvas);

  function cellSize() {
    return canvas.getBoundingClientRect().width / G;
  }

  function eventRC(ev) {
    var rect = canvas.getBoundingClientRect();
    var x = (ev.clientX - rect.left);
    var y = (ev.clientY - rect.top);
    var s = rect.width / G;
    var col = Math.floor(x / s);
    var row = Math.floor(y / s);
    if (row < 0 || row >= G || col < 0 || col >= G) return null;
    return { row: row, col: col };
  }

  canvas.addEventListener('pointerdown', function (ev) {
    if (!session) return;
    ev.preventDefault();
    canvas.setPointerCapture(ev.pointerId);
    stroking = true;
    strokeCells = [];
    strokeSeen = Object.create(null);
    addStrokeCell(eventRC(ev));
  });

  canvas.addEventListener('pointermove', function (ev) {
    var rc = eventRC(ev);
    hoverRC = rc;
    if (stroking) addStrokeCell(rc);
    draw();
    updateCellInfo();
  });

  canvas.addEventListener('pointerup', function (ev) {
    if (!stroking) return;
    ev.preventDefault();
    stroking = false;
    canvas.releasePointerCapture(ev.pointerId);
    if (strokeCells.length && session) {
      // 整笔多格作为一个操作提交；断线时进入 pending，重连自动补交
      session.makePaint(currentColor, strokeCells);
    }
    strokeCells = [];
    strokeSeen = Object.create(null);
    draw();
  });

  canvas.addEventListener('pointerleave', function () {
    hoverRC = null;
    updateCellInfo();
    draw();
  });

  function addStrokeCell(rc) {
    if (!rc) return;
    var key = rc.row + ',' + rc.col;
    if (strokeSeen[key]) return;
    strokeSeen[key] = true;
    strokeCells.push(rc);
    draw();
  }

  function draw() {
    var rect = canvas.getBoundingClientRect();
    var size = rect.width;
    var s = size / G;
    var grid = session ? session.viewGrid() : JacquardPattern.buildGrid();

    for (var r = 0; r < G; r++) {
      for (var c = 0; c < G; c++) {
        ctx.fillStyle = grid[r][c].hex;
        ctx.fillRect(c * s, r * s, s + 0.5, s + 0.5);
      }
    }

    // 正在拖的格子用当前画笔预览
    if (stroking) {
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = JacquardPattern.HEX_BY_ID[currentColor];
      strokeCells.forEach(function (rc) {
        ctx.fillRect(rc.col * s, rc.row * s, s, s);
      });
      ctx.globalAlpha = 1;
    }

    // 悬停描边
    if (hoverRC) {
      ctx.strokeStyle = '#c79a3a';
      ctx.lineWidth = 2;
      ctx.strokeRect(hoverRC.col * s + 1, hoverRC.row * s + 1, s - 2, s - 2);
    }

    // 格线
    ctx.strokeStyle = 'rgba(0,0,0,0.18)';
    ctx.lineWidth = 1;
    for (var i = 0; i <= G; i++) {
      ctx.beginPath(); ctx.moveTo(i * s, 0); ctx.lineTo(i * s, size); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, i * s); ctx.lineTo(size, i * s); ctx.stroke();
    }
  }

  function updateCellInfo() {
    if (!hoverRC || !session) return;
    var stack = session.cellStack(hoverRC.row, hoverRC.col);
    var base = JacquardPattern.buildGrid()[hoverRC.row][hoverRC.col];
    var lines = ['格 (' + hoverRC.row + ',' + hoverRC.col + ') 底图=' + base.baseColor];
    if (!stack.length) {
      lines.push('无有效改色层，显示底图色');
    } else {
      lines.push('叠层（下层→上层）: ' + stack.map(function (p, i) {
        return '#' + (i + 1) + ' 工位' + p.author + '·' + p.color +
          (p.id && session.pending.some(function (q) { return q.id === p.id; }) ? '·待确认' : '');
      }).join(' / '));
    }
    cellInfoEl.textContent = lines.join('；');
  }

  /* ---------------- 笔迹面板（任意撤销/恢复） ---------------- */

  function renderHistory() {
    historyEl.innerHTML = '';
    if (!session) return;
    var items = session.history();
    if (!items.length) {
      var li = document.createElement('li');
      li.className = 'empty';
      li.textContent = '还没有笔迹，拖一笔试试。';
      historyEl.appendChild(li);
      return;
    }
    items.forEach(function (p) {
      var li = document.createElement('li');
      var isPending = session.pending.some(function (q) {
        return q.type === 'paint' && q.id === p.id;
      });
      li.className = 'history-item' + (p.active ? '' : ' inactive') + (isPending ? ' pending' : '');

      var chip = document.createElement('span');
      chip.className = 'hi-chip';
      chip.style.background = JacquardPattern.HEX_BY_ID[p.color];

      var meta = document.createElement('span');
      meta.className = 'hi-meta';
      var label = p.color + ' · ' + p.cells.length + '格 · #' + p.seq +
        (isPending ? ' · 待确认' : '') + (p.active ? '' : ' · 已撤销');
      meta.innerHTML = label + '<br><small>' + p.id.slice(0, 8) + '</small>';

      var btn = document.createElement('button');
      btn.className = 'hi-toggle';
      btn.textContent = p.active ? '撤销' : '恢复';
      btn.addEventListener('click', function () {
        if (!session) return;
        session.makeToggle(p.id, p.active ? 'undo' : 'redo');
      });

      li.appendChild(chip);
      li.appendChild(meta);
      li.appendChild(btn);
      historyEl.appendChild(li);
    });
  }

  /* ---------------- 状态栏 ---------------- */

  function renderStatus() {
    if (!session) return;
    var on = session.connected;
    connDot.className = 'conn-dot ' + (on ? 'on' : 'off');
    connText.textContent = on ? '已连接' : '断线中（可继续操作，重连自动补交）';
    peerCountEl.textContent = session.peerCount;
    pendingCountEl.textContent = session.pending.length;
    resendBtn.disabled = session.pending.length === 0 || !on;
  }

  resendBtn.addEventListener('click', function () {
    if (session) session.resendPending();
  });

  function showError(text) {
    errorToast.textContent = '服务端提示：' + text;
    errorToast.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      errorToast.classList.add('hidden');
    }, 4000);
  }

  function renderAll() {
    draw();
    renderHistory();
    renderStatus();
    updateCellInfo();
    renderLotChoicesIfNeeded();
    renderTrialLiveWarning();
    updateYarnButtons();
  }

  /* =====================================================================
   * 试织备纱面板
   * ===================================================================== */

  var yarnCones = [];
  var yarnWaiters = new Map();
  var yarnReqSeq = 0;

  var pieceCountSel = document.getElementById('piece-count');
  var pieceLengthsEl = document.getElementById('piece-lengths');
  var lotChoicesEl = document.getElementById('lot-choices');
  var trialBtn = document.getElementById('trial-btn');
  var trialBasisEl = document.getElementById('trial-basis');
  var trialInputMsgEl = document.getElementById('trial-input-msg');
  var trialResultEl = document.getElementById('trial-result');
  var trialLiveWarningEl = document.getElementById('trial-live-warning');
  var confirmBtn = document.getElementById('confirm-btn');
  var recalcBtn = document.getElementById('recalc-btn');
  var resendConfirmBtn = document.getElementById('resend-confirm-btn');
  var confirmResultEl = document.getElementById('confirm-result');

  var coneForm = document.getElementById('cone-form');
  var coneTubeInput = document.getElementById('cone-tube');
  var coneColorSel = document.getElementById('cone-color');
  var coneLotInput = document.getElementById('cone-lot');
  var coneRemainInput = document.getElementById('cone-remain');
  var coneFormMsgEl = document.getElementById('cone-form-msg');
  var coneTbody = document.getElementById('cone-tbody');

  var pieceLengths = [10, 10]; // 与默认 2 片对应；用户输入后按片保存
  var lotChoice = {};         // color -> 指定染批（'' 表示自动）
  var lotChoiceSig = '';
  var lastTrial = null;
  var lastConfirm = null;      // { confirmId, trialId, msg }
  var confirmBusy = false;
  var trialBusy = false;

  function yarnUuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return 'cfm-' + window.crypto.randomUUID();
    }
    return 'cfm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function yarnRequest(type, payload) {
    return new Promise(function (resolve, reject) {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        reject(new Error('WS_NOT_OPEN'));
        return;
      }
      var reqId = 'yreq-' + (++yarnReqSeq) + '-' + Date.now().toString(36);
      var timer = setTimeout(function () {
        yarnWaiters.delete(reqId);
        reject(new Error('服务端响应超时，请重试'));
      }, 8000);
      yarnWaiters.set(reqId, { resolve: resolve, reject: reject, timer: timer });
      var body = Object.assign({ type: type, reqId: reqId }, payload);
      ws.send(JSON.stringify(body));
    });
  }

  function handleYarnProtocol(msg) {
    if (msg.type === 'yarn:inventory') {
      setYarnInventory(msg.yarn && msg.yarn.cones);
      return;
    }
    if (msg.type !== 'yarn:error' &&
        msg.type !== 'yarn:trialResult' &&
        msg.type !== 'yarn:confirmResult' &&
        msg.type !== 'yarn:mutationResult') {
      return;
    }
    var waiter = msg.reqId != null ? yarnWaiters.get(msg.reqId) : null;
    if (msg.type === 'yarn:error') {
      var err = new Error(msg.reason || '服务端拒绝了备纱请求');
      err.code = msg.code;
      if (waiter) {
        clearTimeout(waiter.timer);
        yarnWaiters.delete(msg.reqId);
        waiter.reject(err);
      } else {
        showError(err.message);
      }
      return;
    }
    if (waiter) {
      clearTimeout(waiter.timer);
      yarnWaiters.delete(msg.reqId);
      waiter.resolve(msg);
    }
  }

  function setYarnInventory(cones) {
    yarnCones = Array.isArray(cones) ? cones : [];
    renderConeTable();
    renderLotChoicesIfNeeded(true);
    renderTrialLiveWarning();
  }

  function findCone(tubeId) {
    for (var i = 0; i < yarnCones.length; i++) {
      if (yarnCones[i].tubeId === tubeId) return yarnCones[i];
    }
    return null;
  }

  /* ---------- ① 纱筒表单与库存表 ---------- */

  function initConeColorOptions() {
    JacquardPattern.PALETTE.forEach(function (c) {
      var opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = c.id + '（' + c.name + '）';
      coneColorSel.appendChild(opt);
    });
  }

  function showConeFormMsg(text, isError) {
    coneFormMsgEl.textContent = text || '';
    coneFormMsgEl.className = 'form-msg' + (isError ? ' error' : ' ok');
  }

  function resetConeForm() {
    coneForm.reset();
    showConeFormMsg('', false);
  }

  coneForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var cone = {
      tubeId: coneTubeInput.value,
      color: coneColorSel.value,
      dyeLot: coneLotInput.value,
      remainingCm: coneRemainInput.value
    };
    var check = YarnPrep.validateCone(cone);
    if (!check.ok) {
      showConeFormMsg(check.reason, true);
      return;
    }
    coneRemainInput.value = String(check.cone.remainingCm);
    doUpsertCone(check.cone);
  });

  document.getElementById('cone-reset-form').addEventListener('click', resetConeForm);

  document.getElementById('cone-seed-btn').addEventListener('click', function () {
    seedExampleCones();
  });

  function doUpsertCone(cone) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showConeFormMsg('未连接工位，暂不能录入（连接恢复后再试）', true);
      return;
    }
    yarnRequest('yarn:upsertCone', { cone: cone }).then(function (msg) {
      if (msg.yarn) setYarnInventory(msg.yarn.cones);
      showConeFormMsg('已保存筒 ' + cone.tubeId, false);
      coneTubeInput.focus();
    }).catch(function (err) {
      if (err.message === 'WS_NOT_OPEN') {
        showConeFormMsg('未连接工位，暂不能录入', true);
      } else {
        showConeFormMsg(err.message, true);
      }
    });
  }

  // 示例库存：每个常用色一个大筒；gold 额外给两个同染批筒，方便演示“同染批分筒”
  function seedExampleCones() {
    var seed = [];
    JacquardPattern.PALETTE.forEach(function (c, i) {
      seed.push({
        tubeId: 'S-' + c.id,
        color: c.id,
        dyeLot: 'LOT-' + (i % 2 === 0 ? '甲' : '乙'),
        remainingCm: 60000
      });
    });
    seed.push({ tubeId: 'S-gold-2', color: 'gold', dyeLot: 'LOT-甲', remainingCm: 60000 });
    seed.push({ tubeId: 'S-gold-3', color: 'gold', dyeLot: 'LOT-甲', remainingCm: 60000 });

    var chain = Promise.resolve();
    seed.forEach(function (cone) {
      chain = chain.then(function () {
        return yarnRequest('yarn:upsertCone', { cone: cone }).catch(function () { /* 忽略单个失败 */ });
      });
    });
    chain.then(function () { showConeFormMsg('已填入 ' + seed.length + ' 个示例纱筒', false); });
  }

  function renderConeTable() {
    coneTbody.innerHTML = '';
    if (!yarnCones.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'empty';
      td.textContent = '还没有纱筒，先录入或点“填入示例筒”。';
      tr.appendChild(td);
      coneTbody.appendChild(tr);
      return;
    }
    yarnCones.forEach(function (cone) {
      var tr = document.createElement('tr');

      var tdId = document.createElement('td');
      tdId.textContent = cone.tubeId;
      tdId.className = 'tube-id';

      var tdColor = document.createElement('td');
      var chip = document.createElement('span');
      chip.className = 'mini-chip';
      chip.style.background = JacquardPattern.HEX_BY_ID[cone.color] || '#999';
      var colorDef = JacquardPattern.PALETTE.filter(function (c) { return c.id === cone.color; })[0];
      tdColor.appendChild(chip);
      tdColor.appendChild(document.createTextNode(
        cone.color + (colorDef ? '·' + colorDef.name : '')
      ));

      var tdLot = document.createElement('td');
      tdLot.textContent = cone.dyeLot;

      var tdRemain = document.createElement('td');
      tdRemain.className = 'num' + (cone.remainingCm === 0 ? ' zero' : '');
      tdRemain.textContent = cone.remainingCm;

      var tdOps = document.createElement('td');
      tdOps.className = 'row-ops';
      var editBtn = document.createElement('button');
      editBtn.className = 'mini-btn';
      editBtn.textContent = '改';
      editBtn.title = '把该筒填入表单修改';
      editBtn.addEventListener('click', function () {
        coneTubeInput.value = cone.tubeId;
        coneColorSel.value = cone.color;
        coneLotInput.value = cone.dyeLot;
        coneRemainInput.value = String(cone.remainingCm);
        showConeFormMsg('正在修改筒 ' + cone.tubeId + '，提交即覆盖', false);
        coneRemainInput.focus();
      });
      var delBtn = document.createElement('button');
      delBtn.className = 'mini-btn danger';
      delBtn.textContent = '删';
      delBtn.title = '删除该筒';
      delBtn.addEventListener('click', function () {
        if (!window.confirm('确定删除纱筒 ' + cone.tubeId + ' ？')) return;
        yarnRequest('yarn:deleteCone', { tubeId: cone.tubeId }).then(function (msg) {
          if (msg.yarn) setYarnInventory(msg.yarn.cones);
        }).catch(function (err) { showConeFormMsg(err.message, true); });
      });
      tdOps.appendChild(editBtn);
      tdOps.appendChild(delBtn);

      tr.appendChild(tdId);
      tr.appendChild(tdColor);
      tr.appendChild(tdLot);
      tr.appendChild(tdRemain);
      tr.appendChild(tdOps);
      coneTbody.appendChild(tr);
    });
  }

  /* ---------- ② 片长输入 ---------- */

  function renderPieceLengthInputs() {
    var count = parseInt(pieceCountSel.value, 10);
    // 调整保存数组长度，保留已填值
    while (pieceLengths.length < count) pieceLengths.push(10);
    pieceLengths.length = count;

    pieceLengthsEl.innerHTML = '';
    for (var i = 0; i < count; i++) {
      (function (idx) {
        var wrap = document.createElement('label');
        wrap.className = 'length-item';
        wrap.innerHTML = '<span class="piece-tag">第 ' + (idx + 1) + ' 片</span>' +
          '<input type="number" min="1" step="1" class="piece-length-input" ' +
          'value="' + (pieceLengths[idx] == null ? '' : pieceLengths[idx]) + '" />' +
          '<span class="unit">cm/格</span>';
        var input = wrap.querySelector('input');
        input.addEventListener('input', function () {
          pieceLengths[idx] = input.value;
        });
        pieceLengthsEl.appendChild(wrap);
      })(i);
    }
  }

  pieceCountSel.addEventListener('change', renderPieceLengthInputs);

  function readLengths() {
    var inputs = pieceLengthsEl.querySelectorAll('.piece-length-input');
    var pieces = [];
    for (var i = 0; i < inputs.length; i++) {
      var raw = String(inputs[i].value == null ? '' : inputs[i].value).trim();
      if (!/^\d+$/.test(raw)) {
        return { ok: false, reason: '第 ' + (i + 1) + ' 片的每格纱长须为正整数厘米' };
      }
      var n = parseInt(raw, 10);
      if (!Number.isInteger(n) || n < 1) {
        return { ok: false, reason: '第 ' + (i + 1) + ' 片的每格纱长须为正整数厘米（≥1）' };
      }
      if (n > 1000000) return { ok: false, reason: '第 ' + (i + 1) + ' 片纱长过大' };
      pieces.push({ lengthCm: n });
    }
    if (pieces.length < 1 || pieces.length > 6) return { ok: false, reason: '片数须为 1～6' };
    return { ok: true, pieces: pieces };
  }

  /* ---------- 染批选择（按服务端确认图当前色格） ---------- */

  function confirmedCounts() {
    if (!session) return null;
    return YarnPrep.currentCounts(session.confirmed);
  }

  function renderLotChoicesIfNeeded(force) {
    var counts = confirmedCounts();
    if (!counts) {
      lotChoicesEl.innerHTML = '<p class="hint">选择工位并连上后，这里按<b>服务端确认图</b>列出当前有色格的颜色及其可选染批。</p>';
      lotChoiceSig = '';
      return;
    }
    var lotsByColor = {};
    yarnCones.forEach(function (c) {
      (lotsByColor[c.color] = lotsByColor[c.color] || []);
      if (lotsByColor[c.color].indexOf(c.dyeLot) < 0) lotsByColor[c.color].push(c.dyeLot);
    });
    var parts = [];
    JacquardPattern.PALETTE.forEach(function (c) {
      if (counts[c.id] > 0) {
        parts.push(c.id + ':' + counts[c.id] + ':' + (lotsByColor[c.id] || []).slice().sort().join('|'));
      }
    });
    var sig = parts.join(';;');
    if (!force && sig === lotChoiceSig && lotChoicesEl.childNodes.length) return;
    lotChoiceSig = sig;

    // 清掉已经没有色格的颜色选择
    Object.keys(lotChoice).forEach(function (color) {
      if (!counts[color]) delete lotChoice[color];
    });

    lotChoicesEl.innerHTML = '';
    var activeColors = JacquardPattern.PALETTE.filter(function (c) { return counts[c.id] > 0; });
    if (!activeColors.length) {
      lotChoicesEl.innerHTML = '<p class="hint">确认图上暂时没有任何色格（异常状态）。</p>';
      return;
    }
    activeColors.forEach(function (c) {
      var lots = (lotsByColor[c.id] || []).slice().sort();
      var row = document.createElement('div');
      row.className = 'lot-row';

      var label = document.createElement('span');
      label.className = 'lot-color-label';
      var chip = document.createElement('span');
      chip.className = 'mini-chip';
      chip.style.background = c.hex;
      label.appendChild(chip);
      label.appendChild(document.createTextNode(c.id + '·' + c.name + ' ' + counts[c.id] + '格'));

      var sel = document.createElement('select');
      var autoOpt = document.createElement('option');
      autoOpt.value = '';
      autoOpt.textContent = lots.length ? '自动（任选可行染批）' : '库存无此色纱筒';
      sel.appendChild(autoOpt);
      lots.forEach(function (lot) {
        var opt = document.createElement('option');
        opt.value = lot;
        opt.textContent = lot;
        sel.appendChild(opt);
      });
      var prev = lotChoice[c.id] || '';
      if (prev && lots.indexOf(prev) >= 0) sel.value = prev;
      else { sel.value = ''; lotChoice[c.id] = ''; }
      sel.addEventListener('change', function () { lotChoice[c.id] = sel.value; });

      row.appendChild(label);
      row.appendChild(sel);
      lotChoicesEl.appendChild(row);
    });
  }

  /* ---------- ③ 试配与逐片结果 ---------- */

  function showTrialInputMsg(text, isError) {
    trialInputMsgEl.textContent = text || '';
    trialInputMsgEl.className = 'form-msg' + (isError ? ' error' : ' ok');
  }

  trialBtn.addEventListener('click', function () { runTrial(); });
  recalcBtn.addEventListener('click', function () { runTrial(); });

  function runTrial() {
    if (!session || !session.connected || !ws || ws.readyState !== WebSocket.OPEN) {
      showTrialInputMsg('未连接工位：试配以服务端确认图为准，请连上后再试。', true);
      return;
    }
    var read = readLengths();
    if (!read.ok) { showTrialInputMsg(read.reason, true); return; }
    showTrialInputMsg('试配计算中…', false);
    trialBusy = true;
    updateYarnButtons();

    yarnRequest('yarn:trial', { pieces: read.pieces, lots: lotChoice })
      .then(function (msg) {
        showTrialInputMsg('', false);
        lastTrial = msg.trial;
        lastConfirm = null;
        confirmResultEl.innerHTML = '';
        renderTrialResult();
        updateYarnButtons();
      })
      .catch(function (err) {
        showTrialInputMsg(err.message === 'WS_NOT_OPEN' ? 'WS_NOT_OPEN：连接已断开' : err.message, true);
      })
      .then(function () { trialBusy = false; updateYarnButtons(); });
  }

  function el(tag, className, text) {
    var e = document.createElement(tag);
    if (className) e.className = className;
    if (text != null) e.textContent = text;
    return e;
  }

  function renderTrialResult() {
    trialResultEl.innerHTML = '';
    if (!lastTrial) {
      trialResultEl.appendChild(el('p', 'hint',
        '填好每格纱长后点“试配”：这里逐片列出配齐整批所需的筒号与用量；配不齐会标出色号。'));
      trialBasisEl.textContent = '';
      renderTrialLiveWarning();
      return;
    }
    var trial = lastTrial;
    var plan = trial.plan;
    trialBasisEl.textContent = '试配单 ' + trial.id + '（依据服务端图 seq=' + trial.engineSeq + '）';

    var banner = el('div', 'plan-banner ' + (plan.feasible ? 'ok' : 'bad'));
    if (plan.feasible) {
      banner.textContent = '✓ 可以配齐：' + plan.pieceCount + ' 片样的全部颜色均已分配到筒，确认后按此单扣纱。';
    } else {
      banner.innerHTML = '✗ 以下色号配不齐：' +
        plan.shortColors.map(function (c) {
          var d = JacquardPattern.PALETTE.filter(function (x) { return x.id === c; })[0];
          return '<span class="short-color-tag">' + c + (d ? '·' + d.name : '') + '</span>';
        }).join(' ') +
        '<br><small>规则：每色只能用一个染批、每片每色不可拆筒；可补充该色纱筒/调整染批后按现状重算。</small>';
    }
    trialResultEl.appendChild(banner);

    // 逐片列出
    var piecesWrap = el('div', 'plan-pieces');
    plan.pieces.forEach(function (piece) {
      var card = el('div', 'plan-piece' + (piece.items.some(function (it) { return it.status === 'short'; }) ? ' has-short' : ''));
      card.appendChild(el('div', 'plan-piece-title',
        '第 ' + piece.piece + ' 片 · 每格 ' + piece.lengthCm + ' cm'));
      var table = el('table', 'plan-line-table');
      var tb = document.createElement('tbody');
      piece.items.forEach(function (it) {
        var tr = document.createElement('tr');

        var tdColor = document.createElement('td');
        var chip = el('span', 'mini-chip');
        chip.style.background = it.hex;
        tdColor.appendChild(chip);
        tdColor.appendChild(document.createTextNode(it.color));

        var tdCalc = el('td', 'num', it.count + '格×' + it.lengthCm + '=' + it.amountCm + 'cm');

        var tdAlloc = document.createElement('td');
        if (it.status === 'ok') {
          tdAlloc.appendChild(el('span', 'alloc-ok', '→ 筒 ' + it.coneId));
          tdAlloc.appendChild(el('small', 'alloc-lot', '染批 ' + it.dyeLot));
        } else {
          tdAlloc.appendChild(el('span', 'alloc-short', '色号 ' + it.color + ' 配不齐'));
        }

        tr.appendChild(tdColor);
        tr.appendChild(tdCalc);
        tr.appendChild(tdAlloc);
        tb.appendChild(tr);
      });
      table.appendChild(tb);
      card.appendChild(table);
      piecesWrap.appendChild(card);
    });
    trialResultEl.appendChild(piecesWrap);

    // 按筒汇总（整批每个筒要扣多少、供哪几片）
    var sumTitle = el('div', 'cone-summary-title', '按筒汇总（确认时每筒一次扣足）');
    trialResultEl.appendChild(sumTitle);
    var sumTable = el('table', 'cone-summary-table');
    sumTable.innerHTML = '<thead><tr><th>筒号</th><th>色号</th><th>染批</th><th class="num">本批用量cm</th><th>供片</th></tr></thead>';
    var stb = document.createElement('tbody');
    plan.colors.forEach(function (cr) {
      cr.coneSummary.forEach(function (s) {
        var tr = document.createElement('tr');
        tr.appendChild(el('td', 'tube-id', s.coneId));
        tr.appendChild(el('td', '', cr.color));
        tr.appendChild(el('td', '', s.dyeLot));
        tr.appendChild(el('td', 'num strong', String(s.amountCm)));
        tr.appendChild(el('td', '', s.pieces.map(function (p) { return '第' + p + '片'; }).join('、')));
        stb.appendChild(tr);
      });
    });
    if (!stb.childNodes.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'empty';
      td.textContent = '尚无可扣筒（存在配不齐的颜色）。';
      tr.appendChild(td);
      stb.appendChild(tr);
    }
    sumTable.appendChild(stb);
    trialResultEl.appendChild(sumTable);

    renderTrialLiveWarning();
  }

  // 试配后若图或库存又变了，给出即时提示（最终以确认时服务端核验为准）
  function trialDrift() {
    if (!lastTrial || !session) return null;
    var countsNow = YarnPrep.currentCounts(session.confirmed);
    var changedColors = [];
    JacquardPattern.PALETTE.forEach(function (c) {
      var before = lastTrial.counts[c.id] | 0;
      var after = countsNow[c.id] | 0;
      if (before !== after) {
        changedColors.push({ color: c.id, before: before, after: after });
      }
    });
    var coneIssues = [];
    var seenCone = Object.create(null);
    lastTrial.plan.colors.forEach(function (cr) {
      cr.coneSummary.forEach(function (s) {
        if (seenCone[s.coneId]) return;
        seenCone[s.coneId] = true;
        var cone = findCone(s.coneId);
        if (!cone) {
          coneIssues.push({ coneId: s.coneId, text: '筒 ' + s.coneId + ' 已不存在' });
        } else if (cone.remainingCm < s.amountCm) {
          coneIssues.push({
            coneId: s.coneId,
            text: '筒 ' + s.coneId + ' 余量已降到 ' + cone.remainingCm + 'cm < 需 ' + s.amountCm + 'cm'
          });
        }
      });
    });
    return { changedColors: changedColors, coneIssues: coneIssues };
  }

  function renderTrialLiveWarning() {
    if (!trialLiveWarningEl) return;
    trialLiveWarningEl.innerHTML = '';
    if (!lastTrial) return;
    // 该试配单已成功发纱：以成功回执为准，不再显示“现在确认会失败”的漂移提示
    if (lastConfirm && lastConfirm.trialId === lastTrial.id &&
        lastConfirm.msg && lastConfirm.msg.result && lastConfirm.msg.result.status === 'confirmed') {
      return;
    }
    var drift = trialDrift();
    if (!drift) return;
    if (drift.changedColors.length) {
      var box = el('div', 'live-warn');
      box.textContent = '⚠ 试配后确认图又被修改，色格数已变（' +
        drift.changedColors.map(function (d) {
          return d.color + ' ' + d.before + '→' + d.after + '格';
        }).join('，') + '）。现在确认会因“用量不一致”被整单退回，请按现状重算。';
      trialLiveWarningEl.appendChild(box);
    }
    if (drift.coneIssues.length) {
      var box2 = el('div', 'live-warn');
      box2.textContent = '⚠ 库存已有变化：' +
        drift.coneIssues.map(function (d) { return d.text; }).join('；') +
        '。现在确认可能因“原方案筒余量不足”被退回。';
      trialLiveWarningEl.appendChild(box2);
    }
  }

  /* ---------- 确认发纱与幂等重发 ---------- */

  confirmBtn.addEventListener('click', function () {
    if (!lastTrial || !lastTrial.plan.feasible || confirmBusy) return;
    var confirmId = yarnUuid();
    sendConfirm(confirmId, lastTrial.id);
  });

  resendConfirmBtn.addEventListener('click', function () {
    if (!lastConfirm || confirmBusy) return;
    sendConfirm(lastConfirm.confirmId, lastConfirm.trialId);
  });

  function sendConfirm(confirmId, trialId) {
    confirmBusy = true;
    updateYarnButtons();
    yarnRequest('yarn:confirm', { confirmId: confirmId, trialId: trialId })
      .then(function (msg) {
        lastConfirm = { confirmId: confirmId, trialId: trialId, msg: msg };
        if (msg.yarn) setYarnInventory(msg.yarn.cones);
        renderConfirmResult();
      })
      .catch(function (err) {
        lastConfirm = {
          confirmId: confirmId, trialId: trialId,
          msg: null, transportError: err.message === 'WS_NOT_OPEN' ? '连接已断开，未收到服务端结果；恢复后可用同一确认号重发查询' : err.message
        };
        renderConfirmResult();
      })
      .then(function () { confirmBusy = false; updateYarnButtons(); });
  }

  function renderConfirmResult() {
    confirmResultEl.innerHTML = '';
    if (!lastConfirm) { updateYarnButtons(); return; }
    var lc = lastConfirm;

    if (lc.transportError) {
      var ebox = el('div', 'confirm-box bad');
      ebox.appendChild(el('div', 'confirm-title', '请求未获应答'));
      ebox.appendChild(el('div', '', lc.transportError));
      ebox.appendChild(el('div', 'confirm-id', '确认号：' + lc.confirmId + '（请点“重发同次确认”查原结果，不会重复扣纱）'));
      confirmResultEl.appendChild(ebox);
      updateYarnButtons();
      return;
    }

    var msg = lc.msg;
    var outcome = msg.result || {};
    var ok = outcome.status === 'confirmed';
    var box = el('div', 'confirm-box ' + (ok ? 'ok' : 'bad'));

    var title = el('div', 'confirm-title',
      (msg.replay ? '↻ 原结果重放（同一确认号，未再次核验/扣减）：' : '') +
      (ok ? '✓ ' + outcome.reason : '✗ ' + outcome.reason));
    box.appendChild(title);
    box.appendChild(el('div', 'confirm-id', '确认号：' + lc.confirmId));

    if (ok && Array.isArray(outcome.deductions)) {
      var table = el('table', 'deduct-table');
      table.innerHTML = '<thead><tr><th>筒号</th><th>色号</th><th>染批</th><th class="num">扣减cm</th><th class="num">扣前</th><th class="num">扣后余量</th></tr></thead>';
      var tb = document.createElement('tbody');
      outcome.deductions.forEach(function (d) {
        var tr = document.createElement('tr');
        tr.appendChild(el('td', 'tube-id', d.coneId));
        tr.appendChild(el('td', '', d.color));
        tr.appendChild(el('td', '', d.dyeLot));
        tr.appendChild(el('td', 'num strong', '-' + d.amountCm));
        tr.appendChild(el('td', 'num', String(d.beforeCm)));
        tr.appendChild(el('td', 'num strong', String(d.afterCm)));
        tb.appendChild(tr);
      });
      table.appendChild(tb);
      box.appendChild(table);
    }

    if (!ok && Array.isArray(outcome.usageChanges) && outcome.usageChanges.length) {
      var ul = el('ul', 'detail-list');
      outcome.usageChanges.forEach(function (u) {
        ul.appendChild(el('li', '', u.color + '·' + u.colorName + '：试配用量 ' +
          u.trialCm + 'cm，当前应为 ' + u.nowCm + 'cm（差 ' + (u.deltaCm >= 0 ? '+' : '') + u.deltaCm + '）'));
      });
      box.appendChild(ul);
    }
    if (!ok && Array.isArray(outcome.coneProblems) && outcome.coneProblems.length) {
      var ul2 = el('ul', 'detail-list');
      outcome.coneProblems.forEach(function (p) { ul2.appendChild(el('li', '', p.message)); });
      box.appendChild(ul2);
    }
    if (!ok) {
      box.appendChild(el('div', 'recheck-hint', '库存余量未变。请按当前图/库存点“按现状重算”，生成新试配单后再确认。'));
    }

    confirmResultEl.appendChild(box);
    updateYarnButtons();
  }

  function updateYarnButtons() {
    if (!confirmBtn) return;
    var connected = !!(session && session.connected && ws && ws.readyState === WebSocket.OPEN);
    trialBtn.disabled = !connected || trialBusy;
    trialBtn.textContent = trialBusy ? '试配计算中…' : '试配（不扣纱）';

    var issued = !!(lastTrial && lastConfirm && lastConfirm.trialId === lastTrial.id &&
      lastConfirm.msg && lastConfirm.msg.result && lastConfirm.msg.result.status === 'confirmed');
    confirmBtn.disabled = !(lastTrial && lastTrial.plan.feasible && connected && !confirmBusy && !issued);
    if (confirmBusy) confirmBtn.textContent = '正在服务端核验…';
    else if (issued) confirmBtn.textContent = '本单已发纱（改长度/改图后请重新试配）';
    else confirmBtn.textContent = '确认发纱（按原单一次扣足）';

    recalcBtn.hidden = !lastTrial;
    recalcBtn.disabled = !connected || confirmBusy || trialBusy;
    resendConfirmBtn.hidden = !lastConfirm;
    resendConfirmBtn.disabled = confirmBusy;
  }

  function initYarnPanel() {
    initConeColorOptions();
    renderPieceLengthInputs();
    renderConeTable();
    updateYarnButtons();
  }

  /* ---------------- 启动 ---------------- */

  document.querySelectorAll('[data-station]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      pickStation(btn.dataset.station);
    });
  });

  var param = new URLSearchParams(location.search).get('station');
  buildPalette();
  initYarnPanel();
  resizeCanvas();
  if (param === 'A' || param === 'B') pickStation(param);
})();
