/* 调参不靠猜 · PID 仿真核心（纯前端，零依赖）
 * 被控对象：二阶系统 G(s) = 4 / (s^2 + 1.2s + 4)
 *   即自然频率 wn=2 rad/s、阻尼比 0.3、直流增益 1 的“有点晃”的对象
 *   （可以想象成一台带弹性的小车 / 液位 / 舵机）。
 * 控制器：并联 PID，微分作用于测量值（避免设定值突变时的微分冲击），
 *   微分带一阶低通滤波 Tf（默认 0.08s，可调）；输出限幅 ±4；
 *   抗积分饱和：条件积分（输出饱和且误差同号时冻结积分，可开关对照）。
 * 数值积分：经典 RK4，内部步长 dt=0.002s，记录间隔 0.01s。
 * 扰动：t=6.5s 时在对象输入端叠加阶跃扰动 d（仅阶跃模式）。
 * v2 新增：IMC/极点配置整定公式、固定种子测量噪声、斜坡/正弦跟踪、
 *   Kp-Ki 稳定域（四阶闭环特征多项式 Routh 判据，含微分滤波）。
 * v3 新增：时间游标读数/吸附（与 CSV 同源采样数组）、参数快照栈
 *   （历史+撤销+对照的单一状态源）、手动视窗（全程/聚焦）上限。
 */
(function (global) {
  'use strict';

  var PLANT = { wn: 2.0, zeta: 0.3, gain: 1.0 };
  var TF = 0.08;          // 微分滤波时间常数 (s)
  var U_MAX = 4.0;        // 控制器输出限幅
  var DT = 0.002;         // RK4 内部步长 (s)
  var RECORD_DT = 0.01;   // 记录间隔 (s)
  var HORIZON = 10.0;     // 仿真时长 (s)
  var DIST_TIME = 6.5;    // 扰动注入时刻 (s)

  var PRESETS = {
    sluggish: { label: '迟钝', kp: 1.2, ki: 0.4, kd: 0.10 },
    balanced: { label: '均衡', kp: 3.0, ki: 3.0, kd: 0.80 },
    oscillatory: { label: '震荡', kp: 6.0, ki: 3.0, kd: 0.02 }
  };

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function finiteParam(name, v) {
    var n = +v;
    if (!Number.isFinite(n)) throw new RangeError(name + ' 必须是有限数');
    return n;
  }

  /* 参考信号：阶跃 r=target；斜坡 r=0.2t（10s 到 2.0）；
   * 正弦 r=1+0.5sin(t)（ω=1 rad/s）。斜坡/正弦下 target 滑杆不参与。 */
  var RAMP_SLOPE = 0.2, SINE_OMEGA = 1.0, SINE_AMP = 0.5, SINE_OFFSET = 1.0;
  function referenceAt(signal, t, target) {
    if (signal === 'ramp') return RAMP_SLOPE * t;
    if (signal === 'sine') return SINE_OFFSET + SINE_AMP * Math.sin(SINE_OMEGA * t);
    return target;
  }

  /* 固定种子 PRNG（mulberry32）+ Box-Muller 高斯噪声，样本保持 0.01s。
   * 同一种子逐点可复现；噪声只加在测量值上（传感器噪声），对象本身无噪。 */
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function makeNoise(sigma, seed, horizon) {
    var n = Math.round(horizon / RECORD_DT) + 2;
    var arr = new Float64Array(n);
    if (!(sigma > 0)) return arr;
    var rnd = mulberry32(seed == null ? 42 : seed);
    for (var i = 0; i < n; i += 2) {
      var u1 = Math.max(rnd(), 1e-12), u2 = rnd();
      var mag = Math.sqrt(-2 * Math.log(u1));
      arr[i] = sigma * mag * Math.cos(2 * Math.PI * u2);
      if (i + 1 < n) arr[i + 1] = sigma * mag * Math.sin(2 * Math.PI * u2);
    }
    return arr;
  }

  /* 状态: [y, v=y', I=∫e, z=微分滤波器状态]
   * 微分项 = Kd*(ym-z)/Tf，z'=(ym-z)/Tf，即 Kd*s/(Tf*s+1) 作用于测量值 ym。
   * 无噪声时与旧版 df 形式（df'=(v-df)/Tf）数学等价：df=(y-z)/Tf。 */
  function derivatives(state, p, t) {
    var y = state[0], v = state[1], integ = state[2], z = state[3];
    var ym = y + p.noiseAt(t);
    var e = referenceAt(p.signal, t, p.target) - ym;
    var dterm = (ym - z) / p.tf;
    var uRaw = p.kp * e + p.ki * integ - p.kd * dterm;
    var u = clamp(uRaw, -U_MAX, U_MAX);
    var d = (p.signal === 'step' && t >= DIST_TIME) ? p.disturbance : 0;
    var dI = e;
    if (p.antiWindup !== false && Math.abs(uRaw) > U_MAX && e * uRaw > 0) {
      dI = 0; // 条件积分：饱和且误差继续推向饱和时冻结积分（RK4 每子步独立判定）
    }
    var a = -2 * PLANT.zeta * PLANT.wn * v - PLANT.wn * PLANT.wn * y
            + PLANT.wn * PLANT.wn * PLANT.gain * (u + d);
    return [v, a, dI, dterm];
  }

  function rk4Step(state, p, t, dt) {
    var k1 = derivatives(state, p, t);
    var s2 = state.map(function (x, i) { return x + dt / 2 * k1[i]; });
    var k2 = derivatives(s2, p, t + dt / 2);
    var s3 = state.map(function (x, i) { return x + dt / 2 * k2[i]; });
    var k3 = derivatives(s3, p, t + dt / 2);
    var s4 = state.map(function (x, i) { return x + dt * k3[i]; });
    var k4 = derivatives(s4, p, t + dt);
    return state.map(function (x, i) {
      return x + dt / 6 * (k1[i] + 2 * k2[i] + 2 * k3[i] + k4[i]);
    });
  }

  function controlOutput(state, p, t) {
    var ym = state[0] + p.noiseAt(t || 0);
    var e = referenceAt(p.signal, t || 0, p.target) - ym;
    return clamp(p.kp * e + p.ki * state[2] - p.kd * (ym - state[3]) / p.tf, -U_MAX, U_MAX);
  }

  /**
   * simulate({kp,ki,kd,target,disturbance, antiWindup?, horizon?, dt?,
   *           signal?: 'step'|'ramp'|'sine', noiseSigma?, tf?, seed?})
   * 返回 {t,y,u,integral,r,noise,params,horizon}
   */
  function simulate(params) {
    params = params || {};
    var horizon = params.horizon == null ? HORIZON : finiteParam('horizon', params.horizon);
    var dt = params.dt == null ? DT : finiteParam('dt', params.dt);
    if (!(horizon > 0 && horizon <= 60)) throw new RangeError('horizon 须在 (0,60] 内');
    if (!(dt >= 0.0005 && dt <= 0.02)) throw new RangeError('dt 须在 [0.0005,0.02] 内');
    if (Math.abs(RECORD_DT / dt - Math.round(RECORD_DT / dt)) > 1e-9) {
      throw new RangeError('dt 须整除记录间隔 0.01s');
    }
    if (Math.round(horizon / dt) > 200000) throw new RangeError('仿真步数超上限');
    var signal = params.signal == null ? 'step' : params.signal;
    if (['step', 'ramp', 'sine'].indexOf(signal) < 0) throw new RangeError('signal 不合法');
    var noiseSigma = params.noiseSigma == null ? 0 : finiteParam('noiseSigma', params.noiseSigma);
    if (noiseSigma < 0 || noiseSigma > 1) throw new RangeError('noiseSigma 须在 [0,1] 内');
    var tf = params.tf == null ? TF : finiteParam('tf', params.tf);
    var noiseArr = makeNoise(noiseSigma, params.seed, horizon);
    var pub = {
      kp: finiteParam('kp', params.kp), ki: finiteParam('ki', params.ki),
      kd: finiteParam('kd', params.kd), target: finiteParam('target', params.target),
      disturbance: params.disturbance == null ? 0 : finiteParam('disturbance', params.disturbance),
      antiWindup: params.antiWindup !== false,
      signal: signal,
      tf: clamp(tf, 0.005, 1),
      noiseSigma: noiseSigma,
      seed: params.seed == null ? 42 : finiteParam('seed', params.seed)
    };
    var p = Object.assign({}, pub, {
      noiseAt: function (t) {
        var idx = Math.floor(t / RECORD_DT + 1e-7);
        idx = Math.max(0, Math.min(noiseArr.length - 1, idx));
        return noiseArr[idx];
      }
    });
    var recordEvery = Math.max(1, Math.round(RECORD_DT / dt));
    var state = [0, 0, 0, 0];
    var t = [], y = [], u = [], integ = [], r = [], noise = [];
    var steps = Math.round(horizon / dt);
    for (var i = 0; i <= steps; i++) {
      var time = i * dt;
      if (i % recordEvery === 0 || i === steps) {
        t.push(+time.toFixed(6));
        y.push(state[0]);
        u.push(controlOutput(state, p, time));
        integ.push(state[2]);
        r.push(referenceAt(p.signal, time, p.target));
        noise.push(p.noiseAt(time));
      }
      if (i < steps) state = rk4Step(state, p, time, dt);
    }
    return { t: t, y: y, u: u, integral: integ, r: r, noise: noise, params: pub, horizon: horizon };
  }

  /**
   * 阶跃指标。windowEnd 之前的数据参与计算（有扰动时取扰动注入前，
   * 避免把扰动恢复过程混进阶跃指标）。
   * - overshootPct: (峰值-目标)/目标*100，无超调为 0
   * - peakTime: 有明显超调时峰值时刻，否则 null
   * - settlingTime: 最后一次离开 ±2% 带的时刻；窗口内未稳定为 null
   * - riseTime: 10%→90% 上升时间；未到达 90% 为 null
   * - steadyStateError: 目标 - 窗口末 0.5s 均值
   */
  function computeMetrics(result, windowEnd) {
    var target = result.params.target;
    var end = windowEnd == null ? result.horizon : windowEnd;
    var peak = -Infinity, peakTime = null, lastOutside = null;
    var t10 = null, t90 = null;
    var tailSum = 0, tailCount = 0;
    var band = Math.max(0.02 * Math.abs(target), 1e-9);
    var dir = target < 0 ? -1 : 1;
    for (var i = 0; i < result.t.length; i++) {
      var time = result.t[i], val = result.y[i];
      if (time > end + 1e-9) break;
      if (dir * val > dir * peak || peak === -Infinity) { peak = val; peakTime = time; }
      if (Math.abs(val - target) > band) lastOutside = time;
      if (t10 === null && target !== 0 && dir * val >= 0.1 * Math.abs(target)) t10 = time;
      if (t90 === null && target !== 0 && dir * val >= 0.9 * Math.abs(target)) t90 = time;
      if (time >= end - 0.5) { tailSum += val; tailCount++; }
    }
    if (!Number.isFinite(peak) || tailCount === 0) {
      return { overshootPct: null, peakValue: null, peakTime: null,
        settlingTime: null, riseTime: null, steadyStateError: null, windowEnd: end };
    }
    var overshootPct = target === 0 ? 0 :
      Math.max(0, dir * (peak - target) / Math.abs(target) * 100);
    var settled = lastOutside !== null && lastOutside < end - 1e-9;
    return {
      overshootPct: overshootPct,
      peakValue: peak,
      peakTime: overshootPct > 0.05 ? peakTime : null,
      settlingTime: lastOutside === null ? 0 : (settled ? lastOutside : null),
      riseTime: (t10 !== null && t90 !== null) ? t90 - t10 : null,
      steadyStateError: target - tailSum / tailCount,
      windowEnd: end
    };
  }

  /* 标准二阶系统单位阶跃解析解，用于验算数值积分与指标口径 */
  function analyticStep(zeta, wn, t) {
    zeta = finiteParam('zeta', zeta); wn = finiteParam('wn', wn); t = finiteParam('t', t);
    if (zeta < 0 || !(wn > 0)) throw new RangeError('zeta>=0 且 wn>0');
    if (t <= 0) return 0;
    if (zeta < 1) {
      var wd = wn * Math.sqrt(1 - zeta * zeta);
      var phi = Math.acos(zeta);
      return 1 - Math.exp(-zeta * wn * t) / Math.sqrt(1 - zeta * zeta)
             * Math.sin(wd * t + phi);
    }
    if (Math.abs(zeta - 1) < 1e-12) {
      return 1 - Math.exp(-wn * t) * (1 + wn * t);
    }
    var wd = wn * Math.sqrt(zeta * zeta - 1);
    return 1 - Math.exp(-zeta * wn * t) *
      (Math.cosh(wd * t) + zeta * wn / wd * Math.sinh(wd * t));
  }

  /* 同一 RK4 积分器跑标准二阶开环阶跃（验算用） */
  function simulateSecondOrder(zeta, wn, horizon, dt) {
    dt = dt == null ? DT : finiteParam('dt', dt);
    horizon = horizon == null ? 10 : finiteParam('horizon', horizon);
    zeta = finiteParam('zeta', zeta); wn = finiteParam('wn', wn);
    if (zeta < 0 || !(wn > 0) || !(horizon > 0 && horizon <= 60) ||
        !(dt >= 0.0005 && dt <= 0.02)) throw new RangeError('二阶基准参数越界');
    var state = [0, 0];
    var t = [], y = [];
    var steps = Math.round(horizon / dt);
    var recordEvery = Math.max(1, Math.round(RECORD_DT / dt));
    function deriv(s) {
      return [s[1], -2 * zeta * wn * s[1] - wn * wn * s[0] + wn * wn];
    }
    for (var i = 0; i <= steps; i++) {
      if (i % recordEvery === 0 || i === steps) { t.push(i * dt); y.push(state[0]); }
      if (i === steps) break;
      var k1 = deriv(state);
      var s2 = [state[0] + dt / 2 * k1[0], state[1] + dt / 2 * k1[1]];
      var k2 = deriv(s2);
      var s3 = [state[0] + dt / 2 * k2[0], state[1] + dt / 2 * k2[1]];
      var k3 = deriv(s3);
      var s4 = [state[0] + dt * k3[0], state[1] + dt * k3[1]];
      var k4 = deriv(s4);
      state = [
        state[0] + dt / 6 * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]),
        state[1] + dt / 6 * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1])
      ];
    }
    return { t: t, y: y, params: { target: 1 }, horizon: horizon };
  }


  /* ---------- 公式整定 ----------
   * IMC（内模控制，极点对消）：理想 PID C(s)=(s²+1.2s+4)/(4λs)
   *   => Kp=0.3/λ, Ki=1/λ, Kd=0.25/λ。
   *   若微分作用于误差且无限幅/无滤波，闭环 T(s)=1/(λs+1)。
   *   本页微分作用于测量值并带滤波+限幅，实际阶跃响应偏离该理想式，
   *   页面明示此局限——公式给起点，不保证终点。
   *   注：Ziegler-Nichols 临界比例法不适用：本对象纯 P 闭环恒稳定，
   *   不存在临界增益 Ku，强行套用只能造假，故不提供 ZN。 */
  function imcTuning(lambda) {
    lambda = finiteParam('lambda', lambda);
    if (lambda < 0.15 || lambda > 2) throw new RangeError('lambda 须在 [0.15,2] 内');
    return { kp: 0.3 / lambda, ki: 1 / lambda, kd: 0.25 / lambda };
  }
  /* 极点配置：期望闭环特征多项式 (s²+2ζd·ωd·s+ωd²)(s+p)，
   * ζd=0.7, p=0.8ωd，与实际特征式 s³+(1.2+4Kd)s²+(4+4Kp)s+4Ki
   * （理想微分）逐系数相等解出 Kp/Ki/Kd。带 Tf 滤波时为四阶，
   * 实际极点略偏离期望值，指标以仿真为准。 */
  function polePlacementTuning(omegaD) {
    omegaD = finiteParam('omegaD', omegaD);
    if (omegaD < 1.4 || omegaD > 4) throw new RangeError('omegaD 须在 [1.4,4] 内');
    var zetaD = 0.7, p = 0.8 * omegaD;
    var a2 = 2 * zetaD * omegaD + p;
    var a1 = omegaD * omegaD + 2 * zetaD * omegaD * p;
    var a0 = omegaD * omegaD * p;
    return { kp: (a1 - 4) / 4, ki: a0 / 4, kd: (a2 - 1.2) / 4 };
  }

  /* ---------- 稳定域（Routh）----------
   * 含微分滤波的闭环特征多项式（线性部分，不含限幅/抗饱和）：
   * a4 s⁴+a3 s³+a2 s²+a1 s+a0，
   * a4=Tf, a3=1+1.2Tf, a2=1.2+4Tf+4(Kp·Tf+Kd),
   * a1=4+4(Kp+Ki·Tf), a0=4Ki。
   * Routh 稳定条件：各系数>0 且 a3·a2·a1 > a4·a1² + a3²·a0。 */
  function charCoeffs(kp, ki, kd, tf) {
    tf = Number.isFinite(+tf) && +tf > 0 ? clamp(+tf, 0.005, 1) : TF;
    kp = +kp; ki = +ki; kd = +kd;
    return [tf, 1 + 1.2 * tf, 1.2 + 4 * tf + 4 * (kp * tf + kd),
            4 + 4 * (kp + ki * tf), 4 * ki];
  }
  function routhMargin(kp, ki, kd, tf) {
    var c = charCoeffs(kp, ki, kd, tf);
    return c[1] * c[2] * c[3] - c[0] * c[3] * c[3] - c[1] * c[1] * c[4];
  }
  function isStable(kp, ki, kd, tf) {
    var c = charCoeffs(kp, ki, kd, tf);
    if (c.some(function (v) { return !(v > 0); })) return false;
    return routhMargin(kp, ki, kd, tf) > 0;
  }

  /* ---------- 跟踪指标与解析对照 ---------- */
  function controlStats(result, fromT) {
    var sum = 0, mean = 0, varSum = 0, n = 0, peak = 0, sat = 0;
    for (var i = 0; i < result.t.length; i++) {
      if (result.t[i] < fromT) continue;
      var u = result.u[i]; n++;
      sum += u * u; peak = Math.max(peak, Math.abs(u));
      if (Math.abs(u) >= U_MAX - 1e-9) sat++;
      var delta = u - mean; mean += delta / n; varSum += delta * (u - mean);
    }
    return { uRms: n ? Math.sqrt(sum / n) : 0, uPeak: peak, uMean: mean,
             uStd: n ? Math.sqrt(varSum / n) : 0,
             saturatedRatio: n ? sat / n : 0 };
  }
  /* 斜坡：尾段(8-10s)平均跟踪误差；理论 ess=slope/Kv, Kv=Ki·G(0)=Ki
   * （Ki=0 时系统为 0 型，斜坡误差无界，理论值记 null）。
   * 正弦：尾段(5-10s)最小二乘拟合 y≈a·sin t+b·cos t+c，
   * 幅值比=√(a²+b²)/0.5，相位滞后 φ=atan2(-b,a)；
   * 理论 T(jω)=G(Kp+Ki/jω)/(1+G(Kp+Ki/jω+Kd·jω/(1+jωTf)))，
   * 注意分子无微分项（微分作用于测量值）。 */
  function trackingMetrics(result) {
    var p = result.params, i, e;
    if (p.signal === 'ramp') {
      var sum = 0, sq = 0, n = 0, maxAbs = 0;
      for (i = 0; i < result.t.length; i++) {
        if (result.t[i] < 8) continue;
        e = result.r[i] - result.y[i];
        sum += e; sq += e * e; n++; maxAbs = Math.max(maxAbs, Math.abs(e));
      }
      if (!n) return { kind: 'ramp', meanError: null, rmsError: null, maxAbsError: null,
        theoryError: null, uRms: 0, uStd: 0, saturatedRatio: 0, theoryValid: false };
      var stats8 = controlStats(result, 8);
      return { kind: 'ramp', meanError: sum / n, rmsError: Math.sqrt(sq / n),
               maxAbsError: maxAbs, theoryError: p.ki > 0 ? RAMP_SLOPE / p.ki : null,
               uRms: stats8.uRms, uStd: stats8.uStd,
               saturatedRatio: stats8.saturatedRatio, theoryValid: stats8.saturatedRatio < 0.01 };
    }
    if (p.signal === 'sine') {
      var w = SINE_OMEGA;
      var S = [[0,0,0],[0,0,0],[0,0,0]], bvec = [0,0,0], sq2 = 0, n2 = 0;
      for (i = 0; i < result.t.length; i++) {
        if (result.t[i] < 5) continue;
        var basis = [Math.sin(w * result.t[i]), Math.cos(w * result.t[i]), 1];
        for (var a = 0; a < 3; a++) {
          for (var b = 0; b < 3; b++) S[a][b] += basis[a] * basis[b];
          bvec[a] += basis[a] * result.y[i];
        }
        e = result.r[i] - result.y[i]; sq2 += e * e; n2++;
      }
      if (n2 < 10) return { kind: 'sine', ampRatio: null, phaseLagDeg: null,
        theoryAmpRatio: null, theoryPhaseLagDeg: null, rmsError: null,
        fitResidual: null, uRms: 0, uStd: 0, saturatedRatio: 0, theoryValid: false };
      var sol = solve3(S, bvec);
      var stats5 = controlStats(result, 5);
      var resSq = 0;
      for (i = 0; i < result.t.length; i++) {
        if (result.t[i] < 5) continue;
        var fit = sol[0] * Math.sin(w * result.t[i]) + sol[1] * Math.cos(w * result.t[i]) + sol[2];
        resSq += (result.y[i] - fit) * (result.y[i] - fit);
      }
      var amp = Math.sqrt(sol[0] * sol[0] + sol[1] * sol[1]);
      var phaseLag = Math.atan2(-sol[1], sol[0]) * 180 / Math.PI;
      var th = sineTheory(p);
      return { kind: 'sine', ampRatio: amp / SINE_AMP, phaseLagDeg: phaseLag,
               theoryAmpRatio: th.ampRatio, theoryPhaseLagDeg: th.phaseLagDeg,
               rmsError: Math.sqrt(sq2 / n2), fitResidual: Math.sqrt(resSq / n2), uRms: stats5.uRms, uStd: stats5.uStd,
               saturatedRatio: stats5.saturatedRatio, theoryValid: stats5.saturatedRatio < 0.01 };
    }
    return null;
  }
  function solve3(A, b) {
    var M = A.map(function (row, i) { return row.concat([b[i]]); });
    for (var c = 0; c < 3; c++) {
      var piv = c;
      for (var r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      var tmp = M[c]; M[c] = M[piv]; M[piv] = tmp;
      for (var r2 = c + 1; r2 < 3; r2++) {
        if (Math.abs(M[c][c]) < 1e-12) return [NaN, NaN, NaN];
        var f = M[r2][c] / M[c][c];
        for (var k = c; k < 4; k++) M[r2][k] -= f * M[c][k];
      }
    }
    var x = [0, 0, 0];
    for (var i = 2; i >= 0; i--) {
      var ssum = M[i][3];
      for (var j = i + 1; j < 3; j++) ssum -= M[i][j] * x[j];
      x[i] = ssum / M[i][i];
    }
    return x;
  }
  function sineTheory(p) {
    var w = SINE_OMEGA;
    // 复数运算 [re, im]
    function mul(a, b) { return [a[0]*b[0]-a[1]*b[1], a[0]*b[1]+a[1]*b[0]]; }
    function div(a, b) { var d = b[0]*b[0]+b[1]*b[1];
      return [(a[0]*b[0]+a[1]*b[1])/d, (a[1]*b[0]-a[0]*b[1])/d]; }
    function add(a, b) { return [a[0]+b[0], a[1]+b[1]]; }
    var G = div([4, 0], [4 - w * w, 1.2 * w]);
    var Cff = [p.kp, -p.ki / w];                       // Kp + Ki/(jw)
    var dterm = div([0, p.kd * w], [1, w * p.tf]);     // Kd*jw/(1+jwTf)
    var Cfb = add(Cff, dterm);
    var T = div(mul(G, Cff), add([1, 0], mul(G, Cfb)));
    return { ampRatio: Math.hypot(T[0], T[1]),
             phaseLagDeg: -Math.atan2(T[1], T[0]) * 180 / Math.PI };
  }


  /* ---------- v3：时间游标 / 快照 / 视窗 ----------
   * 游标只索引已记录的采样数组（记录间隔 0.01s），读数与 CSV 导出
   * 同源同行，不插值、不重算，保证屏幕数字与导出逐位一致。 */
  function cursorReadout(result, index) {
    if (!result.t.length) return null;
    var i = Math.max(0, Math.min(result.t.length - 1, Math.round(index)));
    return { index: i, t: result.t[i], y: result.y[i], r: result.r[i],
             u: result.u[i], e: result.r[i] - result.y[i] };
  }
  /* 吸附目标：peak=指标窗口内采样峰值点（与指标峰值同源）；
   * ts=调节时间对应采样点；disturbance=6.5s 注入点。无此点返回 null。 */
  function snapIndex(result, kind, metrics) {
    if (kind === 'peak') {
      var end = metrics && metrics.windowEnd != null ? metrics.windowEnd : result.horizon;
      var best = 0;
      for (var i = 0; i < result.t.length; i++) {
        if (result.t[i] > end + 1e-9) break;
        if (result.y[i] > result.y[best]) best = i;
      }
      return best;
    }
    if (kind === 'ts') {
      if (!metrics || metrics.settlingTime === null) return null;
      return nearestIndex(result, metrics.settlingTime);
    }
    if (kind === 'disturbance') return nearestIndex(result, DIST_TIME);
    if (kind === 'start') return 0;
    if (kind === 'end') return result.t.length - 1;
    return null;
  }
  function nearestIndex(result, time) {
    var best = 0;
    for (var i = 1; i < result.t.length; i++) {
      if (Math.abs(result.t[i] - time) < Math.abs(result.t[best] - time)) best = i;
    }
    return best;
  }
  /* 手动视窗：full=全程 10s（默认，扰动证据不隐藏）；
   * focus=0-4s 聚焦暂态，用户显式切换才生效，坐标轴标注恒定。 */
  function viewMax(view) { return view === 'focus' ? 4 : HORIZON; }

  /* 参数快照：单一状态源同时服务历史、撤销与对照列表。
   * key 用固定键序+统一精度稳定序列化，撤销后可逐位核对。 */
  var SNAP_KEYS = ['kp','ki','kd','target','disturbance','signal','noise','tf','aw','seed'];
  function snapshotKey(params) {
    return SNAP_KEYS.map(function (k) {
      var v = params[k];
      return k + '=' + (typeof v === 'number' ? v.toFixed(4) : String(v));
    }).join('&');
  }
  function pushSnapshot(list, snap, limit) {
    limit = Math.max(1, Math.floor(limit) || 20);
    if (list.length && list[0].key === snap.key) return list;
    list.unshift(snap);
    while (list.length > limit) list.pop();
    return list;
  }
  /* 撤销目标：栈中第一个与当前参数不同的快照；无则 null（按钮禁用）。 */
  function undoSnapshot(list, currentKey) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].key !== currentKey) return list[i];
    }
    return null;
  }

  var api = {
    PLANT: PLANT, TF: TF, U_MAX: U_MAX, DT: DT,
    HORIZON: HORIZON, DIST_TIME: DIST_TIME, RECORD_DT: RECORD_DT, PRESETS: PRESETS,
    simulate: simulate, computeMetrics: computeMetrics,
    analyticStep: analyticStep, simulateSecondOrder: simulateSecondOrder,
    referenceAt: referenceAt, imcTuning: imcTuning,
    polePlacementTuning: polePlacementTuning,
    charCoeffs: charCoeffs, routhMargin: routhMargin, isStable: isStable,
    trackingMetrics: trackingMetrics, controlStats: controlStats,
    cursorReadout: cursorReadout, snapIndex: snapIndex, viewMax: viewMax,
    snapshotKey: snapshotKey, pushSnapshot: pushSnapshot, undoSnapshot: undoSnapshot,
    RAMP_SLOPE: RAMP_SLOPE, SINE_OMEGA: SINE_OMEGA
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.PidCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
