/**
 * patterns.js — heuristic chart-pattern detection on OHLC candles.
 *
 * Classic script (no import needed) so the demo works from file://:
 *   <script src="patterns.js"></script>
 *   ChartPatterns.detectPatterns(candles, { timeframeLabel: "1H" })
 *
 * In a bundled app (Next/Vite) you can `import "./patterns.js"` and read
 * `globalThis.ChartPatterns`, or copy the function out — it has no deps.
 *
 * Method
 *   1. ZigZag swing pivots, threshold scaled to this timeframe's bar volatility.
 *   2. Slide a window over the recent pivots (last 10) and test each shape,
 *      so a pattern is still reported after the neckline break adds a pivot.
 *   3. Require equal-ish extremes, a real intervening swing, and (for triangles)
 *      a clean trendline fit. Return nothing rather than a guess.
 *
 * This is pattern *geometry* inside one window, not a prediction.
 * Every result carries its timeframe label, because a pattern without one
 * is meaningless — a daily double top and a 15m double top are different claims.
 */

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.ChartPatterns = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
  const pctGap = (a, b) => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-12);

  function median(a) {
    if (!a.length) return 0;
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function barVolPct(candles) {
    const r = [];
    for (let i = 1; i < candles.length; i++) {
      const prev = candles[i - 1].c;
      if (prev > 0) r.push(Math.abs(candles[i].c / prev - 1));
    }
    return median(r) * 100;
  }

  /** ZigZag swing pivots; the running extreme is marked `tentative` while unfinished. */
  function pivots(candles, pct) {
    const out = [];
    if (!candles || candles.length < 5) return out;
    // Start assumed "up" at the first high. The old `dir = 0` state ran both
    // branches per bar, so the running extreme collapsed to the bar's low and
    // smooth series produced no pivots at all.
    let dir = 1, ext = candles[0].h, extIdx = 0;

    for (let i = 1; i < candles.length; i++) {
      const c = candles[i];
      if (dir > 0) {
        if (c.h > ext) { ext = c.h; extIdx = i; }
        if (c.l <= ext * (1 - pct)) {
          out.push({ i: extIdx, t: candles[extIdx].t, price: ext, type: "H" });
          dir = -1; ext = c.l; extIdx = i;
        }
      } else {
        if (c.l < ext) { ext = c.l; extIdx = i; }
        if (c.h >= ext * (1 + pct)) {
          out.push({ i: extIdx, t: candles[extIdx].t, price: ext, type: "L" });
          dir = 1; ext = c.h; extIdx = i;
        }
      }
    }
    if (candles.length) {
      const prev = out[out.length - 1];
      // A tentative extreme 1-2 bars after the last pivot is not a swing yet;
      // including it fabricates back-to-back "double tops" on adjacent bars.
      if (!prev || extIdx - prev.i >= 3) {
        out.push({
          i: extIdx, t: candles[extIdx].t, price: ext,
          type: dir > 0 ? "H" : "L", tentative: true,
        });
      }
    }
    return out;
  }

  /** Highest / lowest close strictly after bar `from` (the pattern's last pivot). */
  function closesAfter(candles, from, lastIdx) {
    let hi = -Infinity, lo = Infinity;
    for (let i = from + 1; i <= lastIdx; i++) {
      const c = candles[i].c;
      if (c > hi) hi = c;
      if (c < lo) lo = c;
    }
    return { hi, lo };
  }

  function ols(xs, ys) {
    const n = xs.length;
    if (n < 2) return { slope: 0, r2: 0 };
    const mx = mean(xs), my = mean(ys);
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - mx, dy = ys[i] - my;
      sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
    }
    const slope = sxx ? sxy / sxx : 0;
    const b = my - slope * mx;
    let ssr = 0;
    for (let i = 0; i < n; i++) ssr += (ys[i] - (b + slope * xs[i])) ** 2;
    return { slope, intercept: b, r2: syy ? clamp(1 - ssr / syy, 0, 1) : 0 };
  }

  /* ---------------- individual patterns ---------------- */

  function doublePattern(w, candles, lastClose, lastIdx, tolerance, minDepth) {
    if (!w || w.length !== 3) return null;
    const [a, b, c] = w;

    if (a.type === "H" && b.type === "L" && c.type === "H") {
      const sym = pctGap(a.price, c.price);
      const depth = (Math.min(a.price, c.price) - b.price) / Math.min(a.price, c.price);
      if (sym > tolerance || depth < minDepth) return null;
      // invalidated if any close since the second top cleared the tops
      if (closesAfter(candles, c.i, lastIdx).hi > Math.max(a.price, c.price) * (1 + tolerance)) return null;
      const confirmed = lastClose < b.price && lastIdx > c.i;
      const target = b.price - (Math.min(a.price, c.price) - b.price);
      if (confirmed && lastClose <= target) return null; // already played out
      return {
        name: "Double Top", direction: "bearish",
        state: confirmed ? "confirmed" : "forming",
        confidence: +clamp(0.55 + 0.3 * (1 - sym / tolerance) + 0.1 * clamp(depth / (minDepth * 2), 0, 1), 0, 0.97).toFixed(2),
        neckline: b.price,
        target,
        points: w.map((q) => ({ i: q.i, t: q.t, price: q.price, type: q.type })),
        detail: `tops ${(sym * 100).toFixed(2)}% apart · trough ${(depth * 100).toFixed(1)}% deep`,
        startIndex: a.i, endIndex: c.i,
      };
    }

    if (a.type === "L" && b.type === "H" && c.type === "L") {
      const sym = pctGap(a.price, c.price);
      const depth = (b.price - Math.max(a.price, c.price)) / Math.max(a.price, c.price);
      if (sym > tolerance || depth < minDepth) return null;
      if (closesAfter(candles, c.i, lastIdx).lo < Math.min(a.price, c.price) * (1 - tolerance)) return null;
      const confirmed = lastClose > b.price && lastIdx > c.i;
      const target = b.price + (b.price - Math.max(a.price, c.price));
      if (confirmed && lastClose >= target) return null; // already played out
      return {
        name: "Double Bottom", direction: "bullish",
        state: confirmed ? "confirmed" : "forming",
        confidence: +clamp(0.55 + 0.3 * (1 - sym / tolerance) + 0.1 * clamp(depth / (minDepth * 2), 0, 1), 0, 0.97).toFixed(2),
        neckline: b.price,
        target,
        points: w.map((q) => ({ i: q.i, t: q.t, price: q.price, type: q.type })),
        detail: `bottoms ${(sym * 100).toFixed(2)}% apart · peak ${(depth * 100).toFixed(1)}% high`,
        startIndex: a.i, endIndex: c.i,
      };
    }
    return null;
  }

  function triplePattern(w, candles, lastClose, lastIdx, tolerance, minDepth, swingGap) {
    if (!w || w.length !== 5) return null;
    const [p0, p1, p2, p3, p4] = w;

    if (p0.type === "H" && p1.type === "L" && p2.type === "H" && p3.type === "L" && p4.type === "H") {
      const tops = [p0.price, p2.price, p4.price];
      const spread = (Math.max(...tops) - Math.min(...tops)) / Math.min(...tops);
      const troughs = pctGap(p1.price, p3.price);
      const depth = (Math.min(...tops) - Math.max(p1.price, p3.price)) / Math.min(...tops);
      if (spread > tolerance * 1.2 || troughs > swingGap || depth < minDepth) return null;
      if (closesAfter(candles, p4.i, lastIdx).hi > Math.max(...tops) * (1 + tolerance)) return null;
      const neck = Math.max(p1.price, p3.price);
      const confirmed = lastClose < neck && lastIdx > p4.i;
      const target = neck - (Math.min(...tops) - neck);
      if (confirmed && lastClose <= target) return null;
      return {
        name: "Triple Top", direction: "bearish",
        state: confirmed ? "confirmed" : "forming",
        confidence: +clamp(0.55 + 0.3 * (1 - spread / (tolerance * 1.2)), 0, 0.97).toFixed(2),
        neckline: neck,
        target,
        points: w.map((q) => ({ i: q.i, t: q.t, price: q.price, type: q.type })),
        detail: `3 tops within ${(spread * 100).toFixed(1)}% · troughs ${(troughs * 100).toFixed(1)}% apart`,
        startIndex: p0.i, endIndex: p4.i,
      };
    }

    if (p0.type === "L" && p1.type === "H" && p2.type === "L" && p3.type === "H" && p4.type === "L") {
      const bots = [p0.price, p2.price, p4.price];
      const spread = (Math.max(...bots) - Math.min(...bots)) / Math.min(...bots);
      const peaks = pctGap(p1.price, p3.price);
      const depth = (Math.min(p1.price, p3.price) - Math.max(...bots)) / Math.max(...bots);
      if (spread > tolerance * 1.2 || peaks > swingGap || depth < minDepth) return null;
      if (closesAfter(candles, p4.i, lastIdx).lo < Math.min(...bots) * (1 - tolerance)) return null;
      const neck = Math.min(p1.price, p3.price);
      const confirmed = lastClose > neck && lastIdx > p4.i;
      const target = neck + (neck - Math.max(...bots));
      if (confirmed && lastClose >= target) return null;
      return {
        name: "Triple Bottom", direction: "bullish",
        state: confirmed ? "confirmed" : "forming",
        confidence: +clamp(0.55 + 0.3 * (1 - spread / (tolerance * 1.2)), 0, 0.97).toFixed(2),
        neckline: neck,
        target,
        points: w.map((q) => ({ i: q.i, t: q.t, price: q.price, type: q.type })),
        detail: `3 bottoms within ${(spread * 100).toFixed(1)}% · peaks ${(peaks * 100).toFixed(1)}% apart`,
        startIndex: p0.i, endIndex: p4.i,
      };
    }
    return null;
  }

  /** H L H L H → bearish head & shoulders; L H L H L → inverse. */
  function hnsPattern(w, candles, lastClose, lastIdx, minDepth, symTol) {
    if (!w || w.length !== 5) return null;
    const [p0, p1, p2, p3, p4] = w;

    if (p0.type === "H" && p1.type === "L" && p2.type === "H" && p3.type === "L" && p4.type === "H") {
      const head = p2.price;
      if (!(head > p0.price && head > p4.price)) return null;
      const prominence = (head - Math.max(p0.price, p4.price)) / head;
      const shoulderSym = pctGap(p0.price, p4.price);
      const neck = (p1.price + p3.price) / 2;
      const neckFlat = pctGap(p1.price, p3.price);
      if (prominence < minDepth || shoulderSym > symTol || neckFlat > symTol) return null;
      if (closesAfter(candles, p4.i, lastIdx).hi > head) return null; // a close above the head kills it
      const confirmed = lastClose < neck && lastIdx > p4.i;
      const target = neck - (head - neck);
      if (confirmed && lastClose <= target) return null;
      return {
        name: "Head & Shoulders", direction: "bearish",
        state: confirmed ? "confirmed" : "forming",
        confidence: +clamp(0.55 + 0.25 * (1 - shoulderSym / symTol) + 0.12 * clamp(prominence / (minDepth * 2), 0, 1), 0, 0.97).toFixed(2),
        neckline: neck,
        target,
        points: w.map((x) => ({ i: x.i, t: x.t, price: x.price, type: x.type })),
        detail: `head ${(prominence * 100).toFixed(1)}% above shoulders · neckline ±${(neckFlat * 100).toFixed(1)}%`,
        startIndex: p0.i, endIndex: p4.i,
      };
    }

    if (p0.type === "L" && p1.type === "H" && p2.type === "L" && p3.type === "H" && p4.type === "L") {
      const head = p2.price;
      if (!(head < p0.price && head < p4.price)) return null;
      const prominence = (Math.min(p0.price, p4.price) - head) / head;
      const shoulderSym = pctGap(p0.price, p4.price);
      const neck = (p1.price + p3.price) / 2;
      const neckFlat = pctGap(p1.price, p3.price);
      if (prominence < minDepth || shoulderSym > symTol || neckFlat > symTol) return null;
      if (closesAfter(candles, p4.i, lastIdx).lo < head) return null; // a close below the head kills it
      const confirmed = lastClose > neck && lastIdx > p4.i;
      const target = neck + (neck - head);
      if (confirmed && lastClose >= target) return null;
      return {
        name: "Inverse Head & Shoulders", direction: "bullish",
        state: confirmed ? "confirmed" : "forming",
        confidence: +clamp(0.55 + 0.25 * (1 - shoulderSym / symTol) + 0.12 * clamp(prominence / (minDepth * 2), 0, 1), 0, 0.97).toFixed(2),
        neckline: neck,
        target,
        points: w.map((x) => ({ i: x.i, t: x.t, price: x.price, type: x.type })),
        detail: `head ${(prominence * 100).toFixed(1)}% below shoulders · neckline ±${(neckFlat * 100).toFixed(1)}%`,
        startIndex: p0.i, endIndex: p4.i,
      };
    }
    return null;
  }

  function trianglePattern(seg, candles, lastIdx, zz) {
    if (!seg || seg.length < 5) return null;
    const highs = seg.filter((p) => p.type === "H");
    const lows = seg.filter((p) => p.type === "L");
    if (highs.length < 3 || lows.length < 3) return null;

    const mPrice = candles[lastIdx].c;
    const fh = ols(highs.map((p) => p.i), highs.map((p) => p.price));
    const fl = ols(lows.map((p) => p.i), lows.map((p) => p.price));
    if (fh.r2 < 0.55 || fl.r2 < 0.55) return null;

    const ph = (fh.slope / mPrice) * 100; // % per bar
    const pl = (fl.slope / mPrice) * 100;
    if (Math.abs(ph) > 3 || Math.abs(pl) > 3) return null; // that is a trend, not a triangle
    // "Flat" = the line drifts less than ~60% of one zigzag swing across the
    // whole pattern. (The old per-bar threshold mixed a fraction with %/bar
    // and let a line climbing 0.6%/bar count as flat.)
    const spanBars = Math.max(1, lastIdx - seg[0].i);
    const hFlat = Math.abs(ph) * spanBars / 100 < zz * 0.6;
    const lFlat = Math.abs(pl) * spanBars / 100 < zz * 0.6;

    const w0 = (fh.intercept + fh.slope * highs[0].i) - (fl.intercept + fl.slope * lows[0].i);
    const w1 = (fh.intercept + fh.slope * lastIdx) - (fl.intercept + fl.slope * lastIdx);
    if (!(w1 > 0) || !(w1 < w0 * 0.9)) return null; // must be converging

    let name = null, direction = "neutral";
    if (hFlat && pl > 0) { name = "Ascending Triangle"; direction = "bullish"; }
    else if (lFlat && ph < 0) { name = "Descending Triangle"; direction = "bearish"; }
    else if (ph < 0 && pl > 0) { name = "Symmetrical Triangle"; direction = "neutral"; }
    else if (ph > 0 && pl > 0 && pl > ph * 1.5) { name = "Rising Wedge"; direction = "bearish"; }
    else if (ph < 0 && pl < 0 && ph < pl * 1.5) { name = "Falling Wedge"; direction = "bullish"; }
    if (!name) return null;
    // A wedge is two lines sloping the same way, so a gently narrowing trend
    // channel passes the triangle test above. Ask for real convergence.
    if (name.endsWith("Wedge") && (!(w1 < w0 * 0.65) || fh.r2 < 0.7 || fl.r2 < 0.7)) return null;

    const apexX = (fl.intercept - fh.intercept) / (fh.slope - fl.slope);
    const barsToApex = Math.round(apexX - lastIdx);
    const span = seg[seg.length - 1].i - seg[0].i;
    if (!Number.isFinite(apexX) || barsToApex < Math.max(3, span * 0.1) || barsToApex > span * 3) return null;

    const conf = +clamp(0.45 + 0.3 * ((fh.r2 + fl.r2) / 2) + 0.15 * (1 - w1 / w0), 0, 0.92).toFixed(2);
    const upper = (i) => fh.intercept + fh.slope * i;
    const lower = (i) => fl.intercept + fl.slope * i;
    const brokeUp = candles[lastIdx].c > upper(lastIdx);
    const brokeDown = candles[lastIdx].c < lower(lastIdx);
    // A break against the shape is a failed pattern, not a confirmation.
    if ((direction === "bullish" && brokeDown) || (direction === "bearish" && brokeUp)) return null;
    const broke = brokeUp || brokeDown;

    return {
      name, direction,
      state: broke ? "confirmed" : "forming",
      confidence: conf,
      neckline: null,
      target: null,
      points: seg.map((p) => ({ i: p.i, t: p.t, price: p.price, type: p.type })),
      detail: `upper ${ph >= 0 ? "+" : ""}${ph.toFixed(2)}%/bar · lower ${pl >= 0 ? "+" : ""}${pl.toFixed(2)}%/bar · apex in ~${barsToApex} bars`,
      lines: [
        { from: highs[0].i, to: lastIdx, slope: fh.slope, intercept: fh.intercept },
        { from: lows[0].i, to: lastIdx, slope: fl.slope, intercept: fl.intercept },
      ],
      startIndex: seg[0].i, endIndex: seg[seg.length - 1].i,
    };
  }

  /**
   * @param {Array<{t:number,o:number,h:number,l:number,c:number}>} candles oldest→newest
   * @param {object} [opts]
   * @param {string} [opts.timeframeLabel=""]  stamped onto every result
   * @param {number} [opts.minConfidence=0.55]
   * @param {number} [opts.minBars=8]          minimum pattern width, in bars
   * @param {number} [opts.maxAge]             bars after the right edge before a pattern is stale
   *                                            (default ~12% of the window, capped at 30)
   * @param {number} [opts.barSec]             bar length in seconds; when given, a still-forming
   *                                            last candle is ignored (live use)
   * @param {number} [opts.now]                epoch seconds for that check (default: now)
   */
  function detectPatterns(candles, opts = {}) {
    if (!Array.isArray(candles) || candles.length < 20) return [];

    // Judge only closed bars. A still-forming candle makes "confirmed" and the
    // break volume flip back and forth until it closes. Dropping it from the
    // end keeps every index valid for the caller's full array.
    if (opts.barSec) {
      const now = opts.now ?? Date.now() / 1000;
      const last = candles[candles.length - 1];
      if (last && last.t + opts.barSec > now) candles = candles.slice(0, -1);
      if (candles.length < 20) return [];
    }

    const {
      timeframeLabel = "",
      minConfidence = 0.55,
      maxPatterns = 3,
      minBars = 8,
    } = opts;

    const vol = barVolPct(candles) || 0.5;
    const zz = opts.zigzagPct ?? clamp((vol * 5) / 100, 0.012, 0.06);
    const tolerance = opts.tolerance ?? clamp(zz * 0.35, 0.005, 0.015);
    const minDepth = opts.minDepth ?? clamp(zz * 0.7, 0.008, 0.035);
    // swing-equality limits scale with the timeframe's volatility too: 4% is
    // loose on 15M and tight on 1D, so a fixed number is wrong on both.
    const swingGap = clamp(zz * 1.5, 0.015, 0.05);
    const symTol = clamp(zz * 2, 0.02, 0.07);

    const pv = pivots(candles, zz);
    if (pv.length < 3) return [];

    const lastIdx = candles.length - 1;
    const lastClose = candles[lastIdx].c;
    // A pattern that completed 25 daily bars ago is history, not a setup.
    const maxAge = opts.maxAge ?? Math.min(30, Math.max(8, Math.round(candles.length * 0.12)));
    const scan = pv.slice(-10);
    const found = [];

    // Median bar volume across the window: the yardstick for "was there
    // participation?" A shape on 0.4x average volume is noise, not a setup.
    const vols = [];
    for (const c of candles) if (c.v > 0) vols.push(c.v);
    const vAvg = vols.length >= 5 ? median(vols) : 0;

    const push = (p) => {
      if (!p) return;
      if (lastIdx - (p.endIndex ?? 0) > maxAge) return;
      if ((p.endIndex ?? 0) - (p.startIndex ?? 0) < minBars) return;
      if (p.state === "forming") p.confidence = +(p.confidence * 0.9).toFixed(2);

      // ---- volume confirmation ----
      p.volume = { avg: vAvg, pivots: 0, break: null, thin: false };
      if (vAvg > 0) {
        // Median, not mean: one listing-day volume spike would otherwise
        // drag a whole triangle up to 7x "participation".
        const ratios = p.points.map((q) => (candles[q.i]?.v || 0) / vAvg);
        p.volume.pivots = +median(ratios).toFixed(2);

        if (p.state === "confirmed") {
          // the bar that actually closed through the neckline (or the last bar
          // for triangles, which have no single neckline)
          let at = lastIdx;
          if (p.neckline != null) {
            for (let i = (p.endIndex ?? 0) + 1; i <= lastIdx; i++) {
              const c = candles[i].c;
              const broke = p.direction === "bearish" ? c < p.neckline
                : p.direction === "bullish" ? c > p.neckline : false;
              if (broke) { at = i; break; }
            }
          }
          p.volume.break = +((candles[at]?.v || 0) / vAvg).toFixed(2);
          p.volume.thin = p.volume.break < 0.8;
        }

        // Participation is centred on 1.0 so volume can move the score both
        // ways: quiet pivots discount the shape, heavy pivots confirm it (cap
        // +10%). A confirmed break on thin volume is penalised again.
        let mult = clamp(0.6 + 0.5 * p.volume.pivots, 0.85, 1.1);
        if (p.volume.thin) mult *= 0.85 + 0.15 * clamp(p.volume.break, 0, 1);
        p.confidence = +clamp(p.confidence * mult, 0, 0.97).toFixed(2);
      }

      p.barsAgo = lastIdx - (p.endIndex ?? 0);
      p.timeframe = timeframeLabel;
      if (p.confidence >= minConfidence) found.push(p);
    };

    for (let i = 0; i + 3 <= scan.length; i++) {
      push(doublePattern(scan.slice(i, i + 3), candles, lastClose, lastIdx, tolerance, minDepth));
    }
    for (let i = 0; i + 5 <= scan.length; i++) {
      const w = scan.slice(i, i + 5);
      push(triplePattern(w, candles, lastClose, lastIdx, tolerance, minDepth, swingGap));
      push(hnsPattern(w, candles, lastClose, lastIdx, minDepth, symTol));
    }
    // Triangles usually span 5-7 swings; forcing all 10 to fit missed most of
    // them. Try the recent 6..10 pivots and keep the cleanest fit.
    let tri = null;
    for (let k = 6; k <= scan.length; k++) {
      const t = trianglePattern(scan.slice(-k), candles, lastIdx, zz);
      if (t && (!tri || t.confidence > tri.confidence)) tri = t;
    }
    push(tri);

    found.sort((a, b) => b.confidence - a.confidence);

    const kept = [];
    const span = (p) => (p.endIndex ?? 0) - (p.startIndex ?? 0);
    const overlaps = (a, b) => {
      const i0 = Math.max(a.startIndex, b.startIndex);
      const i1 = Math.min(a.endIndex, b.endIndex);
      return i1 - i0 > 0 && i1 - i0 >= Math.min(span(a), span(b)) * 0.5;
    };

    for (const p of found) {
      // a bullish and a bearish read on the same swing cannot both be true
      const opposite = kept.some((k) =>
        k.direction !== "neutral" && p.direction !== "neutral" &&
        k.direction !== p.direction && overlaps(k, p));
      if (opposite) continue;

      const same = kept.findIndex((k) => k.direction === p.direction && overlaps(k, p));
      if (same >= 0) {
        // prefer the more specific shape (triple over double) when comparable
        const k = kept[same];
        if (p.points.length > k.points.length && p.confidence >= k.confidence - 0.25) {
          kept[same] = p;
        }
        continue;
      }
      kept.push(p);
    }

    kept.sort((a, b) => b.confidence - a.confidence);
    return kept.slice(0, maxPatterns);
  }

  return { detectPatterns, pivots, barVolPct };
});
