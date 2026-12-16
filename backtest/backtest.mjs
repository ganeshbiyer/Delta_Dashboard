/**
 * backtest.mjs — measure what actually happened after each detected pattern.
 *
 *   node backtest/backtest.mjs [symbols] [--out baserates.json]
 *
 * For every symbol and timeframe we replay the detector bar by bar: at bar i we
 * run detectPatterns(candles.slice(0, i + 1)) — exactly what the dashboard would
 * have shown at that moment — and then record the close-to-close return over the
 * next HORIZON bars, signed by the pattern's direction.
 *
 * That gives a *measured* base rate per (timeframe | pattern | state):
 *
 *   "1H Double Top confirmed: 58% follow-through, median -1.4%, n=37"
 *
 * plus the unconditional baseline per timeframe (how often a random 10-bar
 * window moved in that direction), so the UI can show edge, not just a number.
 *
 * Caveats, deliberately printed in the output:
 *   - Overlapping windows: a pattern that stays detected for several bars is
 *     counted once (re-fires inside the horizon are skipped), but different
 *     symbols are not independent (correlated crypto moves).
 *   - No costs, no slippage, no funding, no stop-loss. This is follow-through
 *     of a shape, not a strategy P&L.
 *   - Small n is small n. The dashboard says "not enough history" below n=12.
 */

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
await import(join(HERE, "..", "js", "patterns.js"));
const { detectPatterns } = globalThis.ChartPatterns;

const BASE = "https://api.india.delta.exchange";
const HEADERS = { "User-Agent": "delta-dashboard-backtest" };

const MAX_SYMBOLS = Number(process.argv[2]) || 250;
const OUT = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : join(HERE, "..", "data", "baserates.json");

// 10 bars per timeframe = 2h / 10h / 10d of forward space.
const HORIZON = { "15m": 10, "1h": 10, "1d": 10 };

// Same windows the dashboard uses, so the sample is the sample users see.
const TFS = [
  { res: "15m", label: "15M", span: 2 * 86400, minBars: 40 },
  { res: "1h", label: "1H", span: 7 * 86400, minBars: 40 },
  { res: "1d", label: "1D", span: 180 * 86400, minBars: 40 },
];

const MIN_N = 12; // below this the UI says "not enough history"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(path, tries = 4) {
  for (let t = 0; t < tries; t++) {
    try {
      const r = await fetch(BASE + path, { headers: HEADERS });
      if (r.status === 429) { await sleep(600 * (t + 1)); continue; }
      if (!r.ok) throw new Error(`${path} → ${r.status}`);
      return await r.json();
    } catch (e) {
      if (t === tries - 1) throw e;
      await sleep(300 * (t + 1));
    }
  }
}

async function candlesFor(sym, tf, now) {
  const j = await getJSON(
    `/v2/history/candles?resolution=${tf.res}&symbol=${sym}&start=${now - tf.span}&end=${now}`
  );
  return (j.result || [])
    .map((c) => ({ t: c.time, o: +c.open, h: +c.high, l: +c.low, c: +c.close, v: +(c.volume || 0) }))
    .sort((a, b) => a.t - b.t); // API returns newest-first
}

/* ---------------- stats ---------------- */

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const round = (x, d = 4) => +x.toFixed(d);

/**
 * `base` is the direction-matched unconditional baseline for this timeframe:
 * for a bullish pattern, how often a random window rose; for a bearish one,
 * how often it fell. Raw follow-through alone is misleading — if the whole
 * sample drifted down, every bearish shape looks clever.
 */
function bucket(rets, dir, base) {
  const n = rets.length;
  if (!n) return { n: 0 };
  const follow = rets.filter((r) => r > 0).length / n;
  const baseFollow = dir === "bearish" ? 1 - base.up : base.up;
  const baseMean = dir === "bearish" ? -base.mean : base.mean;
  return {
    n,
    dir,
    follow: round(follow, 3),
    baseline: round(baseFollow, 3),
    edge: round(follow - baseFollow, 3), // +0.05 = five points above chance
    median: round(median(rets) * 100, 2),
    mean: round(mean(rets) * 100, 2),
    excessMean: round((mean(rets) - baseMean) * 100, 2),
    // dispersion tells you whether the median hides a fat tail
    p25: round(quantile(rets, 0.25) * 100, 2),
    p75: round(quantile(rets, 0.75) * 100, 2),
  };
}

function quantile(a, q) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/* ---------------- replay ---------------- */

/** Every distinct pattern event in one candle series, entry bar = detection bar. */
function replay(candles, tf) {
  const h = HORIZON[tf.res];
  const events = [];
  const lastFired = new Map(); // "name|state" → bar index of the last counted fire
  const baselineUp = [];

  // unconditional forward returns for the same horizon, per bar
  for (let i = 0; i + h < candles.length; i++) {
    baselineUp.push(candles[i + h].c / candles[i].c - 1);
  }

  for (let i = tf.minBars; i + h < candles.length; i++) {
    const slice = candles.slice(0, i + 1);
    let pats;
    try {
      pats = detectPatterns(slice, { timeframeLabel: tf.label });
    } catch {
      continue;
    }
    for (const p of pats) {
      if (p.direction === "neutral") continue; // no directional claim to score
      const key = p.name + "|" + p.state;
      const prev = lastFired.get(key);
      if (prev != null && i - prev < h) continue; // same signal still standing
      lastFired.set(key, i);

      const raw = candles[i + h].c / candles[i].c - 1;
      const signed = p.direction === "bearish" ? -raw : raw;
      events.push({
        name: p.name,
        state: p.state,
        direction: p.direction,
        confidence: p.confidence,
        signed,
        raw,
      });
    }
  }

  return { events, baselineUp };
}

/* ---------------- main ---------------- */

const now = Math.floor(Date.now() / 1000);

const prod = await getJSON("/v2/products?contract_types=perpetual_futures&states=live");
const symbols = prod.result
  .filter((p) => p.state === "live")
  .map((p) => p.symbol)
  .slice(0, MAX_SYMBOLS);

console.log(`replaying ${symbols.length} symbols × ${TFS.length} timeframes …`);

const byBucket = new Map(); // "15m|Double Top|confirmed"
const byName = new Map(); // "15m|Double Top"      (states pooled, fallback)
const byShape = new Map(); // "Double Top"          (everything pooled, fallback)
const baselines = {}; // tf → { bars, up, median }
const perTfCount = {};
let skipped = 0, processed = 0;

const push = (map, key, ev) => {
  let b = map.get(key);
  if (!b) map.set(key, (b = { rets: [], dir: ev.direction }));
  b.rets.push(ev.signed);
};

const queue = [...symbols];
const workers = Array.from({ length: 6 }, async () => {
  while (queue.length) {
    const sym = queue.shift();
    for (const tf of TFS) {
      let candles;
      try {
        candles = await candlesFor(sym, tf, now);
      } catch {
        skipped++;
        continue;
      }
      if (candles.length < tf.minBars + HORIZON[tf.res] + 2) { skipped++; continue; }

      const { events, baselineUp } = replay(candles, tf);
      processed++;

      if (!baselines[tf.res]) baselines[tf.res] = { bars: [], up: [] };
      baselines[tf.res].bars.push(candles.length);
      baselines[tf.res].up.push(...baselineUp);

      perTfCount[tf.res] = perTfCount[tf.res] || { series: 0, events: 0 };
      perTfCount[tf.res].series++;
      perTfCount[tf.res].events += events.length;

      for (const ev of events) {
        push(byBucket, `${tf.res}|${ev.name}|${ev.state}`, ev);
        push(byName, `${tf.res}|${ev.name}`, ev);
        push(byShape, ev.name, ev);
      }
    }
  }
});

await Promise.all(workers);

const tfStats = {};
for (const [res, b] of Object.entries(baselines)) {
  const up = b.up.filter((r) => r > 0).length / b.up.length;
  tfStats[res] = {
    horizon: HORIZON[res],
    series: perTfCount[res].series,
    events: perTfCount[res].events,
    medianBars: round(median(b.bars), 0),
    baselineUp: round(up, 3),
    baselineMedian: round(median(b.up) * 100, 2),
    mean: round(mean(b.up) * 100, 3),
  };
}
const baseOf = (res) => ({
  up: tfStats[res].baselineUp,
  mean: tfStats[res].mean / 100,
});
// pooled baseline for buckets that mix timeframes
const allUp = Object.values(baselines).flatMap((b) => b.up);
const overallBase = {
  up: allUp.filter((r) => r > 0).length / allUp.length,
  mean: mean(allUp),
};

const out = {
  generated: new Date().toISOString(),
  source: BASE,
  horizon: HORIZON,
  minN: MIN_N,
  symbols: symbols.length,
  seriesProcessed: processed,
  seriesSkipped: skipped,
  timeframes: tfStats,
  buckets: Object.fromEntries(
    [...byBucket.entries()]
      .map(([k, v]) => [k, bucket(v.rets, v.dir, baseOf(k.split("|")[0]))])
      .sort((a, b) => b[1].n - a[1].n)
  ),
  byName: Object.fromEntries(
    [...byName.entries()]
      .map(([k, v]) => [k, bucket(v.rets, v.dir, baseOf(k.split("|")[0]))])
      .sort((a, b) => b[1].n - a[1].n)
  ),
  byShape: Object.fromEntries(
    [...byShape.entries()]
      .map(([k, v]) => [k, bucket(v.rets, v.dir, overallBase)])
      .sort((a, b) => b[1].n - a[1].n)
  ),
  caveats: [
    "close-to-close forward return, no costs/slippage/funding/stops",
    "re-fires of the same pattern inside the horizon are counted once",
    "symbols are correlated; treat n as an upper bound on independent evidence",
  ],
};

writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");

console.log(`\nwrote ${OUT}`);
for (const [res, s] of Object.entries(tfStats)) {
  console.log(
    `  ${res}: ${s.series} series · ${s.events} events · baseline up ${(s.baselineUp * 100).toFixed(1)}%` +
    ` · median ${s.baselineMedian}%`
  );
}
const top = Object.entries(out.buckets).slice(0, 12);
if (top.length) {
  console.log("\n  most-measured buckets:");
  for (const [k, v] of top) {
    console.log(
      `    ${k.padEnd(34)} n=${String(v.n).padStart(4)}  follow ${(v.follow * 100).toFixed(0)}%` +
      ` vs base ${(v.baseline * 100).toFixed(0)}%  edge ${(v.edge * 100 >= 0 ? "+" : "") + (v.edge * 100).toFixed(0)}pp` +
      `  median ${v.median}%`
    );
  }
}
const thin = Object.values(out.buckets).filter((v) => v.n < MIN_N).length;
console.log(`\n  ${Object.keys(out.buckets).length} buckets, ${thin} with n < ${MIN_N}`);
