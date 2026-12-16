/**
 * trend.js — turn a sparkline ([[epochSec, price], ...]) into a numeric trend.
 *
 * Works on:
 *   - /v2/history/sparklines      (24 pts, 30m steps, 12h window)
 *   - any candles array           (map to [time, close] first; more history = better)
 *
 * No dependencies. Pure function, safe to run per row / per tick.
 */

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const stdev = (a) => {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};

/**
 * @param {Array<[number, number]>} points  [unixSeconds, price]
 * @param {object} [opts]
 * @param {number} [opts.intervalSec=1800]  expected spacing (30m for sparklines)
 * @param {number} [opts.minPoints=8]       refuse to judge a trend on fewer points
 * @param {boolean} [opts.dropInProgress=true] ignore a bucket that hasn't closed yet
 * @param {number} [opts.now=Date.now()]
 */
export function analyzeTrend(points, opts = {}) {
  const {
    intervalSec = 1800,
    minPoints = 8,
    dropInProgress = true,
    now = Date.now(),
  } = opts;

  let p = (points || [])
    .filter((pt) => Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && pt[1] > 0)
    .map((pt) => [pt[0], pt[1]])
    .sort((a, b) => a[0] - b[0]);

  const rawN = p.length;

  // The newest bucket is usually still forming. Its close is just "last price",
  // which adds noise and biases the slope toward whatever happened in the last minute.
  if (dropInProgress && p.length > 2) {
    const last = p[p.length - 1];
    if (now / 1000 - last[0] < intervalSec * 0.9) p.pop();
  }

  const n = p.length;
  if (n < minPoints) {
    return { ok: false, reason: `only ${n} usable points (need ${minPoints})`, n, rawN, label: "unknown" };
  }

  const t0 = p[0][0];
  const xs = p.map((pt) => (pt[0] - t0) / 3600); // hours
  const ys = p.map((pt) => Math.log(pt[1]));     // log price: slope is scale-free

  // ---- ordinary least squares on log price vs time ----
  const mx = mean(xs);
  const my = mean(ys);
  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  const slope = sxx > 0 ? sxy / sxx : 0;          // log units per hour
  const intercept = my - slope * mx;

  let ssr = 0;
  for (let i = 0; i < n; i++) ssr += (ys[i] - (intercept + slope * xs[i])) ** 2;

  const r2 = syy > 0 ? clamp(1 - ssr / syy, 0, 1) : 0;
  const se = sxx > 0 && n > 2 ? Math.sqrt(ssr / (n - 2) / sxx) : Infinity;
  const tstat = se > 0 && Number.isFinite(se) ? slope / se : 0;

  // ---- per-step volatility (is the move bigger than the noise?) ----
  const rets = [];
  for (let i = 1; i < n; i++) rets.push(Math.log(p[i][1] / p[i - 1][1]));
  const stepSd = stdev(rets);

  const spanHours = xs[n - 1] - xs[0];
  const fittedLogMove = slope * spanHours;
  const pctPerHour = (Math.expm1(slope)) * 100;
  const fittedPct = Math.expm1(fittedLogMove) * 100;
  const realPct = (p[n - 1][1] / p[0][1] - 1) * 100;

  // total move measured in units of one step's typical move
  const noiseRatio = stepSd > 0 ? Math.abs(fittedLogMove) / stepSd : 0;

  // ---- drawdown / shape ----
  let peak = -Infinity, maxDD = 0, upSteps = 0;
  for (let i = 0; i < n; i++) {
    if (p[i][1] > peak) peak = p[i][1];
    const dd = (p[i][1] / peak - 1) * 100;
    if (dd < maxDD) maxDD = dd;
    if (i && rets[i - 1] > 0) upSteps++;
  }
  const upStepPct = (upSteps / Math.max(1, rets.length)) * 100;

  // ---- score: monotone in t-stat, bounded to [-1, 1] ----
  const score = clamp(Math.tanh(tstat / 3), -1, 1);

  const label =
    score >= 0.6 ? "strong_up"
    : score >= 0.25 ? "up"
    : score <= -0.6 ? "strong_down"
    : score <= -0.25 ? "down"
    : "flat";

  return {
    ok: true,
    n,
    rawN,
    spanHours: +spanHours.toFixed(2),
    startPrice: p[0][1],
    endPrice: p[n - 1][1],
    changePct: +realPct.toFixed(3),
    slopePctPerHour: +pctPerHour.toFixed(4),
    slopePctPerDay: +(pctPerHour * 24).toFixed(2),
    fittedPct: +fittedPct.toFixed(2),
    r2: +r2.toFixed(3),
    tstat: +tstat.toFixed(2),
    score: +score.toFixed(3),
    stepVolPct: +(stepSd * 100).toFixed(3),
    noiseRatio: +noiseRatio.toFixed(2),
    maxDrawdownPct: +maxDD.toFixed(2),
    upStepPct: +upStepPct.toFixed(0),
    label,
  };
}

/** Compact one-line trend summary, e.g. "up  +0.42%/h  r²0.71  t4.1  snr7.9". */
export function trendLine(r) {
  if (!r.ok) return `${r.label} (${r.reason})`;
  const s = r.score >= 0 ? "+" : "";
  return `${r.label.padEnd(9)} ${s}${r.slopePctPerHour.toFixed(2)}%/h  r²${r.r2}  t${r.tstat}  snr${r.noiseRatio}`;
}
