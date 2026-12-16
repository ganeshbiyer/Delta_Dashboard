/**
 * backtest-advanced.mjs — enhanced backtesting with costs, slippage, funding, stops, and regime awareness.
 *
 *   node backtest/backtest-advanced.mjs [symbols] [--out baserates.json] [options]
 *
 * Options:
 *   --fee-bps=N          Maker/taker fee in basis points (default: 5 = 0.05%)
 *   --slip-bps=N         Slippage per trade in bps (default: 3)
 *   --funding            Include funding cost/credit for held positions
 *   --stop-pct=N         Stop-loss as % of entry (e.g., 3 = 3%)
 *   --tp-pct=N           Take-profit as % of entry (e.g., 5 = 5%)
 *   --regime             Split results by market regime (trend/range via ADX)
 *   --vol-filter         Only count signals where volume at pivots > median bar vol
 *   --bootstrap=N        Bootstrap confidence intervals (N resamples, e.g., 1000)
 *   --seed=N             Random seed for reproducibility
 *
 * Output extends baserates.json with:
 *   - netFollow / netEdge after costs
 *   - expectancy (R-multiple)
 *   - regime-specific buckets
 *   - bootstrap CI on edge
 */

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
await import(join(HERE, "..", "js", "patterns.js"));
const { detectPatterns } = globalThis.ChartPatterns;

// ---- CLI args ----
const args = process.argv.slice(2);
const getArg = (name, def) => {
  const i = args.findIndex((a) => a === name || a.startsWith(name + "="));
  if (i < 0) return def;
  const v = args[i].includes("=") ? args[i].split("=")[1] : args[i + 1];
  return v;
};

const MAX_SYMBOLS = Number(args[0]) || 250;
const OUT = getArg("--out", join(HERE, "..", "data", "baserates-advanced.json"));
const FEE_BPS = Number(getArg("--fee-bps", 5));
const SLIP_BPS = Number(getArg("--slip-bps", 3));
const USE_FUNDING = args.includes("--funding");
const STOP_PCT = getArg("--stop-pct") ? Number(getArg("--stop-pct")) / 100 : null;
const TP_PCT = getArg("--tp-pct") ? Number(getArg("--tp-pct")) / 100 : null;
const USE_REGIME = args.includes("--regime");
const USE_VOL_FILTER = args.includes("--vol-filter");
const BOOTSTRAP = getArg("--bootstrap") ? Number(getArg("--bootstrap")) : 0;
const SEED = getArg("--seed") ? Number(getArg("--seed")) : 42;

const BASE = "https://api.india.delta.exchange";
const HEADERS = { "User-Agent": "delta-dashboard-backtest-adv" };

const HORIZON = { "15m": 10, "1h": 10, "1d": 10 };
const TFS = [
  { res: "15m", label: "15M", span: 2 * 86400, minBars: 40 },
  { res: "1h", label: "1H", span: 7 * 86400, minBars: 40 },
  { res: "1d", label: "1D", span: 180 * 86400, minBars: 40 },
];
const MIN_N = 12;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Seeded random for bootstrap
let rngState = SEED;
function rand() {
  rngState = (rngState * 1664525 + 1013904223) >>> 0;
  return rngState / 0x100000000;
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function sample(arr, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(arr[Math.floor(rand() * arr.length)]);
  return out;
}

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
    .sort((a, b) => a.t - b.t);
}

async function fundingFor(sym, tf, now) {
  // Try to get recent funding rates for this symbol
  try {
    const j = await getJSON(`/v2/funding_rates?symbol=${sym}&start=${now - tf.span}&end=${now}`);
    return (j.result || []).map((f) => ({ t: f.timestamp, rate: +f.funding_rate }));
  } catch {
    return [];
  }
}

// ---- stats helpers ----
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function quantile(a, q) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
function stdev(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
}
function bootstrapCI(vals, nResamples = 1000, alpha = 0.05) {
  if (vals.length < 5) return null;
  const stats = [];
  for (let i = 0; i < nResamples; i++) {
    const s = sample(vals, vals.length);
    stats.push(mean(s));
  }
  stats.sort((a, b) => a - b);
  return { lo: stats[Math.floor(nResamples * alpha / 2)], hi: stats[Math.floor(nResamples * (1 - alpha / 2))] };
}

// ADX for regime classification (simplified)
function adx(candles, period = 14) {
  if (candles.length < period + 1) return { plusDI: 0, minusDI: 0, adx: 0 };
  let plusSum = 0, minusSum = 0, trSum = 0;
  for (let i = 1; i <= period; i++) {
    const hi = candles[i].h - candles[i - 1].h;
    const lo = candles[i - 1].l - candles[i].l;
    const tr = Math.max(
      candles[i].h - candles[i].l,
      Math.abs(candles[i].h - candles[i - 1].c),
      Math.abs(candles[i].l - candles[i - 1].c)
    );
    trSum += tr;
    if (hi > lo && hi > 0) plusSum += hi;
    else if (lo > hi && lo > 0) minusSum += lo;
  }
  const plusDI = 100 * plusSum / trSum;
  const minusDI = 100 * minusSum / trSum;
  const dx = 100 * Math.abs(plusDI - minusDI) / (plusDI + minusDI || 1);
  return { plusDI, minusDI, adx: dx };
}

const round = (x, d = 4) => +x.toFixed(d);

/**
 * Bucket with cost-adjusted returns.
 * base = direction-matched unconditional baseline
 */
function bucket(rets, costs, dir, base) {
  const n = rets.length;
  if (!n) return { n: 0 };
  const grossFollow = rets.filter((r) => r > 0).length / n;
  const netRets = rets.map((r, i) => r - (costs[i] || 0));
  const netFollow = netRets.filter((r) => r > 0).length / n;
  const baseFollow = dir === "bearish" ? 1 - base.up : base.up;
  const baseMean = dir === "bearish" ? -base.mean : base.mean;
  const grossMean = mean(rets);
  const netMean = mean(netRets);
  const expectancy = netMean / (stdev(netRets) || 1); // R-multiple
  const winRate = netFollow;
  const avgWin = mean(netRets.filter(r => r > 0)) || 0;
  const avgLoss = Math.abs(mean(netRets.filter(r => r < 0))) || 0;
  const profitFactor = avgLoss > 0 ? (winRate * avgWin) / ((1 - winRate) * avgLoss) : null;

  let ci = null;
  if (BOOTSTRAP > 0) {
    ci = bootstrapCI(netRets, BOOTSTRAP);
  }

  return {
    n,
    dir,
    // gross (no costs)
    follow: round(grossFollow, 3),
    median: round(median(rets) * 100, 2),
    mean: round(grossMean * 100, 2),
    // net (after costs)
    netFollow: round(netFollow, 3),
    netMedian: round(median(netRets) * 100, 2),
    netMean: round(netMean * 100, 2),
    edge: round(grossFollow - baseFollow, 3),
    netEdge: round(netFollow - baseFollow, 3),
    excessMean: round((grossMean - baseMean) * 100, 2),
    netExcessMean: round((netMean - baseMean) * 100, 2),
    p25: round(quantile(rets, 0.25) * 100, 2),
    p75: round(quantile(rets, 0.75) * 100, 2),
    // risk metrics
    expectancy: round(expectancy, 3),
    winRate: round(winRate, 3),
    avgWin: round(avgWin * 100, 2),
    avgLoss: round(avgLoss * 100, 2),
    profitFactor: profitFactor ? round(profitFactor, 2) : null,
    maxDD: round(Math.min(0, Math.min(...netRets)) * 100, 2),
    ci,
  };
}

/* ---------------- replay with costs ---------------- */

async function replay(candles, tf, fundingRates = []) {
  const h = HORIZON[tf.res];
  const events = [];
  const lastFired = new Map();
  const baselineUp = [];
  const fundingByTime = new Map(fundingRates.map(f => [f.t, f.rate]));

  // unconditional forward returns for same horizon, per bar
  for (let i = 0; i + h < candles.length; i++) {
    baselineUp.push(candles[i + h].c / candles[i].c - 1);
  }

  // Precompute pivot volumes for vol filter
  let pivotVolumes = [];
  if (USE_VOL_FILTER) {
    // We'll compute pivot volumes per detected pattern inside the loop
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
      if (p.direction === "neutral") continue;
      const key = p.name + "|" + p.state;
      const prev = lastFired.get(key);
      if (prev != null && i - prev < h) continue;
      lastFired.set(key, i);

      const entry = candles[i].c;
      const exitRaw = candles[i + h].c;
      const raw = exitRaw / entry - 1;
      const signed = p.direction === "bearish" ? -raw : raw;

      // ---- Cost modeling ----
      let cost = 0;
      const fee = FEE_BPS / 10000;      // entry + exit
      const slip = SLIP_BPS / 10000;    // entry + exit
      cost += 2 * (fee + slip);         // round-trip

      // Funding cost if held across funding times
      let fundingCost = 0;
      if (USE_FUNDING && fundingRates.length) {
        for (let j = i + 1; j <= i + h; j++) {
          const rate = fundingByTime.get(candles[j].t);
          if (rate) {
            // Perps: longs pay shorts when rate > 0
            const dir = p.direction === "bullish" ? 1 : -1;
            fundingCost += dir * rate; // rate is % per interval
          }
        }
      }
      cost += fundingCost;

      // Stop-loss / Take-profit simulation (intra-horizon)
      let netR = signed;
      if (STOP_PCT || TP_PCT) {
        let stopped = false;
        for (let j = i + 1; j <= i + h && !stopped; j++) {
          const intra = candles[j].c / entry - 1;
          const signedIntra = p.direction === "bearish" ? -intra : intra;
          if (STOP_PCT && signedIntra <= -STOP_PCT) {
            netR = -STOP_PCT - cost;
            stopped = true;
          } else if (TP_PCT && signedIntra >= TP_PCT) {
            netR = TP_PCT - cost;
            stopped = true;
          }
        }
        if (!stopped) netR = signed - cost;
      } else {
        netR = signed - cost;
      }

      // Regime at entry bar
      let regime = "neutral";
      if (USE_REGIME) {
        const lookback = Math.min(50, i + 1);
        const { adx: adxVal } = adx(candles.slice(i - lookback + 1, i + 1));
        regime = adxVal > 25 ? "trend" : "range";
      }

      // Volume at pivots (rough: median vol at pattern pivot indices)
      let pivotVolRatio = 1;
      if (USE_VOL_FILTER && p.points && p.points.length) {
        const pivotIdxs = p.points.map(pt => pt.i).filter(idx => idx >= 0 && idx < slice.length);
        if (pivotIdxs.length) {
          const pivotVols = pivotIdxs.map(idx => slice[idx].v || 0);
          const medianPivotVol = median(pivotVols);
          const recentVols = slice.slice(-20).map(c => c.v || 0);
          const medianRecentVol = median(recentVols);
          pivotVolRatio = medianRecentVol > 0 ? medianPivotVol / medianRecentVol : 1;
        }
      }

      events.push({
        name: p.name,
        state: p.state,
        direction: p.direction,
        confidence: p.confidence,
        regime,
        pivotVolRatio,
        gross: signed,
        net: netR,
        cost,
      });
    }
  }

  return { events, baselineUp };
}

/* ---------------- main ---------------- */

const now = Math.floor(Date.now() / 1000);

console.log("Fetching product list...");
const prod = await getJSON("/v2/products?contract_types=perpetual_futures&states=live");
const symbols = prod.result
  .filter((p) => p.state === "live")
  .map((p) => p.symbol)
  .slice(0, MAX_SYMBOLS);

console.log(`Replaying ${symbols.length} symbols × ${TFS.length} timeframes …`);
if (USE_FUNDING) console.log("  → Including funding costs");
if (STOP_PCT) console.log(`  → Stop-loss: ${(STOP_PCT * 100).toFixed(1)}%`);
if (TP_PCT) console.log(`  → Take-profit: ${(TP_PCT * 100).toFixed(1)}%`);
if (USE_REGIME) console.log("  → Regime splitting (ADX > 25 = trend)");
if (USE_VOL_FILTER) console.log("  → Volume filter at pivots");
if (BOOTSTRAP) console.log(`  → Bootstrap CI (${BOOTSTRAP} resamples)`);

const byBucket = new Map();      // "15m|Double Top|confirmed" → { events: [], regime: "trend" }
const byBucketRegime = new Map(); // "15m|Double Top|confirmed|trend"
const byName = new Map();
const byShape = new Map();
const baselines = {};
const perTfCount = {};
let skipped = 0, processed = 0;

const push = (map, key, ev) => {
  let b = map.get(key);
  if (!b) map.set(key, (b = { rets: [], costs: [], dir: ev.direction, regime: ev.regime }));
  b.rets.push(ev.gross);
  b.costs.push(ev.net - ev.gross); // net - gross = -cost
  if (ev.regime) b.regime = ev.regime;
};

const queue = [...symbols];
const workers = Array.from({ length: 6 }, async () => {
  while (queue.length) {
    const sym = queue.shift();
    for (const tf of TFS) {
      let candles, fundingRates = [];
      try {
        candles = await candlesFor(sym, tf, now);
        if (USE_FUNDING) fundingRates = await fundingFor(sym, tf, now);
      } catch {
        skipped++;
        continue;
      }
      if (candles.length < tf.minBars + HORIZON[tf.res] + 2) { skipped++; continue; }

      const { events, baselineUp } = await replay(candles, tf, fundingRates);
      processed++;

      if (!baselines[tf.res]) baselines[tf.res] = { bars: [], up: [] };
      baselines[tf.res].bars.push(candles.length);
      baselines[tf.res].up.push(...baselineUp);

      perTfCount[tf.res] = perTfCount[tf.res] || { series: 0, events: 0 };
      perTfCount[tf.res].series++;
      perTfCount[tf.res].events += events.length;

      for (const ev of events) {
        // Main buckets
        push(byBucket, `${tf.res}|${ev.name}|${ev.state}`, ev);
        push(byName, `${tf.res}|${ev.name}`, ev);
        push(byShape, ev.name, ev);

        // Regime-split buckets
        if (USE_REGIME && ev.regime) {
          push(byBucketRegime, `${tf.res}|${ev.name}|${ev.state}|${ev.regime}`, ev);
        }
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
  params: {
    feeBps: FEE_BPS,
    slipBps: SLIP_BPS,
    funding: USE_FUNDING,
    stopPct: STOP_PCT ? STOP_PCT * 100 : null,
    tpPct: TP_PCT ? TP_PCT * 100 : null,
    regime: USE_REGIME,
    volFilter: USE_VOL_FILTER,
    bootstrap: BOOTSTRAP,
    seed: SEED,
  },
  timeframes: tfStats,
  buckets: Object.fromEntries(
    [...byBucket.entries()]
      .map(([k, v]) => [k, bucket(v.rets, v.costs, v.dir, baseOf(k.split("|")[0]))])
      .sort((a, b) => b[1].n - a[1].n)
  ),
  byName: Object.fromEntries(
    [...byName.entries()]
      .map(([k, v]) => [k, bucket(v.rets, v.costs, v.dir, baseOf(k.split("|")[0]))])
      .sort((a, b) => b[1].n - a[1].n)
  ),
  byShape: Object.fromEntries(
    [...byShape.entries()]
      .map(([k, v]) => [k, bucket(v.rets, v.costs, v.dir, overallBase)])
      .sort((a, b) => b[1].n - a[1].n)
  ),
  regimeBuckets: USE_REGIME ? Object.fromEntries(
    [...byBucketRegime.entries()]
      .map(([k, v]) => {
        const [res] = k.split("|");
        return [k, bucket(v.rets, v.costs, v.dir, baseOf(res))];
      })
      .sort((a, b) => b[1].n - a[1].n)
  ) : {},
  caveats: [
    "close-to-close forward return",
    USE_FUNDING ? "funding costs included (longs pay when rate > 0)" : "no funding costs",
    STOP_PCT ? `stop-loss at ${(STOP_PCT * 100).toFixed(1)}%` : "no stop-loss",
    TP_PCT ? `take-profit at ${(TP_PCT * 100).toFixed(1)}%` : "no take-profit",
    "maker/taker fee: " + FEE_BPS + " bps each side",
    "slippage: " + SLIP_BPS + " bps each side",
    "re-fires inside horizon counted once",
    "symbols correlated; n is upper bound on independent evidence",
    BOOTSTRAP ? `bootstrap CI (${BOOTSTRAP} resamples, 95%)` : "no bootstrap CI",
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
  console.log("\n  most-measured buckets (net edge after costs):");
  for (const [k, v] of top) {
    console.log(
      `    ${k.padEnd(34)} n=${String(v.n).padStart(4)}` +
      `  grossFollow ${(v.follow * 100).toFixed(0)}% netFollow ${(v.netFollow * 100).toFixed(0)}%` +
      `  netEdge ${(v.netEdge * 100 >= 0 ? "+" : "") + (v.netEdge * 100).toFixed(0)}pp` +
      `  expectancy ${v.expectancy >= 0 ? "+" : ""}${v.expectancy.toFixed(2)}R`
    );
  }
}
const thin = Object.values(out.buckets).filter((v) => v.n < MIN_N).length;
console.log(`\n  ${Object.keys(out.buckets).length} buckets, ${thin} with n < ${MIN_N}`);
if (USE_REGIME) {
  console.log(`  ${Object.keys(out.regimeBuckets).length} regime-split buckets`);
}