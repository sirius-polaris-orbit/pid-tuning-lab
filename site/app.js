/* 调参不靠猜 · 页面逻辑（零依赖） */
(function () {
  'use strict';
  var core = window.PidCore;

  var FIELDS = [
    { key: 'kp', sym: 'Kp', label: '比例', hint: '推力', min: 0, max: 10, step: 0.05, def: 3.0 },
    { key: 'ki', sym: 'Ki', label: '积分', hint: '消差', min: 0, max: 8, step: 0.05, def: 3.0 },
    { key: 'kd', sym: 'Kd', label: '微分', hint: '刹车', min: 0, max: 2, step: 0.01, def: 0.80 },
    { key: 'target', sym: 'r', label: '目标值', hint: '想到的位置', min: 0.2, max: 2, step: 0.05, def: 1.0 },
    { key: 'disturbance', sym: 'd', label: '扰动', hint: '6.5s 时推一把', min: -0.6, max: 0.6, step: 0.05, def: 0 }
  ];

  var state = {};
  FIELDS.forEach(function (f) { state[f.key] = f.def; });
  state.signal = 'step'; state.noise = 0; state.tf = 0.08;
  state.aw = true; state.seed = 42; state.lambda = 0.8; state.omega = 2.5;
  state.view = 'full';
  var pinned = null;        // {result, metrics, params}
  var current = null;       // {result, metrics}
  var revealUntil = Infinity; // 重播动画进度（秒）
  var cursorIndex = null;  // 时间游标采样索引（与 CSV 同源）
  var snapshots = [];      // 参数快照栈（历史/撤销/对照单一状态源）
  var rafId = null;
  var reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  /* ---------- 控件生成 ---------- */
  var controlsEl = document.getElementById('controls');
  var inputs = {};
  FIELDS.forEach(function (f) {
    var wrap = document.createElement('div');
    wrap.className = 'control'; wrap.id = 'control-' + f.key;
    wrap.innerHTML =
      '<div class="control-head">' +
        '<label for="range-' + f.key + '"><span class="sym">' + f.sym + '</span> ' + f.label +
        '<span class="hint">' + f.hint + '</span></label>' +
        '<span class="control-value"><input id="num-' + f.key + '" type="number" ' +
          'min="' + f.min + '" max="' + f.max + '" step="' + f.step + '" inputmode="decimal" aria-label="' + f.label + '数值"></span>' +
      '</div>' +
      '<input id="range-' + f.key + '" type="range" min="' + f.min + '" max="' + f.max + '" step="' + f.step + '">' +
      '<div class="control-scale"><span>' + f.min + '</span><span>' + f.max + '</span></div>';
    controlsEl.appendChild(wrap);
    inputs[f.key] = {
      range: wrap.querySelector('#range-' + f.key),
      num: wrap.querySelector('#num-' + f.key),
      field: f
    };
    inputs[f.key].range.addEventListener('input', function (ev) {
      setValue(f.key, parseFloat(ev.target.value), 'range');
    });
    inputs[f.key].range.addEventListener('change', function () { commitSnapshot('手调'); });
    inputs[f.key].num.addEventListener('change', function (ev) {
      setValue(f.key, parseFloat(ev.target.value), 'num');
      commitSnapshot('手调');
    });
  });

  function clampField(f, v) {
    return Math.min(f.max, Math.max(f.min, v));
  }
  function syncInputs() {
    FIELDS.forEach(function (f) {
      inputs[f.key].range.value = state[f.key];
      inputs[f.key].num.value = (+state[f.key]).toFixed(2);
    });
  }
  function setValue(key, v, source) {
    var f = inputs[key].field;
    if (!isFinite(v)) {
      inputs[key].num.value = state[key].toFixed(2);
      readout.textContent = f.label + '输入无效，已保留原值 ' + state[key].toFixed(2) + '。';
      return;
    }
    var clamped = clampField(f, v);
    if (clamped !== v) readout.textContent = f.label + '超出范围，已钳制到 ' + clamped.toFixed(2) + '。';
    state[key] = clamped;
    if (source !== 'range') inputs[key].range.value = state[key];
    if (source !== 'num') inputs[key].num.value = state[key].toFixed(2);
    syncPresetActive();
    update(false);
  }

  /* ---------- 预设 ---------- */
  var presetBtns = document.querySelectorAll('[data-preset]');
  function syncPresetActive() {
    presetBtns.forEach(function (b) {
      var pr = core.PRESETS[b.getAttribute('data-preset')];
      var hit = Math.abs(state.kp - pr.kp) < 1e-9 && Math.abs(state.ki - pr.ki) < 1e-9 &&
                Math.abs(state.kd - pr.kd) < 1e-9;
      b.classList.toggle('is-active', hit);
      b.setAttribute('aria-pressed', hit ? 'true' : 'false');
    });
  }
  presetBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var p = core.PRESETS[btn.getAttribute('data-preset')];
      state.kp = p.kp; state.ki = p.ki; state.kd = p.kd;
      syncPresetActive();
      syncInputs(); update(true);
      commitSnapshot(p.label + '预设');
    });
  });

  /* ---------- URL hash 参数 ---------- */
  function resetStateDefaults() {
    FIELDS.forEach(function (f) { state[f.key] = f.def; });
    state.signal = 'step'; state.noise = 0; state.tf = 0.08;
    state.aw = true; state.seed = 42; state.view = 'full';
  }
  function readHash() {
    resetStateDefaults();
    var raw = (location.hash || '').slice(1);
    if (!raw) { syncPresetActive(); return; }
    raw.split('&').forEach(function (pair) {
      var eq = pair.indexOf('=');
      if (eq < 0) return;
      var k = pair.slice(0, eq), v = pair.slice(eq + 1), num = parseFloat(v);
      if (inputs[k] && isFinite(num)) state[k] = clampField(inputs[k].field, num);
      else if (k === 'signal' && ['step','ramp','sine'].indexOf(v) >= 0) state.signal = v;
      else if (k === 'noise' && isFinite(num)) state.noise = Math.min(0.05, Math.max(0, num));
      else if (k === 'tf' && isFinite(num)) state.tf = Math.min(0.3, Math.max(0.01, num));
      else if (k === 'aw') state.aw = v !== '0';
      else if (k === 'seed' && isFinite(parseInt(v, 10))) {
        state.seed = ((parseInt(v, 10) % 100000) + 100000) % 100000;
      }
      else if (k === 'view' && (v === 'focus' || v === 'full')) state.view = v;
    });
    syncPresetActive();
  }
  var hashTimer = null;
  function writeHashNow() {
    var s = FIELDS.map(function (f) { return f.key + '=' + (+state[f.key]).toFixed(2); }).join('&') +
      '&signal=' + state.signal + '&noise=' + state.noise.toFixed(3) +
      '&tf=' + state.tf.toFixed(2) + '&aw=' + (state.aw ? 1 : 0) + '&seed=' + state.seed +
      (state.view === 'focus' ? '&view=focus' : '');
    try { history.replaceState(null, '', '#' + s); } catch (e) { /* Safari 限流时静默降级 */ }
  }
  function writeHash() {
    if (hashTimer) return;
    hashTimer = setTimeout(function () { hashTimer = null; writeHashNow(); }, 350);
  }

  /* ---------- 仿真 + 指标 ---------- */
  function metricsWindow() {
    return (state.signal === 'step' && state.disturbance !== 0) ? core.DIST_TIME : core.HORIZON;
  }
  function simParams(extra) {
    return Object.assign({
      kp: state.kp, ki: state.ki, kd: state.kd, target: state.target,
      disturbance: state.disturbance, signal: state.signal,
      noiseSigma: state.noise, tf: state.tf, seed: state.seed,
      antiWindup: state.aw
    }, extra || {});
  }
  function update(animate) {
    var result = core.simulate(simParams());
    var metrics = core.computeMetrics(result, metricsWindow());
    var tracking = state.signal === 'step' ? null : core.trackingMetrics(result);
    current = { result: result, metrics: metrics, tracking: tracking };
    writeHash();
    renderMetrics(metrics, tracking);
    renderVerdict(metrics, tracking);
    renderCompareDelta();
    renderTunePreviews();
    renderNoisePreview();
    renderCursorReadout();
    if (document.getElementById('stability-box').open) drawStability();
    if (animate && !reducedMotion.matches) {
      startReplay();
    } else {
      if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
      revealUntil = Infinity;
      draw();
    }
  }

  function fmt(v, digits, unit) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    return v.toFixed(digits) + (unit ? '<small> ' + unit + '</small>' : '');
  }
  var metricEls = [1, 2, 3, 4, 5].map(function (n) {
    return { label: document.getElementById('m' + n + '-label'),
             value: document.getElementById('m' + n + '-value'),
             note: document.getElementById('m' + n + '-note') };
  });
  function setCard(n, label, valueHtml, note) {
    metricEls[n - 1].label.textContent = label;
    metricEls[n - 1].value.innerHTML = valueHtml;
    metricEls[n - 1].note.textContent = note;
  }
  function renderMetrics(m, tracking) {
    if (tracking && tracking.kind === 'ramp') {
      setCard(1, '跟踪误差', fmt(tracking.meanError, 3), '末 2s 平均 r−y');
      setCard(2, '理论误差', tracking.theoryError === null ? '无界' : fmt(tracking.theoryError, 3),
        tracking.theoryError === null ? 'Ki=0 为 0 型，斜坡误差发散' : '解析值 0.2/Ki');
      setCard(3, 'RMS 误差', fmt(tracking.rmsError, 3), '末 2s');
      setCard(4, '最大误差', fmt(tracking.maxAbsError, 3), '末 2s');
      setCard(5, '控制量抖动', fmt(tracking.uStd, 3), 'u 去直流标准差');
      document.getElementById('metrics-scope').textContent =
        '斜坡信号下超调/调节时间等阶跃指标不适用（N/A），改看跟踪误差与解析对照。目标值与扰动滑杆在此模式不参与。' +
        (tracking.theoryValid ? '' : ' 注意：控制量已饱和，线性解析值仅供参考。') +
        (core.isStable(state.kp, state.ki, state.kd, state.tf) ? '' :
          ' 注意：当前参数线性不稳定，跟踪数字仅供看发散形态。');
      return;
    }
    if (tracking && tracking.kind === 'sine') {
      setCard(1, '幅值比', fmt(tracking.ampRatio, 3), '输出幅值 / 输入幅值 0.5');
      setCard(2, '相位滞后', fmt(tracking.phaseLagDeg, 1, '°'), '5–10s 最小二乘拟合');
      setCard(3, '理论幅值比', fmt(tracking.theoryAmpRatio, 3), '解析 |T(jω)|');
      setCard(4, '理论相位', fmt(tracking.theoryPhaseLagDeg, 1, '°'), '解析 ∠T(jω)');
      setCard(5, 'RMS 误差', fmt(tracking.rmsError, 3), '5–10s r−y');
      document.getElementById('metrics-scope').textContent =
        '正弦信号下阶跃指标不适用（N/A）。拟合残差 RMS=' + tracking.fitResidual.toFixed(3) +
        (tracking.fitResidual > 0.02 ? '（偏大，含残余暂态/噪声，幅相仅作参考）' : '（小，拟合可信）') +
        '；目标值与扰动滑杆在此模式不参与。' +
        (tracking.theoryValid ? '' : ' 注意：控制量已饱和，线性解析值仅供参考。') +
        (core.isStable(state.kp, state.ki, state.kd, state.tf) ? '' :
          ' 注意：当前参数线性不稳定，拟合无稳态意义。');
      return;
    }
    setCard(1, '超调量', fmt(m.overshootPct, 1, '%'), '冲过目标多少');
    setCard(2, '调节时间', m.settlingTime === null ? '未稳定' : fmt(m.settlingTime, 2, 's'), '最后离开 ±2% 带');
    setCard(3, '稳态误差', fmt(m.steadyStateError, 3),
      m.settlingTime === null ? '窗口末估计 · 未收敛' : '窗口末 0.5s 均值差');
    setCard(4, '峰值时间', fmt(m.peakTime, 2, 's'), '冲到最高点');
    setCard(5, '上升时间', fmt(m.riseTime, 2, 's'), '10% → 90%');
    document.getElementById('metrics-scope').textContent = state.disturbance !== 0
      ? '指标只统计扰动注入前（0–6.5s）的阶跃过程；6.5s 后的曲线看抗扰恢复。'
      : '指标统计 0–10s 全程。把扰动 d 拉开一点，可以看 6.5s 被推一把后多久能回来。';
  }

  function verdictMark(cls) { return cls === 'good' ? '●' : cls === 'warn' ? '▲' : '■'; }
  function renderVerdict(m, tracking) {
    var el = document.getElementById('verdict');
    var cls, tag, body;
    if (tracking && tracking.kind === 'ramp') {
      if (tracking.theoryError === null) {
        cls = 'bad'; tag = '跟不上';
        body = 'Ki=0 时系统是 0 型，斜坡误差只会越拉越大（末 2s 平均已差 ' +
          tracking.meanError.toFixed(2) + '）。加上积分才能把误差钉在 0.2/Ki。';
      } else {
        var dev = Math.abs(tracking.meanError - tracking.theoryError);
        cls = dev < 0.01 ? 'good' : 'warn'; tag = '斜坡跟踪';
        body = '末 2s 平均误差 ' + tracking.meanError.toFixed(3) + '，解析值 0.2/Ki=' +
          tracking.theoryError.toFixed(3) + (dev < 0.01 ? '，对上了。' : '，还在逼近中。') +
          'Ki 越大跟得越紧，但超调也会涨——回阶跃模式验证。';
      }
      el.className = 'verdict ' + cls;
      el.innerHTML = '<span class="tag">' + verdictMark(cls) + ' ' + tag + '</span><span class="body">' + body + '</span>';
      return;
    }
    if (tracking && tracking.kind === 'sine') {
      cls = (tracking.ampRatio >= 0.9 && tracking.ampRatio <= 1.1 &&
        Math.abs(tracking.phaseLagDeg - tracking.theoryPhaseLagDeg) < 3 &&
        tracking.fitResidual <= 0.02 &&
        core.isStable(state.kp, state.ki, state.kd, state.tf)) ? 'good' : 'warn'; tag = '正弦跟踪';
      body = '幅值比 ' + tracking.ampRatio.toFixed(3) + '（理论 ' + tracking.theoryAmpRatio.toFixed(3) +
        '），相位滞后 ' + tracking.phaseLagDeg.toFixed(1) + '°（理论 ' +
        tracking.theoryPhaseLagDeg.toFixed(1) + '°）。增益太小会既跟不上幅值、又慢半拍。';
      el.className = 'verdict ' + cls;
      el.innerHTML = '<span class="tag">' + verdictMark(cls) + ' ' + tag + '</span><span class="body">' + body + '</span>';
      return;
    }
    if (state.kp === 0 && state.ki === 0 && state.kd === 0) {
      cls = 'bad'; tag = '没出力';
      body = '三个增益都是 0，控制器等于没接上，输出纹丝不动。';
    } else if (m.overshootPct > 35) {
      cls = 'bad'; tag = '冲过头';
      body = '超调 ' + m.overshootPct.toFixed(0) + '%，像一脚油门踩到底再猛打方向。试试加大 Kd 刹车，或减小 Kp/Ki。';
    } else if (m.settlingTime === null && Math.abs(m.steadyStateError) > 0.08) {
      cls = 'warn'; tag = '磨蹭';
      body = '一直差 ' + Math.abs(m.steadyStateError).toFixed(2) + ' 到不了位。Ki 太小（或为 0）时，稳态误差消不掉。';
    } else if (m.settlingTime === null) {
      cls = 'warn'; tag = '晃个不停';
      body = '在 ±2% 带外来回晃。Kd 太小刹不住，或 Ki 攒得太猛。';
    } else if (m.overshootPct <= 12 && m.settlingTime <= 3) {
      cls = 'good'; tag = '利落';
      body = '超调 ' + m.overshootPct.toFixed(1) + '%，' + m.settlingTime.toFixed(2) +
             's 稳定下来。快而不冲，这就是调参想要的手感。';
    } else {
      cls = 'warn'; tag = '能用';
      body = '能稳定，但还可以更好：超调 ' + m.overshootPct.toFixed(1) + '%，调节时间 ' +
             m.settlingTime.toFixed(2) + 's。微调 Kd 看看。';
    }
    if (state.disturbance !== 0 && current) {
      var r = current.result, band = 0.02 * Math.abs(state.target);
      var maxDev = 0, lastOut = null;
      for (var i = 0; i < r.t.length; i++) {
        if (r.t[i] < core.DIST_TIME) continue;
        maxDev = Math.max(maxDev, Math.abs(r.y[i] - state.target));
        if (Math.abs(r.y[i] - state.target) > band) lastOut = r.t[i];
      }
      body += ' 扰动后最大偏离 ' + maxDev.toFixed(2) + '，' +
        (lastOut === null ? '未出 ±2% 带。'
          : lastOut >= core.HORIZON - 0.01 ? '到 10s 仍未回到 ±2% 带。'
          : '约 ' + (Math.min(core.HORIZON, lastOut + core.RECORD_DT) - core.DIST_TIME).toFixed(2) + 's 最终回到 ±2% 带。');
    }
    if (!state.aw) body += ' 抗积分饱和已关：饱和期间积分照攒，退饱和更慢、超调更大（和开着时对比最明显）。';
    if (state.noise > 0) body += ' 测量噪声 σ=' + state.noise.toFixed(3) + ' 已开，指标含噪声影响；看 u(t) 抖动与 Tf 的关系。';
    el.className = 'verdict ' + cls;
    el.innerHTML = '<span class="tag">' + verdictMark(cls) + ' ' + tag + '</span><span class="body">' + body + '</span>';
  }

  /* ---------- 对比钉住 ---------- */
  var btnPin = document.getElementById('btn-pin');
  var btnUnpin = document.getElementById('btn-unpin');
  btnPin.addEventListener('click', function () {
    pinned = { result: current.result, metrics: current.metrics, params: Object.assign({}, state) };
    btnUnpin.hidden = false; btnPin.setAttribute('aria-pressed', 'true');
    document.getElementById('compare-info').textContent =
      '已钉住 Kp=' + pinned.params.kp.toFixed(2) + ' Ki=' + pinned.params.ki.toFixed(2) +
      ' Kd=' + pinned.params.kd.toFixed(2) + '（蓝灰虚线）。继续拖参数对比。';
    renderCompareDelta(); draw();
  });
  btnUnpin.addEventListener('click', function () {
    pinned = null; btnUnpin.hidden = true; btnPin.setAttribute('aria-pressed', 'false');
    document.getElementById('compare-info').textContent =
      '钉住后继续拖参数，蓝灰虚线是钉住的那条，指标差值会显示在下方。';
    document.getElementById('compare-delta').textContent = '';
    draw();
  });
  function deltaText(label, now, before, digits, unit, useAbs) {
    if (now === null || before === null || !isFinite(now) || !isFinite(before)) return label + ' —';
    var d = useAbs ? Math.abs(now) - Math.abs(before) : now - before;
    if (Math.abs(d) < Math.pow(10, -digits) / 2) return label + ' 持平';
    var better = d < 0; // 三项指标都是越小越好
    return label + ' <span class="' + (better ? 'better' : 'worse') + '">' +
      (d > 0 ? '↑+' : '↓') + Math.abs(d).toFixed(digits) + unit + (better ? ' 变好' : ' 变差') + '</span>';
  }
  function renderCompareDelta() {
    var el = document.getElementById('compare-delta');
    if (!pinned || !current) { el.textContent = ''; return; }
    if (pinned.params.signal !== state.signal || state.signal !== 'step') {
      el.textContent = '对比差值仅在阶跃模式显示（钉住曲线保留，切回阶跃可见）。'; return;
    }
    var m = current.metrics, p = pinned.metrics;
    el.innerHTML = '相对钉住曲线：' +
      deltaText('超调', m.overshootPct, p.overshootPct, 1, '%') + ' · ' +
      deltaText('调节', m.settlingTime, p.settlingTime, 2, 's') + ' · ' +
      deltaText('稳态误差', m.steadyStateError, p.steadyStateError, 3, '', true);
  }

  /* ---------- 画布绘制 ---------- */
  var canvas = document.getElementById('chart');
  var ctx = canvas.getContext('2d');
  var plot = null; // {x0,y0,w,h,yMin,yMax}

  function resize() {
    var rect = canvas.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }

  function draw() {
    if (!current) return;
    var rect = canvas.getBoundingClientRect();
    var W = rect.width, H = rect.height;
    var padL = 44, padR = 14, padT = 16, padB = 30;
    var w = W - padL - padR, h = H - padT - padB;
    var target = state.target;
    var dataMax = -Infinity, dataMin = Infinity;
    [current.result, pinned && pinned.params.signal === state.signal ? pinned.result : null]
      .forEach(function (res) {
        if (!res) return;
        for (var di = 0; di < res.y.length; di++) {
          if (isFinite(res.y[di])) {
            dataMax = Math.max(dataMax, res.y[di]); dataMin = Math.min(dataMin, res.y[di]);
          }
        }
      });
    var yMax, yMin;
    if (state.signal === 'ramp') { yMax = Math.max(2.3, dataMax * 1.05); yMin = Math.min(-0.25, dataMin * 1.1); }
    else if (state.signal === 'sine') { yMax = Math.max(1.9, dataMax * 1.05); yMin = Math.min(-0.1, dataMin * 1.1); }
    else {
      yMax = Math.max(target * 1.35, dataMax * 1.12, 0.6);
      yMin = Math.min(-0.15 * yMax, -0.1, dataMin * 1.1);
    }
    if (!isFinite(yMax) || !isFinite(yMin) || yMax <= yMin) { yMax = 1.5; yMin = -0.2; }
    plot = { x0: padL, y0: padT, w: w, h: h, yMin: yMin, yMax: yMax };
    var tMax = core.viewMax(state.view);
    var X = function (t) { return padL + t / tMax * w; };
    var Y = function (v) { return padT + (yMax - v) / (yMax - yMin) * h; };

    ctx.clearRect(0, 0, W, H);
    ctx.save(); ctx.beginPath(); ctx.rect(padL, padT, w, h); ctx.clip();
    ctx.font = '11px ui-monospace, monospace';

    // ±2% 带（仅阶跃）
    if (state.signal === 'step') {
      ctx.fillStyle = 'rgba(242,184,75,0.10)';
      ctx.fillRect(padL, Y(target * 1.02), w, Y(target * 0.98) - Y(target * 1.02));
    }

    // 网格
    ctx.strokeStyle = '#1e2a25'; ctx.fillStyle = '#93a89e'; ctx.lineWidth = 1;
    var tStep = tMax <= 4 ? 0.5 : 1;
    for (var t = 0; t <= tMax + 1e-9; t += tStep) {
      ctx.beginPath(); ctx.moveTo(X(t), padT); ctx.lineTo(X(t), padT + h); ctx.stroke();
      if (tMax <= 4 ? t % 1 === 0 : t % 2 === 0) ctx.fillText(t + 's', X(t) - 6, padT + h + 18);
    }
    var yStep = yMax - yMin > 4 ? 1 : yMax > 2 ? 0.5 : 0.25;
    for (var v = Math.ceil(yMin / yStep) * yStep; v <= yMax + 1e-9; v += yStep) {
      ctx.beginPath(); ctx.moveTo(padL, Y(v)); ctx.lineTo(padL + w, Y(v)); ctx.stroke();
      ctx.fillText(v.toFixed(2).replace(/0$/, ''), 6, Y(v) + 4);
    }

    // 参考信号 r(t)
    ctx.strokeStyle = '#f2b84b'; ctx.setLineDash([6, 4]); ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (var ri = 0; ri < current.result.t.length; ri++) {
      if (current.result.t[ri] > tMax) break;
      var rx = X(current.result.t[ri]), ry = Y(current.result.r[ri]);
      if (ri === 0) ctx.moveTo(rx, ry); else ctx.lineTo(rx, ry);
    }
    ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = '#f2b84b';
    ctx.fillText(state.signal === 'step' ? '目标 ' + target.toFixed(2) : '参考 r(t)',
      padL + w - 64, padT + 12);

    // 扰动标记
    if (state.signal === 'step' && state.disturbance !== 0 && core.DIST_TIME <= tMax) {
      ctx.strokeStyle = 'rgba(240,138,112,0.55)'; ctx.setLineDash([3, 4]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(X(core.DIST_TIME), padT); ctx.lineTo(X(core.DIST_TIME), padT + h); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#f08a70';
      ctx.fillText('扰动 d=' + state.disturbance.toFixed(2), X(core.DIST_TIME) + 5, padT + 12);
    }

    // ±2% 带上下界（仅阶跃）
    if (state.signal === 'step') {
    ctx.strokeStyle = 'rgba(242,184,75,0.35)'; ctx.setLineDash([2, 4]); ctx.lineWidth = 1;
    [target * 1.02, target * 0.98].forEach(function (bv) {
      ctx.beginPath(); ctx.moveTo(padL, Y(bv)); ctx.lineTo(padL + w, Y(bv)); ctx.stroke();
    });
    ctx.setLineDash([]);
    }

    // 控制量 u(t) 诊断叠加（右轴 ±4）
    if (document.getElementById('chk-u').checked) {
      var Yu = function (uv) { return padT + (4 - uv) / 8 * h; };
      ctx.strokeStyle = 'rgba(199,146,234,0.75)'; ctx.lineWidth = 1.4; ctx.beginPath();
      var rr = current.result;
      for (var ui = 0; ui < rr.t.length; ui++) {
        if (rr.t[ui] > Math.min(revealUntil, tMax)) break;
        var ux = X(rr.t[ui]), uy = Yu(rr.u[ui]);
        if (ui === 0) ctx.moveTo(ux, uy); else ctx.lineTo(ux, uy);
      }
      ctx.stroke();
      ctx.fillStyle = '#c792ea';
      ctx.fillText('u(t) ±4', padL + w - 52, padT + 28);
      ctx.strokeStyle = 'rgba(199,146,234,0.3)'; ctx.setLineDash([2, 4]);
      [4, -4].forEach(function (uv) {
        ctx.beginPath(); ctx.moveTo(padL, Yu(uv)); ctx.lineTo(padL + w, Yu(uv)); ctx.stroke();
      });
      ctx.setLineDash([]);
    }

    // 对比曲线
    if (pinned && pinned.params.signal === state.signal) drawCurve(pinned.result, '#8fb7ff', 1.7, [6, 4], tMax, X, Y);
    // 当前曲线：宽半透明下层作轻辉光（仅此一处），上层实线保读数锐利
    drawCurve(current.result, 'rgba(72,224,164,0.16)', 6, [], Math.min(revealUntil, tMax), X, Y);
    drawCurve(current.result, '#48e0a4', 2.6, [], Math.min(revealUntil, tMax), X, Y);

    // 峰值标注
    var m = current.metrics;
    if (state.signal === 'step' && m.peakTime !== null && m.peakTime <= Math.min(revealUntil, tMax)) {
      ctx.fillStyle = '#48e0a4';
      ctx.beginPath(); ctx.arc(X(m.peakTime), Y(m.peakValue), 4, 0, Math.PI * 2); ctx.fill();
      ctx.fillText('峰值 ' + m.peakValue.toFixed(2), Math.min(X(m.peakTime) + 8, padL + w - 62), Y(m.peakValue) - 8);
    }

    // 调节时间标记
    if (state.signal === 'step' && m.settlingTime !== null && m.settlingTime > 0 && m.settlingTime <= Math.min(revealUntil, tMax)) {
      ctx.strokeStyle = 'rgba(72,224,164,0.5)'; ctx.setLineDash([3, 4]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(X(m.settlingTime), padT); ctx.lineTo(X(m.settlingTime), padT + h); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#48e0a4';
      ctx.fillText('ts=' + m.settlingTime.toFixed(2) + 's', Math.min(X(m.settlingTime) + 5, padL + w - 58), padT + h - 8);
    }

    // 时间游标（索引采样数组，与 CSV 同源）
    if (cursorIndex !== null && current.result.t[cursorIndex] !== undefined &&
        current.result.t[cursorIndex] <= tMax) {
      var cur = core.cursorReadout(current.result, cursorIndex);
      ctx.strokeStyle = 'rgba(237,244,240,0.55)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(X(cur.t), padT); ctx.lineTo(X(cur.t), padT + h); ctx.stroke();
      ctx.fillStyle = '#0b100f'; ctx.strokeStyle = '#edf4f0'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(X(cur.t), Y(cur.y), 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#edf4f0';
      ctx.fillText('t=' + cur.t.toFixed(2) + 's',
        Math.max(padL + 2, Math.min(X(cur.t) + 8, padL + w - 52)), padT + h - 8);
    }
    ctx.restore();
  }

  function drawCurve(result, color, width, dash, until, X, Y) {
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash);
    ctx.lineJoin = 'round'; ctx.beginPath();
    for (var i = 0; i < result.t.length; i++) {
      if (result.t[i] > until) break;
      var x = X(result.t[i]), y = Y(result.y[i]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke(); ctx.setLineDash([]);
  }

  /* ---------- 重播动画 ---------- */
  function startReplay() {
    if (rafId) cancelAnimationFrame(rafId);
    if (reducedMotion.matches) { revealUntil = Infinity; draw(); return; }
    var start = performance.now();
    var duration = 1600;
    function frame(now) {
      var k = Math.min(1, (now - start) / duration);
      revealUntil = k * core.viewMax(state.view);
      draw();
      if (k < 1) rafId = requestAnimationFrame(frame);
      else { revealUntil = Infinity; draw(); }
    }
    rafId = requestAnimationFrame(frame);
  }
  document.getElementById('btn-replay').addEventListener('click', startReplay);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden && rafId) {
      cancelAnimationFrame(rafId); rafId = null; revealUntil = Infinity; draw();
    }
  });

  /* ---------- 时间游标 ---------- */
  var readout = document.getElementById('readout');
  function renderCursorReadout() {
    if (!current) return;
    if (cursorIndex === null) {
      readout.textContent = '拖动曲线或按 ←/→ 移动时间游标，读数与 CSV 同源';
      return;
    }
    var c = core.cursorReadout(current.result, cursorIndex);
    readout.textContent = 'Kp' + state.kp.toFixed(2) + '/Ki' + state.ki.toFixed(2) +
      '/Kd' + state.kd.toFixed(2) + ' · 游标 t=' + c.t.toFixed(2) + 's   输出 y=' + c.y.toFixed(3) +
      '   参考 r=' + c.r.toFixed(3) + '   误差 e=' + c.e.toFixed(3) +
      '   控制量 u=' + c.u.toFixed(2) + (Math.abs(c.u) >= core.U_MAX - 1e-9 ? '（达到限幅）' : '');
  }
  function setCursor(index) {
    if (!current) return;
    cursorIndex = core.cursorReadout(current.result, index).index;
    renderCursorReadout(); draw();
  }
  function cursorFromEvent(ev) {
    if (!plot || !current) return;
    var rect = canvas.getBoundingClientRect();
    var t = (ev.clientX - rect.left - plot.x0) / plot.w * core.viewMax(state.view);
    setCursor(Math.round(Math.min(core.HORIZON, Math.max(0, t)) / core.RECORD_DT));
  }
  canvas.addEventListener('pointermove', function (ev) {
    if (ev.pointerType === 'mouse' || ev.buttons) cursorFromEvent(ev);
  });
  canvas.addEventListener('pointerdown', function (ev) {
    canvas.setPointerCapture(ev.pointerId); cursorFromEvent(ev);
  });
  canvas.addEventListener('keydown', function (ev) {
    if (!current) return;
    var step = ev.shiftKey ? 10 : 1;
    var base = cursorIndex === null ? 0 : cursorIndex;
    if (ev.key === 'ArrowLeft') { setCursor(base - step); ev.preventDefault(); }
    else if (ev.key === 'ArrowRight') { setCursor(base + step); ev.preventDefault(); }
    else if (ev.key === 'Home') { setCursor(0); ev.preventDefault(); }
    else if (ev.key === 'End') { setCursor(current.result.t.length - 1); ev.preventDefault(); }
  });
  document.querySelectorAll('[data-snap]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (!current) return;
      var kind = btn.getAttribute('data-snap');
      var idx = core.snapIndex(current.result, kind, current.metrics);
      if (idx === null) {
        readout.textContent = kind === 'ts' ? '当前参数未稳定，没有 ts 可吸附——先把曲线调稳。'
          : '此处无可吸附点。';
        return;
      }
      var switched = false;
      if (current.result.t[idx] > core.viewMax(state.view)) {
        state.view = 'full'; syncViewUI(); writeHash(); switched = true;
      }
      setCursor(idx);
      if (switched) readout.textContent += '（吸附点在聚焦视窗外，已切回全程 10s）';
    });
  });

  /* ---------- 横轴视窗 ---------- */
  var viewBtns = document.querySelectorAll('[data-view]');
  function syncViewUI() {
    viewBtns.forEach(function (b) {
      var hit = b.getAttribute('data-view') === state.view;
      b.classList.toggle('is-active', hit);
      b.setAttribute('aria-pressed', hit ? 'true' : 'false');
    });
  }
  viewBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      state.view = btn.getAttribute('data-view');
      syncViewUI(); writeHash(); draw();
      if (state.view === 'focus' && state.disturbance !== 0) {
        readout.textContent = '聚焦 0–4s 看暂态；6.5s 扰动在视窗外，切全程可看抗扰。';
      }
    });
  });

  /* ---------- 参数快照（历史/撤销/对照） ---------- */
  function currentParams() {
    return { kp: state.kp, ki: state.ki, kd: state.kd, target: state.target,
      disturbance: state.disturbance, signal: state.signal, noise: state.noise,
      tf: state.tf, aw: state.aw, seed: state.seed };
  }
  function snapshotSummary() {
    if (!current) return '';
    if (state.signal === 'step') {
      var m = current.metrics;
      return '超调 ' + m.overshootPct.toFixed(1) + '% · ts ' +
        (m.settlingTime === null ? '未稳定' : m.settlingTime.toFixed(2) + 's');
    }
    return state.signal === 'ramp' ? '斜坡跟踪' : '正弦跟踪';
  }
  function commitSnapshot(label) {
    if (!current) return;
    var params = currentParams();
    core.pushSnapshot(snapshots, {
      key: core.snapshotKey(params), params: params,
      label: label || '手调', summary: snapshotSummary()
    }, 20);
    renderSnapshots();
  }
  function renderSnapshots() {
    var list = document.getElementById('snapshot-list');
    var curKey = core.snapshotKey(currentParams());
    list.innerHTML = '';
    snapshots.slice(0, 6).forEach(function (snap) {
      var li = document.createElement('li');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = snap.key === curKey ? 'is-current' : '';
      btn.innerHTML = '<span class="snap-params">' +
        (snap.key === curKey ? '<span class="snap-tag">当前 </span>' : '') +
        snap.label + ' Kp' + snap.params.kp.toFixed(2) + ' Ki' + snap.params.ki.toFixed(2) +
        ' Kd' + snap.params.kd.toFixed(2) + '</span>' +
        '<span class="snap-metrics">' + snap.summary + '</span>';
      btn.setAttribute('aria-label', '恢复快照 ' + snap.label);
      btn.addEventListener('click', function () { restoreSnapshot(snap); });
      li.appendChild(btn); list.appendChild(li);
    });
    document.getElementById('btn-undo').disabled =
      !core.undoSnapshot(snapshots, curKey);
  }
  function restoreSnapshot(snap) {
    var p = snap.params;
    state.kp = p.kp; state.ki = p.ki; state.kd = p.kd; state.target = p.target;
    state.disturbance = p.disturbance; state.signal = p.signal;
    state.noise = p.noise; state.tf = p.tf; state.aw = p.aw; state.seed = p.seed;
    document.getElementById('range-noise').value = state.noise;
    document.getElementById('range-tf').value = state.tf;
    document.getElementById('chk-aw').checked = state.aw;
    syncSignalUI(); syncPresetActive(); syncInputs(); update(false);
    renderSnapshots();
    readout.textContent = '已恢复快照：' + snap.label + ' Kp=' + p.kp.toFixed(2) +
      ' Ki=' + p.ki.toFixed(2) + ' Kd=' + p.kd.toFixed(2) + '。';
  }
  function undoOnce() {
    var target = core.undoSnapshot(snapshots, core.snapshotKey(currentParams()));
    if (target) restoreSnapshot(target);
  }
  document.getElementById('btn-undo').addEventListener('click', undoOnce);
  document.addEventListener('keydown', function (ev) {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z' &&
        !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) {
      undoOnce(); ev.preventDefault();
    }
  });

  /* ---------- 复制链接 / 导出 ---------- */
  document.getElementById('btn-copy-link').addEventListener('click', function () {
    if (hashTimer) { clearTimeout(hashTimer); hashTimer = null; }
    writeHashNow();
    var url = location.href;
    var done = function () { readout.textContent = '参数链接已复制。'; };
    var fallback = function () {
      var ta = document.createElement('textarea');
      ta.value = url; ta.setAttribute('aria-label', '参数链接，手动复制');
      document.body.appendChild(ta); ta.select();
      readout.textContent = '未能自动复制，链接已选中，请手动复制。';
      ta.addEventListener('blur', function () { ta.remove(); });
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done, fallback);
    } else { fallback(); }
  });

  function download(name, blob) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
  }
  document.getElementById('btn-png').addEventListener('click', function () {
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    revealUntil = Infinity; draw();
    // 导出时补深色底，避免透明底在文章里看不清
    var off = document.createElement('canvas');
    off.width = canvas.width; off.height = canvas.height;
    var octx = off.getContext('2d');
    octx.fillStyle = '#121917'; octx.fillRect(0, 0, off.width, off.height);
    octx.drawImage(canvas, 0, 0);
    off.toBlob(function (blob) {
      if (!blob) { readout.textContent = 'PNG 导出失败，请重试。'; return; }
      download('pid-curve.png', blob);
    });
  });
  document.getElementById('btn-csv').addEventListener('click', function () {
    var r = current.result;
    var lines = [
      '# 调参不靠猜 PID 仿真数据',
      '# plant G(s)=4/(s^2+1.2s+4); RK4 dt=0.002; u clamp +-4',
      '# kp=' + state.kp + ' ki=' + state.ki + ' kd=' + state.kd + ' target=' + state.target +
        ' signal=' + state.signal + ' disturbance=' + state.disturbance + ' at t=6.5s(step only)' +
        ' tf=' + state.tf + ' noiseSigma=' + state.noise + ' seed=' + state.seed +
        ' antiWindup=' + state.aw + '; metrics window 0-' + metricsWindow() + 's',
      't,r,y,u,integral,band_hi,band_lo,disturbance,noise'
    ];
    for (var i = 0; i < r.t.length; i++) {
      lines.push([r.t[i].toFixed(2), r.r[i].toFixed(6), r.y[i].toFixed(6), r.u[i].toFixed(6),
        r.integral[i].toFixed(6),
        state.signal === 'step' ? (state.target * 1.02).toFixed(4) : 'NA',
        state.signal === 'step' ? (state.target * 0.98).toFixed(4) : 'NA',
        (state.signal === 'step' && r.t[i] >= core.DIST_TIME) ? state.disturbance : 0,
        r.noise[i].toFixed(6)].join(','));
    }
    download('pid-data.csv', new Blob([lines.join('\n')], { type: 'text/csv' }));
  });

  document.getElementById('chk-u').addEventListener('change', draw);
  window.addEventListener('hashchange', function () {
    readHash(); syncInputs(); syncSignalUI(); syncViewUI();
    document.getElementById('range-noise').value = state.noise;
    document.getElementById('range-tf').value = state.tf;
    document.getElementById('chk-aw').checked = state.aw;
    update(false);
  });

  function renderSelfCheck() {
    var rows = [0.3, 1, 2].map(function (z) {
      var r = core.simulateSecondOrder(z, 2.0, 10, 0.002);
      var m = core.computeMetrics(r, 10);
      var analytic = z < 1 ? Math.exp(-Math.PI * z / Math.sqrt(1 - z * z)) * 100 : 0;
      var tp = z < 1 ? (Math.PI / (2 * Math.sqrt(1 - z * z))).toFixed(4) + 's' : '—';
      return '<tr><td>' + z.toFixed(1) + '</td><td>' + analytic.toFixed(4) + '%</td><td>' +
        m.overshootPct.toFixed(4) + '%</td><td>' + tp + '</td></tr>';
    }).join('');
    document.getElementById('selfcheck-body').innerHTML = rows;
  }


  /* ---------- 信号切换 ---------- */
  var signalBtns = document.querySelectorAll('[data-signal]');
  function syncSignalUI() {
    signalBtns.forEach(function (b) {
      var hit = b.getAttribute('data-signal') === state.signal;
      b.classList.toggle('is-active', hit);
      b.setAttribute('aria-pressed', hit ? 'true' : 'false');
    });
    document.getElementById('signal-note').textContent =
      state.signal === 'step' ? '阶跃：看超调与调节时间'
      : state.signal === 'ramp' ? '斜坡 r=0.2t：看跟踪误差 vs 解析值 0.2/Ki'
      : '正弦 r=1+0.5sin(t)：看幅值比与相位滞后 vs 解析值';
    document.getElementById('legend-target').textContent =
      state.signal === 'step' ? '目标 r' : '参考 r(t)';
    ['target', 'disturbance'].forEach(function (key) {
      var dis = state.signal !== 'step';
      document.getElementById('control-' + key).classList.toggle('is-disabled', dis);
      inputs[key].range.disabled = dis; inputs[key].num.disabled = dis;
    });
  }
  signalBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      state.signal = btn.getAttribute('data-signal');
      syncSignalUI(); update(true); commitSnapshot('信号切换');
    });
  });

  /* ---------- 公式整定 ---------- */
  function previewText(g) {
    var r = core.simulate({ kp: g.kp, ki: g.ki, kd: g.kd, target: 1, disturbance: 0,
      signal: 'step', tf: state.tf, antiWindup: state.aw,
      noiseSigma: state.noise, seed: state.seed });
    var m = core.computeMetrics(r, 10);
    var cmp = '';
    if (current && state.signal === 'step' && current.metrics.settlingTime !== null &&
        m.settlingTime !== null) {
      var dOv = m.overshootPct - current.metrics.overshootPct;
      var dTs = m.settlingTime - current.metrics.settlingTime;
      cmp = '（vs 当前手调：超调 ' + (dOv > 0 ? '↑劣化+' : '↓改善') + Math.abs(dOv).toFixed(1) +
        '%，调节 ' + (dTs > 0 ? '↑劣化+' : '↓改善') + Math.abs(dTs).toFixed(2) + 's）';
    }
    return 'Kp=' + g.kp.toFixed(2) + ' Ki=' + g.ki.toFixed(2) + ' Kd=' + g.kd.toFixed(2) +
      ' → 本页仿真预览阶跃：超调 ' + m.overshootPct.toFixed(1) + '%，调节 ' +
      (m.settlingTime === null ? '未稳定' : m.settlingTime.toFixed(2) + 's') + cmp;
  }
  function renderTunePreviews() {
    document.getElementById('lambda-val').textContent = state.lambda.toFixed(2);
    document.getElementById('omega-val').textContent = state.omega.toFixed(1);
    document.getElementById('imc-preview').textContent =
      'IMC λ=' + state.lambda.toFixed(2) + '：' + previewText(core.imcTuning(state.lambda));
    document.getElementById('pp-preview').textContent =
      '极点配置 ωd=' + state.omega.toFixed(1) + '（ζd=0.7）：' +
      previewText(core.polePlacementTuning(state.omega));
  }
  function applyTuning(g, label) {
    if (current && state.signal === 'step') {
      pinned = { result: current.result, metrics: current.metrics, params: Object.assign({}, state) };
      btnUnpin.hidden = false; btnPin.setAttribute('aria-pressed', 'true');
      document.getElementById('compare-info').textContent =
        '已自动钉住应用' + label + '前的手调曲线（蓝灰虚线）。';
    }
    state.signal = 'step'; syncSignalUI();
    var clamped = g.kp < 0 || g.kp > 10 || g.ki < 0 || g.ki > 8 || g.kd < 0 || g.kd > 2;
    state.kp = Math.min(10, Math.max(0, g.kp));
    state.ki = Math.min(8, Math.max(0, g.ki));
    state.kd = Math.min(2, Math.max(0, g.kd));
    syncPresetActive(); syncInputs(); update(true);
    commitSnapshot(label + '公式');
    readout.textContent = '已应用' + label + '建议：Kp=' + state.kp.toFixed(2) +
      ' Ki=' + state.ki.toFixed(2) + ' Kd=' + state.kd.toFixed(2) +
      (clamped ? '（建议超出本页范围，已截断）' : '') + '，和钉住的手调曲线比一比。';
  }
  document.getElementById('range-lambda').addEventListener('input', function (ev) {
    state.lambda = parseFloat(ev.target.value); renderTunePreviews();
  });
  document.getElementById('range-omega').addEventListener('input', function (ev) {
    state.omega = parseFloat(ev.target.value); renderTunePreviews();
  });
  document.getElementById('btn-imc').addEventListener('click', function () {
    applyTuning(core.imcTuning(state.lambda), 'IMC');
  });
  document.getElementById('btn-pp').addEventListener('click', function () {
    applyTuning(core.polePlacementTuning(state.omega), '极点配置');
  });

  /* ---------- 噪声 / Tf / 抗饱和 / 种子 ---------- */
  function renderNoisePreview() {
    if (!current) return;
    var st = core.controlStats(current.result, 5);
    document.getElementById('noise-val').textContent =
      state.noise === 0 ? '0' : state.noise.toFixed(3);
    document.getElementById('tf-val').textContent = state.tf.toFixed(2) + 's';
    document.getElementById('seed-val').textContent = state.seed;
    document.getElementById('noise-preview').textContent = state.noise === 0
      ? '噪声关，Tf=' + state.tf.toFixed(2) + 's。打开噪声、把 Tf 拉小，看控制量 u(t) 怎么抖（建议同时勾选显示 u(t)）。'
      : 'σ=' + state.noise.toFixed(3) + '，Tf=' + state.tf.toFixed(2) +
        's：尾段控制量抖动 uStd=' + st.uStd.toFixed(3) + '，峰值 |u|=' + st.uPeak.toFixed(2) +
        '（含限幅统计）。' + (st.uStd > 1 ? '抖动剧烈，执行器磨损风险高；'
          : st.uStd > 0.3 ? '抖动明显；' : '抖动可控；') +
        'Tf 越小微分越“耳尖”，Tf 太大刹车又变迟钝。';
  }
  document.getElementById('range-noise').addEventListener('input', function (ev) {
    state.noise = parseFloat(ev.target.value); update(false);
  });
  document.getElementById('range-noise').addEventListener('change', function () { commitSnapshot('噪声实验'); });
  document.getElementById('range-tf').addEventListener('change', function () { commitSnapshot('Tf 调整'); });
  document.getElementById('range-tf').addEventListener('input', function (ev) {
    state.tf = parseFloat(ev.target.value); update(false);
  });
  document.getElementById('chk-aw').addEventListener('change', function (ev) {
    state.aw = ev.target.checked; update(false); commitSnapshot('抗饱和开关');
  });
  document.getElementById('btn-seed').addEventListener('click', function () {
    state.seed = ((Math.imul(state.seed, 1103515245) + 12345) >>> 0) % 100000;
    update(false);
  });

  /* ---------- Kp-Ki 稳定域图 ---------- */
  var stabCanvas = document.getElementById('stab-chart');
  var stabCtx = stabCanvas.getContext('2d');
  var stabPlot = null;
  function drawStability() {
    var rect = stabCanvas.getBoundingClientRect();
    if (rect.width < 50) return;
    var dpr = window.devicePixelRatio || 1;
    stabCanvas.width = Math.round(rect.width * dpr);
    stabCanvas.height = Math.round(rect.height * dpr);
    stabCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var W = rect.width, H = rect.height;
    var padL = 36, padR = 10, padT = 10, padB = 26;
    var w = W - padL - padR, h = H - padT - padB;
    stabPlot = { x0: padL, y0: padT, w: w, h: h };
    var cell = 4;
    for (var px = 0; px < w; px += cell) {
      for (var py = 0; py < h; py += cell) {
        var kp = (px + cell / 2) / w * 10;
        var ki = (1 - (py + cell / 2) / h) * 8;
        stabCtx.fillStyle = core.isStable(kp, ki, state.kd, state.tf)
          ? 'rgba(72,224,164,0.20)' : 'rgba(240,138,112,0.22)';
        stabCtx.fillRect(padL + px, padT + py, cell, cell);
      }
    }
    // Routh 边界线（逐 Kp 列二分求 Ki 边界，琥珀色）
    stabCtx.strokeStyle = '#f2b84b'; stabCtx.lineWidth = 1.8; stabCtx.beginPath();
    var started = false;
    for (var bx = 0; bx <= w; bx += 3) {
      var bkp = bx / w * 10, blo = 0, bhi = 8;
      if (core.isStable(bkp, 8, state.kd, state.tf)) { started = false; continue; }
      for (var bi = 0; bi < 40; bi++) {
        var bmid = (blo + bhi) / 2;
        if (core.isStable(bkp, bmid, state.kd, state.tf)) blo = bmid; else bhi = bmid;
      }
      var by = padT + (1 - blo / 8) * h;
      if (!started) { stabCtx.moveTo(padL + bx, by); started = true; }
      else stabCtx.lineTo(padL + bx, by);
    }
    stabCtx.stroke();
    stabCtx.strokeStyle = '#293630'; stabCtx.lineWidth = 1; stabCtx.strokeRect(padL, padT, w, h);
    stabCtx.fillStyle = '#93a89e'; stabCtx.font = '11px ui-monospace, monospace';
    for (var gx = 0; gx <= 10; gx += 2) {
      stabCtx.fillText(String(gx), padL + gx / 10 * w - 3, padT + h + 16);
    }
    for (var gy = 0; gy <= 8; gy += 2) {
      stabCtx.fillText(String(gy), 12, padT + (1 - gy / 8) * h + 4);
    }
    stabCtx.fillText('Kp →', padL + w - 36, padT + h + 16);
    stabCtx.fillText('Ki', 14, padT + 10);
    var cx = padL + state.kp / 10 * w, cy = padT + (1 - state.ki / 8) * h;
    stabCtx.strokeStyle = '#edf4f0'; stabCtx.lineWidth = 1.6;
    stabCtx.beginPath();
    stabCtx.moveTo(cx - 7, cy); stabCtx.lineTo(cx + 7, cy);
    stabCtx.moveTo(cx, cy - 7); stabCtx.lineTo(cx, cy + 7);
    stabCtx.stroke();
    stabCtx.fillStyle = '#edf4f0';
    stabCtx.fillText('当前', Math.min(cx + 9, padL + w - 30), Math.max(cy - 6, padT + 10));
    var stableNow = core.isStable(state.kp, state.ki, state.kd, state.tf);
    document.getElementById('stab-info').textContent =
      'Kd=' + state.kd.toFixed(2) + '，Tf=' + state.tf.toFixed(2) + 's：当前点 (Kp=' +
      state.kp.toFixed(2) + ', Ki=' + state.ki.toFixed(2) + ') 线性' +
      (stableNow ? '稳定。' : '不稳定！曲线会发散（限幅会把它摁成极限环）。') +
      '点图可直接设 Kp/Ki。';
  }
  stabCanvas.addEventListener('click', function (ev) {
    if (!stabPlot) return;
    var rect = stabCanvas.getBoundingClientRect();
    var px = ev.clientX - rect.left, py = ev.clientY - rect.top;
    if (px < stabPlot.x0 || px > stabPlot.x0 + stabPlot.w ||
        py < stabPlot.y0 || py > stabPlot.y0 + stabPlot.h) return;
    var kp = (ev.clientX - rect.left - stabPlot.x0) / stabPlot.w * 10;
    var ki = (1 - (ev.clientY - rect.top - stabPlot.y0) / stabPlot.h) * 8;
    state.kp = Math.min(10, Math.max(0, Math.round(kp / 0.05) * 0.05));
    state.ki = Math.min(8, Math.max(0, Math.round(ki / 0.05) * 0.05));
    syncPresetActive(); syncInputs(); update(false);
    commitSnapshot('稳定域选点');
    var okNow = core.isStable(state.kp, state.ki, state.kd, state.tf);
    readout.textContent = '已从稳定域图设参：Kp=' + state.kp.toFixed(2) + ' Ki=' +
      state.ki.toFixed(2) + (okNow ? '（线性稳定）' : '（线性判据外，实际曲线可能发散/极限环）');
  });
  stabCanvas.addEventListener('keydown', function (ev) {
    var step = ev.shiftKey ? 0.5 : 0.05, used = true;
    if (ev.key === 'ArrowLeft') state.kp = Math.max(0, state.kp - step);
    else if (ev.key === 'ArrowRight') state.kp = Math.min(10, state.kp + step);
    else if (ev.key === 'ArrowDown') state.ki = Math.max(0, state.ki - step);
    else if (ev.key === 'ArrowUp') state.ki = Math.min(8, state.ki + step);
    else used = false;
    if (used) {
      ev.preventDefault(); syncPresetActive(); syncInputs(); update(false);
      readout.textContent = '稳定域键盘设参：Kp=' + state.kp.toFixed(2) +
        ' Ki=' + state.ki.toFixed(2) + '（Shift 加速）';
    }
  });
  document.getElementById('stability-box').addEventListener('toggle', function (ev) {
    if (ev.target.open) drawStability();
  });

  /* ---------- 启动 ---------- */
  readHash();
  syncInputs();
  document.getElementById('range-noise').value = state.noise;
  document.getElementById('range-tf').value = state.tf;
  document.getElementById('chk-aw').checked = state.aw;
  syncSignalUI();
  syncViewUI();
  renderTunePreviews();
  renderSelfCheck();
  update(true);
  commitSnapshot('初始');
  if (window.ResizeObserver) new ResizeObserver(resize).observe(canvas);
  else window.addEventListener('resize', resize);
  resize();
})();
