/* Node 单元测试：node tests/test_pid_core.js（在交付包根目录运行） */
'use strict';
const assert = require('assert');
const core = require('../site/pid-core.js');

let passed = 0; const failures = [];
function check(name, fn) {
  try { fn(); passed++; console.log('ok -', name); }
  catch (e) { failures.push(name + ': ' + e.message); console.log('FAIL -', name, e.message); }
}

check('zeta=0.3 数值超调与解析公式误差<1%', () => {
  const r = core.simulateSecondOrder(0.3, 2.0, 10, 0.002);
  const m = core.computeMetrics(r, 10);
  const analytic = Math.exp(-Math.PI * 0.3 / Math.sqrt(1 - 0.09)) * 100;
  assert(Math.abs(m.overshootPct - analytic) / analytic < 0.01,
    `${m.overshootPct} vs ${analytic}`);
  assert(Math.abs(m.peakTime - Math.PI / (2 * Math.sqrt(0.91))) < 0.02);
});

check('zeta=1/2 无超调、峰值时间为 null', () => {
  for (const z of [1, 2]) {
    const m = core.computeMetrics(core.simulateSecondOrder(z, 2.0, 10, 0.002), 10);
    assert.strictEqual(m.overshootPct, 0);
    assert.strictEqual(m.peakTime, null);
  }
});

check('数值曲线与解析解最大偏差<0.002（三组 zeta）', () => {
  for (const z of [0.3, 1, 2]) {
    const r = core.simulateSecondOrder(z, 2.0, 10, 0.002);
    let maxDev = 0;
    r.t.forEach((t, i) => { maxDev = Math.max(maxDev, Math.abs(r.y[i] - core.analyticStep(z, 2.0, t))); });
    assert(maxDev < 0.002, `zeta=${z} dev=${maxDev}`);
  }
});

check('P-only 稳态误差 = r/(1+Kp)', () => {
  const r = core.simulate({ kp: 2, ki: 0, kd: 0, target: 1, disturbance: 0, horizon: 20 });
  const m = core.computeMetrics(r, 20);
  assert(Math.abs(m.steadyStateError - 1 / 3) < 0.01, String(m.steadyStateError));
});

check('均衡预设指标与 Python 独立验算一致', () => {
  const p = core.PRESETS.balanced;
  const r = core.simulate({ kp: p.kp, ki: p.ki, kd: p.kd, target: 1, disturbance: 0 });
  const m = core.computeMetrics(r, 6.5);
  assert(Math.abs(m.overshootPct - 8.19) < 0.05, String(m.overshootPct));
  assert(Math.abs(m.settlingTime - 1.79) < 0.02, String(m.settlingTime));
  assert(Math.abs(m.steadyStateError) < 0.01);
});

check('三组预设特征排序：震荡超调>均衡>迟钝', () => {
  const ov = {};
  for (const k of Object.keys(core.PRESETS)) {
    const p = core.PRESETS[k];
    ov[k] = core.computeMetrics(
      core.simulate({ kp: p.kp, ki: p.ki, kd: p.kd, target: 1, disturbance: 0 }), 6.5).overshootPct;
  }
  assert(ov.oscillatory > ov.balanced && ov.balanced > ov.sluggish, JSON.stringify(ov));
});

check('扰动后靠积分拉回目标附近', () => {
  const p = core.PRESETS.balanced;
  const r = core.simulate({ kp: p.kp, ki: p.ki, kd: p.kd, target: 1, disturbance: -0.4 });
  const tail = r.y.filter((_, i) => r.t[i] >= 9.5);
  const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
  assert(Math.abs(mean - 1) < 0.02, String(mean));
});

check('输出限幅生效 |u|<=4（极端参数）', () => {
  const r = core.simulate({ kp: 10, ki: 8, kd: 0, target: 2, disturbance: 0.5 });
  assert(r.u.every(v => Math.abs(v) <= 4 + 1e-9));
  assert(r.y.every(Number.isFinite));
});

check('零增益时输出恒为 0、稳态误差=目标', () => {
  const r = core.simulate({ kp: 0, ki: 0, kd: 0, target: 1.5, disturbance: 0 });
  assert(r.y.every(v => Math.abs(v) < 1e-12));
  assert(Math.abs(core.computeMetrics(r, 6.5).steadyStateError - 1.5) < 1e-9);
});


check('IMC 公式 Kp=0.3/λ Ki=1/λ Kd=0.25/λ', () => {
  const g = core.imcTuning(0.5);
  assert(Math.abs(g.kp - 0.6) < 1e-12 && Math.abs(g.ki - 2) < 1e-12 && Math.abs(g.kd - 0.5) < 1e-12);
  const m = core.computeMetrics(core.simulate({ ...g, target: 1, disturbance: 0 }), 10);
  assert(Math.abs(m.overshootPct - 23.19) < 0.1, String(m.overshootPct));
});

check('极点配置系数与期望多项式逐项相等', () => {
  const wd = 2.5, zetaD = 0.7, pp = 0.8 * wd;
  const g = core.polePlacementTuning(wd);
  assert(Math.abs((1.2 + 4 * g.kd) - (2 * zetaD * wd + pp)) < 1e-12);
  assert(Math.abs((4 + 4 * g.kp) - (wd * wd + 2 * zetaD * wd * pp)) < 1e-12);
  assert(Math.abs(4 * g.ki - wd * wd * pp) < 1e-12);
  const m = core.computeMetrics(core.simulate({ ...g, target: 1, disturbance: 0 }), 10);
  assert(Math.abs(m.overshootPct - 9.19) < 0.1 && Math.abs(m.settlingTime - 2.85) < 0.05,
    `${m.overshootPct} ${m.settlingTime}`);
});

check('噪声固定种子逐点可复现，关噪声与基准一致', () => {
  const base = { kp: 3, ki: 3, kd: 0.8, target: 1, disturbance: 0 };
  const a = core.simulate({ ...base, noiseSigma: 0.02, seed: 42 });
  const b = core.simulate({ ...base, noiseSigma: 0.02, seed: 42 });
  assert(a.u.every((v, i) => v === b.u[i]) && a.y.every((v, i) => v === b.y[i]));
  const c = core.simulate({ ...base, noiseSigma: 0.02, seed: 7 });
  assert(a.u.some((v, i) => v !== c.u[i]));
  const m0 = core.computeMetrics(core.simulate({ ...base, noiseSigma: 0 }), 6.5);
  assert(Math.abs(m0.overshootPct - 8.19) < 0.05);
});

check('Tf 越小噪声下控制量抖动越大', () => {
  const base = { kp: 3, ki: 3, kd: 0.8, target: 1, disturbance: 0, noiseSigma: 0.02, seed: 42 };
  const std = tf => core.controlStats(core.simulate({ ...base, tf }), 5).uStd;
  const s001 = std(0.01), s008 = std(0.08), s02 = std(0.2);
  assert(s001 > s008 && s008 > s02, `${s001} ${s008} ${s02}`);
});

check('斜坡稳态误差 = 0.2/Ki（Ki=3），Ki=0 理论无界', () => {
  const r = core.simulate({ kp: 3, ki: 3, kd: 0.8, target: 1, disturbance: 0, signal: 'ramp' });
  const tm = core.trackingMetrics(r);
  assert(Math.abs(tm.meanError - 0.2 / 3) < 0.002, String(tm.meanError));
  assert(Math.abs(tm.theoryError - 0.2 / 3) < 1e-12);
  const r0 = core.simulate({ kp: 3, ki: 0, kd: 0.8, target: 1, disturbance: 0, signal: 'ramp' });
  assert.strictEqual(core.trackingMetrics(r0).theoryError, null);
});

check('正弦幅相与解析 T(jω) 对照（均衡参数）', () => {
  const r = core.simulate({ kp: 3, ki: 3, kd: 0.8, target: 1, disturbance: 0, signal: 'sine' });
  const tm = core.trackingMetrics(r);
  assert(Math.abs(tm.ampRatio - tm.theoryAmpRatio) < 0.005, JSON.stringify(tm));
  assert(Math.abs(tm.phaseLagDeg - tm.theoryPhaseLagDeg) < 0.5, JSON.stringify(tm));
});

check('Routh 稳定域：均衡稳定，Kd 小且 Ki 大不稳定，Kd 扩大稳定区', () => {
  assert.strictEqual(core.isStable(3, 3, 0.8, 0.08), true);
  assert.strictEqual(core.isStable(1, 8, 0.02, 0.08), false);
  assert.strictEqual(core.isStable(1, 8, 0.8, 0.08), true);
  // 边界上 Routh 裕量≈0（Kd=0.02, Kp=3 二分找 Ki 边界）
  let lo = 0, hi = 30;
  for (let i = 0; i < 80; i++) { const mid = (lo + hi) / 2;
    if (core.isStable(3, mid, 0.02, 0.08)) lo = mid; else hi = mid; }
  assert(Math.abs(core.routhMargin(3, lo, 0.02, 0.08)) < 1e-6);
  assert(Math.abs(lo - 5.12) < 0.05, String(lo));
});

check('抗积分饱和降低超调（固定基线）', () => {
  const base = { kp: 4, ki: 6, kd: 0.2, target: 1, disturbance: 0 };
  const on = core.computeMetrics(core.simulate({ ...base, antiWindup: true }), 6.5).overshootPct;
  const off = core.computeMetrics(core.simulate({ ...base, antiWindup: false }), 6.5).overshootPct;
  assert(Math.abs(on - 53.58) < 0.1 && Math.abs(off - 58.53) < 0.1, `${on} ${off}`);
});

check('v3 游标读数与采样数组同源（CSV 同行逐位一致）', () => {
  const r = core.simulate({ kp: 3, ki: 3, kd: 0.8, target: 1, disturbance: -0.4 });
  for (const i of [0, 93, 179, 650, 1000]) {
    const c = core.cursorReadout(r, i);
    assert.strictEqual(c.index, i);
    assert.strictEqual(c.t, r.t[i]);
    assert.strictEqual(c.y.toFixed(6), r.y[i].toFixed(6));
    assert.strictEqual(c.u.toFixed(6), r.u[i].toFixed(6));
    assert(Math.abs(c.e - (r.r[i] - r.y[i])) < 1e-12);
  }
  assert.strictEqual(core.cursorReadout(r, -5).index, 0);
  assert.strictEqual(core.cursorReadout(r, 99999).index, r.t.length - 1);
});

check('v3 游标吸附：峰值点与指标峰值同源，ts/扰动点准确', () => {
  const r = core.simulate({ kp: 3, ki: 3, kd: 0.8, target: 1, disturbance: 0 });
  const m = core.computeMetrics(r, 10);
  const pi = core.snapIndex(r, 'peak', m);
  assert(Math.abs(r.y[pi] - m.peakValue) < 1e-12, `${r.y[pi]} vs ${m.peakValue}`);
  assert(Math.abs(r.t[pi] - m.peakTime) < 1e-9);
  const ti = core.snapIndex(r, 'ts', m);
  assert(Math.abs(r.t[ti] - m.settlingTime) < 0.011);
  assert.strictEqual(r.t[core.snapIndex(r, 'disturbance', m)], 6.5);
  const mNull = core.computeMetrics(
    core.simulate({ kp: 6, ki: 3, kd: 0.02, target: 1, disturbance: 0 }), 6.5);
  assert.strictEqual(core.snapIndex(r, 'ts', mNull), null);
});

check('v3 快照栈：去重、容量上限、撤销目标', () => {
  const mk = kp => ({ key: core.snapshotKey({ kp, ki: 3, kd: 0.8, target: 1,
    disturbance: 0, signal: 'step', noise: 0, tf: 0.08, aw: true, seed: 42 }), kp });
  let list = [];
  core.pushSnapshot(list, mk(3), 3);
  core.pushSnapshot(list, mk(3), 3);           // 与栈顶相同，去重
  assert.strictEqual(list.length, 1);
  core.pushSnapshot(list, mk(4), 3);
  core.pushSnapshot(list, mk(5), 3);
  core.pushSnapshot(list, mk(6), 3);           // 超容量丢最旧
  assert.deepStrictEqual(list.map(x => x.kp), [6, 5, 4]);
  assert.strictEqual(core.undoSnapshot(list, mk(6).key).kp, 5);
  assert.strictEqual(core.undoSnapshot(list, mk(9).key).kp, 6);
  assert.strictEqual(core.undoSnapshot([mk(3)], mk(3).key), null);
  // key 稳定序列化：键序无关、精度统一
  assert.strictEqual(core.snapshotKey({ ki: 3, kp: 3.00001 }),
                     core.snapshotKey({ kp: 3, ki: 3 }));
});

check('v3 视窗上限：默认全程 10s，聚焦 4s', () => {
  assert.strictEqual(core.viewMax('full'), 10);
  assert.strictEqual(core.viewMax('focus'), 4);
  assert.strictEqual(core.viewMax(undefined), 10);
});

check('边界压力：页面全极值组合全数组有限', () => {
  const combos = [
    { kp: 10, ki: 8, kd: 2, target: 2, disturbance: 0.6, noiseSigma: 0.05, tf: 0.01 },
    { kp: 10, ki: 8, kd: 0, target: 0.2, disturbance: -0.6, noiseSigma: 0.05, tf: 0.01 },
    { kp: 0, ki: 8, kd: 2, target: 2, disturbance: 0.6, noiseSigma: 0.05, tf: 0.3 },
    { kp: 3, ki: 5.11, kd: 0.02, target: 1, disturbance: 0 },
    { kp: 3, ki: 5.13, kd: 0.02, target: 1, disturbance: 0 },
    { kp: 10, ki: 8, kd: 0.02, target: 1, disturbance: 0, signal: 'sine', tf: 0.01 },
    { kp: 10, ki: 8, kd: 0.02, target: 1, disturbance: 0, signal: 'ramp', tf: 0.01 },
  ];
  for (const c of combos) {
    const r = core.simulate(c);
    for (const k of ['t','y','u','integral','r','noise']) {
      assert(r[k].every(Number.isFinite), `${k} 非有限 ${JSON.stringify(c)}`);
    }
    assert.strictEqual(r.t.length, 1001);
    assert(r.u.every(v => Math.abs(v) <= 4 + 1e-9));
  }
});

check('非法参数显式拒绝，不静默产 NaN', () => {
  assert.throws(() => core.simulate({ kp: 3, ki: 3 }), RangeError);
  assert.throws(() => core.simulate({ kp: 3, ki: 3, kd: 0.8, target: 1, horizon: Infinity }), RangeError);
  assert.throws(() => core.simulate({ kp: 3, ki: 3, kd: 0.8, target: 1, dt: 0.003 }), RangeError);
  assert.throws(() => core.simulate({ kp: 3, ki: 3, kd: 0.8, target: 1, signal: 'bogus' }), RangeError);
  assert.throws(() => core.imcTuning(0), RangeError);
  assert.throws(() => core.polePlacementTuning(1), RangeError);
  const r = core.simulate({ kp: 3, ki: 3, kd: 0.8, target: 1, tf: 1e-12 });
  assert(r.y.every(Number.isFinite));
  assert.strictEqual(JSON.parse(JSON.stringify(r.params)).kp, 3);
});

check('target=0/负目标与空窗口指标不产 Infinity', () => {
  const r0 = core.simulate({ kp: 3, ki: 3, kd: 0.8, target: 0, disturbance: 0 });
  const m0 = core.computeMetrics(r0, 6.5);
  assert(Number.isFinite(m0.steadyStateError));
  const rn = core.simulate({ kp: 3, ki: 3, kd: 0.8, target: -1, disturbance: 0 });
  const mn = core.computeMetrics(rn, 10);
  assert(Math.abs(mn.overshootPct - 8.19) < 0.1, String(mn.overshootPct));
  assert.strictEqual(core.computeMetrics(rn, -1).peakValue, null);
  assert.strictEqual(core.cursorReadout({ t: [], y: [], r: [], u: [] }, 0), null);
});

check('跟踪饱和标记与短时域守卫', () => {
  const r = core.simulate({ kp: 10, ki: 8, kd: 0.02, target: 1, disturbance: 0, signal: 'sine', tf: 0.01 });
  const tm = core.trackingMetrics(r);
  assert(tm.saturatedRatio >= 0 && tm.saturatedRatio <= 1);
  const short = core.simulate({ kp: 3, ki: 3, kd: 0.8, target: 1, signal: 'ramp', horizon: 4 });
  assert.strictEqual(core.trackingMetrics(short).meanError, null);
});

if (failures.length) {
  console.log(`\n${passed} 项通过，${failures.length} 项失败:\n` + failures.join('\n'));
  process.exit(1);
}
console.log(`\n${passed} 项全部通过`);
