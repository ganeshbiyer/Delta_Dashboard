# Delta India — Perpetuals dashboard (sparkline trend demo)

A single-file, dependency-free demo of the "one bulk request + WebSocket" pattern:
a 250-row market table where every row has a 24-hour trend sparkline, and the whole
table costs **one** upstream API call per minute.

```bash
# either just double-click index.html, or:
python3 -m http.server 8099
#   http://localhost:8099
#   detail panel deep link:  http://localhost:8099/?sym=BTCUSD
```

## Folder layout

```
delta-dashboard/
├── index.html              page markup + inlined base rates (open this)
├── run.sh                  local server: ./run.sh [port]   (default 8099)
├── package.json            npm run start | backtest | backtest:advanced | inline | check
├── css/styles.css          all styles
├── js/
│   ├── app.js              dashboard logic (table, WS, drawer, charts, scanner, alerts, news)
│   ├── patterns.js         chart-pattern detector (classic script, also used by backtests)
│   ├── trend.js            full trend module (ES module, for reuse in other apps)
│   └── theme.js            light / dark toggle (🌙 / ☀️ in the top bar, saved per browser)
├── backtest/
│   ├── backtest.mjs        pattern base rates  -> data/baserates.json
│   └── backtest-advanced.mjs  costs/stops/regime -> data/baserates-advanced.json
├── data/baserates.json     latest backtest output
├── tools/inline-baserates.mjs  copies data/baserates.json into index.html
└── docs/
    ├── screenshots/        patterns-tab.png, pattern-chart-view.png
    └── history/opencode-session.json   original build conversation
```

No build step, no npm install, no API key (all endpoints are public market data).

`index.html` works from `file://` as well as over HTTP. `js/app.js` carries a compact copy of
the trend scorer and loads `js/patterns.js` with a plain `<script>` tag (classic scripts
load fine from `file://`; ES modules do not, which is why the page imports nothing).
`js/trend.js` is the full trend module to import into your own app.

## What it actually calls

| Purpose | Endpoint | Frequency |
| --- | --- | --- |
| Trend for every row | `GET /v2/history/sparklines` | 1× per 60 s |
| Symbol metadata / tags | `GET /v2/products?contract_types=perpetual_futures&states=live` | 1× per load |
| Volume, OI, funding, 24h Δ | `GET /v2/tickers?contract_types=perpetual_futures` | 1× per load |
| Live price for all rows | `wss://public-socket.india.delta.exchange` → `ticker` | 1 socket, ~5 s |
| Detail chart + patterns (on click only) | `GET /v2/history/candles` (returns **newest-first**, sort it) | 3× per symbol (15M/1H/1D), cached 60 s |
| Background pattern scan | same candles endpoint, `noCache` | 3× per symbol, ~550 ms apart, then 4 min idle |
| Order book | bulk `/v2/tickers` + WS `ticker.q` | free — no extra request |
| Funding, basis, OI change, BTC beta | `products` + `tickers` + `sparklines` already loaded | free — no extra request |

`/v2/history/sparklines` returns 24 points at 1-hour steps (a 24 h window) for ~1,266
symbols in a single ~300 KB response. **It ignores its `symbols` parameter**, so the
demo filters to perpetual futures client-side.

## Performance choices in this file

- **One bulk call, not N.** No per-row candle requests.
- **DOM built once.** Rows are created once and only text nodes / `d` attributes are
  patched on each tick — no `innerHTML` re-render, no framework diffing 250 rows.
- **Sparks are a single SVG `<path>`** (line + area), 24 points, `non-scaling-stroke`.
- **One WebSocket** with all 250 symbols; ticks are routed by symbol to just the
  affected row.
- **`Intl.NumberFormat` instances are cached**, so no formatter is constructed per
  cell per tick.
- Rows filtered out of the current view skip DOM work entirely.
- The background scanner runs beside the table, never in front of it: the first
  rows paint from the three bulk calls before the first candle request goes out.
- Live values only *replace the last sparkline point*, so the trend tip follows price
  without refetching anything.

## For production (server-side cache)

The browser calling Delta directly is fine for a demo (CORS is `*`), but in production
put `/api/sparklines` behind your server with a 60 s in-memory cache and
`Cache-Control: s-maxage=60`, so every user shares one upstream request:

```
Delta ──1 req/60s──► server cache (stale-while-revalidate) ──► all clients
```

Then send the WS updates down from your own backend if you don't want clients
touching the exchange socket, or let each client hold one socket as this demo does
(250 symbols on one connection is light).

Notes / limits
- OHLC candles cost **3 weight** per call against a 20,000 / 5 min quota; sparklines
  and tickers are cheap, so the bulk pattern stays far from the limit.
- Max 2,000 candles per `/history/candles` response — page backwards for longer ranges.
- Delta's CDN returns 403 for requests without a `User-Agent`.
- Tables much larger than ~300 rows should virtualize (render only visible rows).
- A full scanner sweep is ~2,250 weight; with the 4 min cooldown that is roughly
  1,700 weight per 5 min, well inside the 20,000 quota.

## Programmatic patterns — `patterns.js`

Clicking a row opens a panel that scans **15M, 1H and 1D** candles for classic
shapes and labels each hit with the timeframe it came from:

```
Double Bottom        1H    FORMING    ▲ 66%
bottoms 0.37% apart · peak 2.9% high · ended 2 bars ago
```

It is a classic script (`<script src="js/patterns.js">`), so it still works from
`file://`, and it has no dependencies:

```js
const pats = ChartPatterns.detectPatterns(candles, { timeframeLabel: "1H" });
// candles: [{ t, o, h, l, c }] oldest → newest
// [{ name, direction, state, confidence, timeframe, barsAgo,
//    neckline, target, points, lines, detail }]
```

Method:

1. **ZigZag swing pivots**, threshold scaled to that timeframe's own bar
   volatility — a 2% "equal top" is noise on 15M and unreachable on 1D.
2. **Sliding pivot window** over the last 10 pivots, so a pattern is still
   reported after the neckline break adds a pivot (the classic bug where a
   H&S disappears exactly when it confirms).
3. Shapes: double / triple top and bottom, head & shoulders and inverse,
   ascending / descending / symmetrical triangle, rising / falling wedge.
4. **Stale patterns are dropped** (default: older than ~12% of the window,
   max 30 bars) — a daily top that broke a month ago is history, not a setup.

5. **Volume confirmation** — candles already carry `volume`, so every result
   also reports `p.volume = { avg, pivots, break, thin }`:
   - `pivots` is the **median** volume at the pattern's turning points, as a
     multiple of the window's median bar volume (median, so one listing-day
     spike cannot make a quiet triangle look busy).
   - `break` is the volume on the bar that closed through the neckline
     (the last bar for triangles), and `thin` is true below 0.8×.
   - The score is multiplied by `clamp(0.6 + 0.5·pivots, 0.85, 1.1)` — quiet
     pivots discount the shape, heavy pivots confirm it (capped at +10%) — and
     a confirmed break on thin volume is penalised again. So volume can move
     quality both ways, which is what "confirmation" should mean.

Reading the output:

- `confidence` is **pattern cleanliness plus volume** (how equal the extremes
  are, how straight the trendlines fit, whether participation showed up), not
  a win rate. The UI calls it "quality".
- `state` is `forming` (neckline intact) or `confirmed` (neckline broken).
  Forming patterns get a ×0.9 confidence penalty.
- Only one bullish and one bearish read per swing is kept; overlapping
  duplicates collapse to the more specific shape (triple over double).
- Detection is heuristic geometry, **not a prediction**.

The panel also shows a confluence line — `Bullish confluence · 3 of 3
timeframes agree`, `Bearish signal on 1H only · 1 of 3 timeframes`, or
`Mixed timeframes`. Chart markers (pivot circles, dashed neckline, triangle
trendlines) are drawn only on the timeframe they belong to; if the pattern is
on another timeframe, the panel links to that chart.

Click the small sidebar chart (or the ⤢ button next to the timeframe tabs) to
open a full-size **candlestick** chart of the same symbol and timeframe, with
price/time axes, the same pattern overlay, and a hover readout of
date · O · H · L · C · bar change. The timeframe tabs inside it are the same
state as the drawer's, and `Esc` closes in order: alerts panel, then the big
chart, then the drawer.

## Background scanner + Patterns tab

The drawer scans on demand; the **scanner** does the same thing for every symbol,
in the background, so you can see the whole market's patterns without opening
250 panels.

- Starts ~0.8 s after boot (the table paints first), then walks symbols in
  24-hour-turnover order with a 550 ms gap: 3 candle calls per symbol, 9 weight.
  A 250-symbol sweep is ~2.5 min and ~2,250 weight, then it idles 4 min.
- Sweeps bypass the drawer cache (`candlesFor(sym, tf, true)`), so scanning can
  never evict the candles the open chart is using.
- Pauses while the tab is hidden; resumes where it left off.
- Progress is the `scan 37/250` readout in the top bar.

Each scanned row gets a chip: arrow + timeframe of its strongest read
(`▲15M` bullish, `▼1D` bearish, `◆` neutral), dashed border when `forming`,
solid when `confirmed`. The tooltip carries quality and the measured history.

The **Patterns** tab filters the table to symbols with at least one hit and
sorts by `timeframe weight × quality` (1D outranks 15M at equal quality). Leaving
the tab restores the liquidity sort rather than leaving you on a sort that no
longer means anything. The tab label carries the current hit count.

## Alerts on state change

Hit **☆** in the drawer header to watch a symbol (★ = watched, kept in
`localStorage`). An alert fires when a **confirmed** pattern appears on a watched
symbol — not on every sweep, and not for `forming` ones.

- Deduped on `symbol|resolution|pattern|firstPivotCandleTime`. Keying on the
  first pivot's candle time is what stops a sliding window from re-alerting the
  same pattern as it ages.
- Watching **seeds** the dedupe set with what is already confirmed, so watching
  is not itself an alert. If the scanner has not reached that symbol yet, the
  seed happens on its first scan instead — otherwise the pending flag would
  swallow every later alert too.
- The bell shows unread count; the panel keeps the last 50, and clicking one
  opens that symbol. In-app toasts always fire; desktop notifications are
  opt-in from the panel (permission requested on click only).

## Order-book imbalance

Resting size, not traded size, from data already on hand: bulk
`/v2/tickers` gives `quotes.bid_size` / `quotes.ask_size`, and the socket's
`ticker.q` refreshes it for free.

`imb = (bid_size − ask_size) / (bid_size + ask_size)`, shown as `+62%` with a
bar, and as a percentage in the drawer next to the spread in basis points.

The WS array is `q = [best_ask, ask_size, best_bid, bid_size, _]` — **ask
first**. That is easy to read backwards and silently inverts the imbalance; it
was verified against the named bulk fields on quiet symbols, where the sizes
match exactly.

When the book is clearly one-sided (|imb| ≥ 15%) *against* the strongest
pattern, the drawer says so in one line. It is repainted with every tick, so it
never disagrees with the tile above it, and it is phrased as a caution — resting
size is not a forecast.

## Crypto-native metrics

Five perp-specific reads, all computed from data the page already has. No extra
request, no extra socket.

**Funding APR.** `funding_rate` is quoted **in percent per funding interval**,
and Delta India runs 1h, 4h and 8h intervals side by side. Comparing raw rates
across them is meaningless, so the table annualises:

```
APR % = funding_rate × (365 × 86400 / rate_exchange_interval)
```

An 8h perp at 0.005% is ~5.5%/yr; a 4h perp at the same 0.005% is ~11%/yr. The
tooltip keeps the raw per-interval rate and the settlement countdown, computed
from the same interval (settlements land on UTC multiples of it).

We deliberately do **not** use `product.annualized_funding`. It ships as a
fraction on 49 products and a percent on 201 (`0.1095` vs `10.95`), and it does
not track the current rate — one product showed `+175%` there against `−627%`
annualised from its live funding. Two numbers that disagree are worse than one
that can be explained.

**Basis.** `mark_basis` from the bulk tickers call is `mark/spot − 1`; the
socket's `m` (mark) and top-level `sp` (spot index) keep it live. Shown in basis
points, with contango/backwardation named explicitly.

**OI Δ 6h.** `oi_change_usd_6h` is already in the bulk response, and the socket's
`oi` array is `[oi_contracts, oi_change_usd_6h]` — verified against the bulk
field to the cent. The table column is read against the 24h price move, because
the quadrant is the signal, not the OI change alone:

| Price 24h | OI 6h | Read |
| --- | --- | --- |
| up | up | new longs |
| up | down | short covering |
| down | up | new shorts |
| down | down | long exit |

**BTC beta and correlation.** Hourly returns from the sparkline points already in
memory, paired by timestamp (a missing bucket drops the pair instead of shifting
the series). β = cov(coin, BTC) / var(BTC); ρ is the correlation. 24 hourly
points is a short window — it describes the last day, not a stable relationship.

**Listing age.** `product.launch_time` drives the `new` chip (< 30 days) and the
drawer's "Listed" tile. Pattern geometry on a 17-day-old perp is not comparable
to a three-year-old one, and the tokenised-equity perps also have closed-hours
gaps.

The top card row gets a second row of four regime medians: funding APR (and how
many perps have longs paying), net OI change over 6h, median basis, and median
BTC β with the least-correlated liquid symbol.

## Measured base rates — `backtest.mjs`

The "history" line on every pattern card is not a model. It is measured:

```
HISTORY  35% follow vs 37% baseline  −1pp · median −0.8% over 10 bars · n=648
```

`node backtest/backtest.mjs 250` replays the detector over 250 perps × 15M / 1H / 1D.
At every bar `i` it runs `detectPatterns(candles.slice(0, i + 1))` — exactly
what the dashboard would have shown at that moment — then records the
close-to-close return over the next **10 bars** (2h / 10h / 10d), signed by the
pattern's direction. Re-fires of the same shape inside the horizon are counted
once, so a pattern that stays detected for 20 bars contributes one sample.

The output (`data/baserates.json`) has three levels of specificity, and the UI uses
the most specific bucket with `n ≥ 12`, falling back down:

| Key | Example | Used when |
| --- | --- | --- |
| `buckets` | `1h\|Double Bottom\|confirmed` | exact timeframe + shape + state |
| `byName` | `1h\|Double Bottom` | states pooled (card says `forming + confirmed`) |
| `byShape` | `Double Bottom` | timeframes pooled (card says `all timeframes`) |

The comparison that matters is **follow-through vs baseline**, not
follow-through alone. In this sample the market drifted down: only 36.5% of
random 10-hour windows rose, so a bearish shape scoring 64% follow-through is
doing nothing at all. Each bucket therefore carries a direction-matched
`baseline` and an `edge` in percentage points. The measured result is
deliberately unflattering:

- Most shapes land within ±5pp of the baseline — i.e. **no measurable edge**.
- Run-to-run stability matters more than any one number. Between the
  15 Nov 2026 and 16 Dec 2026 runs, 15M descending triangles went from +13pp
  to −17pp (old detector), so a single month's edge is not evidence.
- Held up in both runs: daily double bottoms (+17pp → +26pp, n≈116) and daily
  triple bottoms (+16pp → +17pp, n≈67) — small, correlated samples.
- Consistently *against* the shape: head & shoulders on 15M (≈ −20pp) and 1D
  (≈ −16pp), and daily double tops (≈ −12pp). In this market those "bearish"
  shapes mostly preceded bounces.

### Fades

A shape is tagged **fade** when its backtest bucket (timeframe + shape +
state) has edge ≤ −10pp on n ≥ 30: historically the move went the other way.
Fades are hidden on the Patterns page by default (toggle "Show fades"), never
drive the row badge, and never fire alerts. Where they do show, they carry an
orange FADE chip. The list comes from `data/baserates.json`, so re-running the
backtest updates it; thresholds live in `FADE` in `js/app.js`.

### Detector changes (16 Dec 2026)

- **Closed candles only** in the live page (`barSec` option): the still-forming
  bar no longer decides `confirmed` or break volume, so states stop flipping
  mid-bar and alerts stop firing on wicks that later close back inside.
- **Invalidation uses every close since the last pivot**, not just the latest
  one (a double top whose price closed above the tops and fell back is dead).
  Confirmed patterns that already reached their measured target are dropped.
- Trough / shoulder equality limits now **scale with timeframe volatility**
  (were fixed 4% / 6%, loose on 15M, tight on 1D).
- Triangles: "flat" is measured as total drift over the pattern (the old
  per-bar threshold mixed units and let rising lines count as flat, which
  mislabelled many descending triangles); a break **against** the shape is a
  failed pattern, not a confirmation; the fit tries the last 6–10 pivots
  instead of forcing all 10. Wedges must converge clearly (width −35%, R² ≥ 0.7).
- Patterns page repaints only when the set of patterns changes, at most every
  10 s and never under the mouse; the progress line updates on its own.

Caveats (also written into the JSON): no costs, slippage, funding or stops;
symbols are correlated, so treat `n` as an upper bound on independent
evidence; tokenized-equity perps (e.g. `ORCLBUSD`) have gaps during the
underlying's closed hours, which weakens intraday patterns.

Regenerate after changing the detector; `npm run backtest` reruns it and
re-inlines the JSON into the `<script id="baserates" type="application/json">`
block in `index.html` (or run `node tools/inline-baserates.mjs` yourself):

```bash
node backtest/backtest.mjs 250
```

The page works without that block — it just shows no history line.

## Advanced backtesting — `backtest-advanced.mjs`

Enhanced replay with realistic costs, risk controls, and regime splitting:

```bash
# Basic (same as backtest.mjs but with configurable fees/slippage)
node backtest/backtest-advanced.mjs 250 --fee-bps 5 --slip-bps 3

# With funding costs (longs pay when rate > 0)
node backtest/backtest-advanced.mjs 250 --funding

# With stop-loss / take-profit (as % of entry)
node backtest/backtest-advanced.mjs 250 --stop-pct 3 --tp-pct 5

# Split by market regime (ADX > 25 = trend, else range)
node backtest/backtest-advanced.mjs 250 --regime

# Only count signals where pivot volume > median bar volume
node backtest/backtest-advanced.mjs 250 --vol-filter

# Bootstrap 95% confidence intervals on net edge (1000 resamples)
node backtest/backtest-advanced.mjs 250 --bootstrap 1000

# Combine options
node backtest/backtest-advanced.mjs 250 --fee-bps 5 --slip-bps 3 --funding --stop-pct 2 --tp-pct 4 --regime --vol-filter --bootstrap 1000 --seed 42
```

**Output** → `data/baserates-advanced.json` (or `--out custom.json`)

**Added metrics per bucket:**
- `netFollow` / `netEdge` — after fees, slippage, funding, stops
- `expectancy` — R-multiple (avg net return / std dev of net returns)
- `winRate`, `avgWin`, `avgLoss`, `profitFactor`
- `maxDD` — worst drawdown within horizon
- `ci` — bootstrap confidence interval on mean net return
- `regimeBuckets` — same metrics split by `trend` / `range` (if `--regime`)

**Typical finding:** Most patterns that show +5pp gross edge turn negative after 8–10 bps round-trip cost. Descending triangles on 15M often survive; falling wedges on 1D usually don't.

The page works without that block — it just shows no history line.

Cost: opening the drawer is **3 candle calls** (one per timeframe, 9 weight),
cached 60 s. Switching timeframe afterwards is free. The table still makes no
per-row requests.

## Programmatic trend — `trend.js`

Turns a sparkline (or any `[time, close]` series) into numbers, not pixels:

```js
import { analyzeTrend } from "./js/trend.js";

const r = analyzeTrend(sparklines.BTCUSD, { intervalSec: 3600 });
// {
//   ok: true, n: 23, spanHours: 22, changePct: -4.04,
//   slopePctPerHour: -0.171, slopePctPerDay: -4.11,
//   r2: 0.821, tstat: -9.83, score: -0.997,
//   stepVolPct: 0.525, noiseRatio: 7.18,
//   maxDrawdownPct: -4.56, upStepPct: 41,
//   label: "strong_down"
// }
```

How it works:

1. **Drop the in-progress bucket** (the newest point is a partial candle, biased toward the last tick).
2. **OLS on log price vs time** → slope in %/hour, scale-free so a $0.001 coin and BTC are comparable.
3. **R²** says how straight the path was; **noiseRatio** = total fitted move ÷ typical 1-step move
   says whether the drift is bigger than the chop.
4. **score = tanh(t-stat / 3)**, bounded to −1…+1, `label` thresholds at ±0.25 / ±0.6.

Caveats that matter in production:

- The window is fixed at ~24 h and **rolls**. A trend can flip because the oldest point dropped
  out, not because price moved. Use `analyzeTrend` on candles for longer horizons.
- The OLS t-stat is **not** a real significance test — residuals of a price level are strongly
  autocorrelated, so t = 10 is nowhere near a 10-sigma result. Treat `score` as a ranking
  signal, not a probability.
- 24 closes only. No volume, no wicks → no ATR / volume confirmation. Fetch
  `/history/candles` for that.
- Add hysteresis before acting on it (e.g. require `strong_up` on 2 consecutive evaluations).
