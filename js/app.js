(() => {
  "use strict";

  // Surface failures instead of hanging on "connecting…" forever.
  const fail = (msg) => {
    const b = document.getElementById("banner");
    if (!b) return;
    b.style.display = "block";
    b.textContent = msg;
    const f = document.getElementById("feed");
    if (f && f.textContent === "connecting…") f.textContent = "offline";
    document.getElementById("dot")?.classList.add("off");
  };
  addEventListener("error", (e) => fail("Page error: " + (e.message || e.error)));
  addEventListener("unhandledrejection", (e) => fail("Request failed: " + (e.reason?.message || e.reason)));

  const BASE = "https://api.india.delta.exchange";
  const WS = "wss://public-socket.india.delta.exchange";
  const H = { "User-Agent": "delta-dashboard-demo" };

  const fmt = (() => {
    const c = {};
    return (n) => {
      if (!isFinite(n)) return "—";
      const a = Math.abs(n);
      const d = a >= 1000 ? 2 : a >= 1 ? 2 : a >= 0.01 ? 4 : 6;
      const k = d + (a >= 1000000 ? "M" : "");
      if (!c[k]) c[k] = new Intl.NumberFormat("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
      return c[k].format(n);
    };
  })();
  const money = (n) => {
    if (!isFinite(n) || n === 0) return "—";
    const a = Math.abs(n);
    if (a >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (a >= 1e6) return "$" + (n / 1e6).toFixed(1) + "M";
    if (a >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
    return "$" + n.toFixed(0);
  };
  const pct = (n) => (n >= 0 ? "+" : "") + n.toFixed(2) + "%";
  const num = (n) => {
    if (!isFinite(n)) return "—";
    const a = Math.abs(n);
    if (a >= 1e9) return (n / 1e9).toFixed(1) + "B";
    if (a >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (a >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(Math.round(n));
  };
  const signed = (n, d = 1) => (n >= 0 ? "+" : "−") + Math.abs(n).toFixed(d);

  const median = (xs) => {
    const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
    if (!v.length) return null;
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  };

  // funding_rate is quoted in percent per funding interval (0.0054 = 0.0054%).
  // Annualising it here keeps every product comparable: 4h perps pay 6× a day,
  // 8h perps 3×, and the raw rate hides that.
  const aprOf = (rate, ivSec) => {
    if (!Number.isFinite(rate) || !ivSec) return null;
    const apr = rate * ((365 * 86400) / ivSec);
    return Math.abs(apr) > 5000 ? null : apr;
  };

  const ageText = (ms) => {
    if (!ms) return "—";
    const d = (Date.now() - ms) / 864e5;
    return d < 1 ? Math.round(d * 24) + "h" : d < 60 ? Math.round(d) + "d" : (d / 365).toFixed(1) + "y";
  };

  // settlements land on UTC multiples of the product's funding interval
  // (8h, 4h or 1h — all three exist on Delta India).
  const nextFunding = (ivSec) => {
    const iv = ivSec || 28800;
    return (Math.floor(Date.now() / 1000 / iv) + 1) * iv * 1000;
  };
  const untilText = (ms) => {
    const s = Math.max(0, Math.round((ms - Date.now()) / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h ? `${h}h ${String(m).padStart(2, "0")}m` : m ? `${m}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
  };

  // Compact trend scorer, inlined so this file opens from file:// too.
  // trend.js holds the full version (noiseRatio, drawdown, t-stat, etc).
  function analyzeTrend(points, { intervalSec = 3600, minPoints = 8 } = {}) {
    const p = (points || [])
      .filter((pt) => Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && pt[1] > 0)
      .sort((a, b) => a[0] - b[0]);
    // ignore the still-forming bucket
    if (p.length > 2 && Date.now() / 1000 - p[p.length - 1][0] < intervalSec * 0.9) p.pop();
    const n = p.length;
    if (n < minPoints) return { ok: false, n, label: "unknown" };
    const t0 = p[0][0];
    const xs = p.map((pt) => (pt[0] - t0) / 3600);
    const ys = p.map((pt) => Math.log(pt[1]));
    const mx = xs.reduce((a, v) => a + v, 0) / n;
    const my = ys.reduce((a, v) => a + v, 0) / n;
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - mx, dy = ys[i] - my;
      sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
    }
    const slope = sxx ? sxy / sxx : 0;
    const a0 = my - slope * mx;
    let ssr = 0;
    for (let i = 0; i < n; i++) ssr += (ys[i] - (a0 + slope * xs[i])) ** 2;
    const r2 = syy ? Math.max(0, 1 - ssr / syy) : 0;
    const se = n > 2 && sxx ? Math.sqrt(ssr / (n - 2) / sxx) : Infinity;
    const score = Math.max(-1, Math.min(1, Math.tanh((se ? slope / se : 0) / 3)));
    const label =
      score >= 0.6 ? "strong_up" : score >= 0.25 ? "up"
      : score <= -0.6 ? "strong_down" : score <= -0.25 ? "down" : "flat";
    return {
      ok: true, n, r2, score, label,
      slopePctPerHour: Math.expm1(slope) * 100,
      changePct: (p[n - 1][1] / p[0][1] - 1) * 100,
    };
  }

  /* ---------------- data ---------------- */
  const S = { rows: [], by: new Map(), filter: "all", q: "", sort: { key: "vol", dir: -1 }, sel: null };

  function sparkPath(pts, w, h, pad = 2, lo, hi) {
    let min = lo, max = hi;
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      min = Infinity; max = -Infinity;
      for (const p of pts) { if (p[1] < min) min = p[1]; if (p[1] > max) max = p[1]; }
    }
    const span = max - min || 1, n = pts.length;
    let line = "", area = "";
    for (let i = 0; i < n; i++) {
      const x = n === 1 ? w / 2 : (i / (n - 1)) * w;
      const y = pad + (h - pad * 2) * (1 - (pts[i][1] - min) / span);
      const cmd = i ? "L" : "M";
      line += cmd + x.toFixed(1) + " " + y.toFixed(2);
      area += cmd + x.toFixed(1) + " " + y.toFixed(2);
    }
    return { line, area: area + `L${w} ${h}L0 ${h}Z` };
  }

  const rowSVG = (pts, up) =>
    `<svg viewBox="0 0 120 30" preserveAspectRatio="none" style="color:${up ? "var(--up)" : "var(--down)"}">
      <path class="a" fill="currentColor" fill-opacity=".07" stroke="none"></path>
      <path class="l" fill="none" stroke="currentColor" stroke-width="1.4" vector-effect="non-scaling-stroke"
            stroke-linejoin="round" stroke-linecap="round"></path>
    </svg>`;

  function row(s) {
    const el = document.createElement("div");
    el.className = "row";
    el.dataset.sym = s.sym;
    el.innerHTML =
      `<div class="rank num"></div>` +
      `<div><div class="sym">${s.sym}</div><div class="sub"><span class="tag">${s.tag || "perp"}</span>` +
        (s.launch && Date.now() - s.launch < 30 * 864e5 ? `<span class="newtag" title="listed ${ageText(s.launch)} ago — patterns are unreliable on a short history">new</span>` : "") +
        `<span class="pbadge"></span></div></div>` +
      `<div class="cell-r price num"></div>` +      `<div class="cell-r"><span class="pill"></span></div>` +
      `<div class="spark">${rowSVG(s.pts, true)}</div>` +
      `<div class="cell-r book col-book"><span class="bnum"></span><span class="bbar"><i></i></span></div>` +
      `<div class="cell-r pos col-pos"></div>` +
      `<div class="muted col-vol"></div>` +
      `<div class="muted col-oi"></div>` +
      `<div class="fund col-fund"></div>`;
    s.el = el;
    s.$price = el.querySelector(".price");
    s.$pill = el.querySelector(".pill");
    s.$line = el.querySelector(".spark .l");
    s.$area = el.querySelector(".spark .a");
    s.$vol = el.querySelector(".col-vol");
    s.$oi = el.querySelector(".col-oi");
    s.$fund = el.querySelector(".col-fund");
    s.$rank = el.querySelector(".rank");
    s.$spark = el.querySelector(".spark svg");
    s.$badge = el.querySelector(".pbadge");
    s.$bnum = el.querySelector(".bnum");
    s.$bbar = el.querySelector(".bbar i");
    s.$pos = el.querySelector(".pos");
    paint(s);
    paintBadge(s);
    el.addEventListener("click", () => openDrawer(s));
    return el;
  }

  function paint(s) {
    const up = s.chg >= 0;
    s.$price.textContent = fmt(s.price);
    const p = s.$pill;
    p.className = "pill " + (up ? "up" : "down");
    p.textContent = pct(s.chg);
    s.$price.classList.toggle("up", up);
    s.$price.classList.toggle("down", !up);
    s.$spark.style.color = up ? "var(--up)" : "var(--down)";
    const d = sparkPath(s.pts, 120, 30, 3);
    s.$line.setAttribute("d", d.line);
    s.$area.setAttribute("d", d.area);
    s.$vol.textContent = money(s.vol);
    s.$oi.textContent = money(s.oi);
    // Funding as an annualised rate, so 4h and 8h perps are comparable. The
    // tooltip keeps the raw per-interval rate and the settlement countdown.
    const apr = s.apr;
    s.$fund.textContent = apr == null ? "—" : signed(apr) + "%";
    s.$fund.className = "fund col-fund " + (apr == null ? "muted" : apr >= 0 ? "up" : "down");
    s.$fund.title =
      `funding ${s.fund >= 0 ? "+" : "−"}${Math.abs(s.fund).toFixed(4)}% per ${s.fundIv / 3600}h` +
      ` · next in ${untilText(nextFunding(s.fundIv))}`;
    // Heat map: background intensity scales with how extreme the APR is.
    // A perp where longs pay 100%/yr is a different regime from one at 10%/yr.
    if (apr != null && Math.abs(apr) > 0.5) {
      const t = Math.min(1, Math.abs(apr) / 120); // 120% APR = full intensity
      s.$fund.style.background = apr >= 0
        ? `rgba(34,197,94,${0.06 + t * 0.34})`
        : `rgba(240,82,77,${0.06 + t * 0.34})`;
      s.$fund.style.boxShadow = `inset 0 0 0 1px ${apr >= 0 ? "rgba(34,197,94,0.3)" : "rgba(240,82,77,0.3)"}`;
    } else {
      s.$fund.style.background = "";
      s.$fund.style.boxShadow = "";
    }

    // OI change over 6h, read against the 24h price move: the four quadrants
    // mean different things and none of them is a forecast on its own.
    const oi6 = s.oi6;
    if (oi6 == null) {
      s.$pos.textContent = "—";
      s.$pos.className = "pos col-pos muted";
      s.$pos.title = "no open-interest change in the ticker response";
    } else {
      const quad = s.chg >= 0
        ? (oi6 >= 0 ? "new longs" : "short covering")
        : (oi6 >= 0 ? "new shorts" : "long exit");
      const cls = quad === "new longs" ? "up" : quad === "new shorts" ? "down" : "warn";
      s.$pos.textContent = (oi6 >= 0 ? "+" : "−") + money(Math.abs(oi6));
      s.$pos.className = "pos col-pos " + cls;
      s.$pos.title = `${quad} · open interest ${oi6 >= 0 ? "up" : "down"} ${money(Math.abs(oi6))} over 6h` +
        ` · price ${pct(s.chg)} over 24h`;
    }

    // order-book imbalance: (bid size − ask size) / total, from the bulk
    // tickers call and the WS ticker `q` array. Free — no extra request.
    const has = s.imb != null;
    s.$bnum.textContent = has ? (s.imb > 0 ? "+" : "") + Math.round(s.imb * 100) + "%" : "—";
    s.$bnum.className = "bnum " + (has ? (s.imb >= 0 ? "up" : "down") : "muted");
    s.$bbar.style.width = (has ? ((s.imb + 1) / 2) * 100 : 50).toFixed(0) + "%";
    s.$bnum.title = s.$bbar.title = has
      ? `resting bid ${num(s.bid)} vs ask ${num(s.ask)} contracts · spread ${s.spreadBps == null ? "—" : s.spreadBps.toFixed(1) + " bps"}`
      : "no quotes in the bulk ticker response";
  }

  function recalc(s) {
    const first = s.pts[0][1];
    s.price = s.pts[s.pts.length - 1][1];
    s.chg = first ? (s.price / first - 1) * 100 : 0;
  }

  /**
   * BTC beta and correlation from the hourly sparkline points already in
   * memory — no extra request. Returns are aligned by timestamp, so a symbol
   * with a missing bucket is dropped from the pair rather than shifted.
   */
  function computeBeta() {
    const btc = S.by.get("BTCUSD");
    if (!btc) return;
    const rets = (pts) => {
      const m = new Map();
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1][1], b = pts[i][1];
        if (a > 0 && b > 0) m.set(pts[i][0], b / a - 1);
      }
      return m;
    };
    const br = rets(btc.pts);
    for (const s of S.rows) {
      if (s === btc) { s.beta = 1; s.corr = 1; continue; }
      const sr = rets(s.pts);
      const xs = [], ys = [];
      for (const [t, v] of sr) if (br.has(t)) { xs.push(v); ys.push(br.get(t)); }
      const n = xs.length;
      if (n < 12) { s.beta = null; s.corr = null; continue; }
      const mx = xs.reduce((a, v) => a + v, 0) / n;
      const my = ys.reduce((a, v) => a + v, 0) / n;
      let cov = 0, vx = 0, vy = 0;
      for (let i = 0; i < n; i++) {
        const dx = xs[i] - mx, dy = ys[i] - my;
        cov += dx * dy; vx += dx * dx; vy += dy * dy;
      }
      s.corr = vx && vy ? cov / Math.sqrt(vx * vy) : null;
      s.beta = vx ? cov / vx : null;
    }
  }

  const listEl = document.getElementById("list");

  function visible() {
    const q = S.q.trim().toUpperCase();
    let r = S.rows.filter((s) => {
      if (q && !s.sym.includes(q)) return false;
      if (S.filter === "up") return s.chg >= 0;
      if (S.filter === "down") return s.chg < 0;
      return true;
    });
    // Most active: top 100 by 24h volume, regardless of gain/loss direction.
    if (S.filter === "active") {
      r = r.slice().sort((a, b) => (b.vol || 0) - (a.vol || 0)).slice(0, 100);
    }
    const { key, dir } = S.sort;
    // nulls (no quote yet, not scanned yet) sort to the bottom either way
    r.sort((a, b) => {
      const av = a[key] ?? -Infinity, bv = b[key] ?? -Infinity;
      return av > bv ? dir : av < bv ? -dir : 0;
    });
    return r;
  }

  let rafOrder = 0;
  function reorder() {
    cancelAnimationFrame(rafOrder);
    rafOrder = requestAnimationFrame(() => {
      const rows = visible();
      const frag = document.createDocumentFragment();
      rows.forEach((s, i) => { s.$rank.textContent = i + 1; frag.appendChild(s.el); });
      listEl.appendChild(frag);
      for (const s of S.rows) if (!rows.includes(s)) s.el.remove();
      if (!rows.length) {
        if (!document.getElementById("empty")) {
          const e = document.createElement("div");
          e.id = "empty"; e.className = "empty";
          e.textContent = "No markets match this filter.";
          listEl.appendChild(e);
        }
      } else document.getElementById("empty")?.remove();
    });
  }

  function stats() {
    const rows = S.rows;
    const up = rows.filter((s) => s.chg >= 0).length;
    const vol = rows.reduce((a, s) => a + (s.vol || 0), 0);
    document.getElementById("s-markets").textContent = rows.length;
    document.getElementById("s-breadth").innerHTML =
      `<span class="up">${up}</span> <span style="color:var(--dot)">/</span> <span class="down">${rows.length - up}</span>`;
    document.getElementById("s-breadth-sub").textContent =
      ((up / rows.length) * 100).toFixed(0) + "% of markets green";
    document.getElementById("s-vol").textContent = money(vol);
    const top = rows.reduce((a, b) => (b.chg > a.chg ? b : a), rows[0] || { chg: 0 });
    document.getElementById("s-top").textContent = pct(top.chg);
    document.getElementById("s-top").className = "v num " + (top.chg >= 0 ? "up" : "down");
    document.getElementById("s-top-sub").textContent = top.sym + (top.tag ? " · " + top.tag : "");

    // --- crypto-specific regime row ---
    const aprs = rows.map((s) => s.apr);
    const medApr = median(aprs);
    const aprN = aprs.filter(Number.isFinite).length;
    const pay = aprs.filter((v) => Number.isFinite(v) && v > 0).length;
    const fEl = document.getElementById("s-fund");
    fEl.textContent = medApr == null ? "—" : signed(medApr) + "%";
    fEl.className = "v num " + (medApr == null ? "" : medApr >= 0 ? "up" : "down");
    document.getElementById("s-fund-sub").textContent = aprN
      ? `${Math.round((pay / aprN) * 100)}% of perps have longs paying`
      : "current rate, annualised";

    const oi6s = rows.map((s) => s.oi6).filter(Number.isFinite);
    const oi6sum = oi6s.reduce((a, v) => a + v, 0);
    const oi6up = oi6s.filter((v) => v > 0).length;
    const oEl = document.getElementById("s-oi6");
    oEl.textContent = oi6s.length ? (oi6sum >= 0 ? "+" : "−") + money(Math.abs(oi6sum)) : "—";
    oEl.className = "v num " + (oi6s.length ? (oi6sum >= 0 ? "up" : "down") : "");
    document.getElementById("s-oi6-sub").textContent = oi6s.length
      ? `${Math.round((oi6up / oi6s.length) * 100)}% of perps rising`
      : "net across perps";

    const bs = rows.map((s) => s.basis).filter(Number.isFinite);
    const medB = median(bs);
    const bEl = document.getElementById("s-basis");
    bEl.textContent = medB == null ? "—" : signed(medB * 1e4) + " bps";
    bEl.className = "v num " + (medB == null ? "" : medB >= 0 ? "up" : "down");
    document.getElementById("s-basis-sub").textContent = bs.length
      ? `${bs.filter((v) => v > 0).length} of ${bs.length} in contango`
      : "mark vs spot";

    const others = rows.filter((s) => s.sym !== "BTCUSD" && s.beta != null && s.corr != null);
    const medBeta = median(others.map((s) => s.beta));
    const bta = document.getElementById("s-beta");
    bta.textContent = medBeta == null ? "—" : signed(medBeta, 2);
    bta.className = "v num " + (medBeta == null ? "" : medBeta >= 1 ? "up" : "down");
    const loose = others.filter((s) => (s.vol || 0) > 0).sort((a, b) => Math.abs(a.corr) - Math.abs(b.corr))[0];
    document.getElementById("s-beta-sub").textContent = loose
      ? `least tied: ${loose.sym} ρ ${loose.corr.toFixed(2)}`
      : "24h hourly returns";
  }

  async function getJSON(path) {
    const r = await fetch(BASE + path, { headers: H });
    if (!r.ok) throw new Error(path + " → " + r.status);
    return r.json();
  }

  async function boot() {
    try {
      const [prod, tick, spark] = await Promise.all([
        getJSON("/v2/products?contract_types=perpetual_futures&states=live"),
        getJSON("/v2/tickers?contract_types=perpetual_futures"),
        getJSON("/v2/history/sparklines"),
      ]);

      const tmap = new Map(tick.result.map((t) => [t.symbol, t]));
      const keep = new Set(prod.result.filter((p) => p.state === "live").map((p) => p.symbol));
      const tagOf = new Map(prod.result.map((p) => [p.symbol, (p.product_specs?.tags || [])[0] || p.top_tag || "perp"]));
      const prodOf = new Map(prod.result.map((p) => [p.symbol, p]));

      for (const [sym, pts] of Object.entries(spark.result)) {
        if (!keep.has(sym) || !pts || pts.length < 2) continue;
        const t = tmap.get(sym) || {};
        const p = prodOf.get(sym) || {};
        const q = t.quotes || {};
        const bid = parseFloat(q.bid_size) || 0;
        const ask = parseFloat(q.ask_size) || 0;
        const bb = parseFloat(q.best_bid) || 0;
        const ba = parseFloat(q.best_ask) || 0;
        const fund = parseFloat(t.funding_rate) || 0;
        const fundIv = +(p.product_specs?.rate_exchange_interval) || 28800;
        const launch = p.launch_time ? Date.parse(p.launch_time) : null;
        const s = {
          sym, pts: pts.map((p) => [p[0], p[1]]),
          price: null,
          tag: tagOf.get(sym),
          vol: t.turnover_usd || 0,
          oi: parseFloat(t.oi_value_usd) || 0,
          fund, fundIv,
          apr: aprOf(fund, fundIv),
          launch,
          basis: Number.isFinite(+t.mark_basis) ? +t.mark_basis : null,
          oi6: Number.isFinite(+t.oi_change_usd_6h) ? +t.oi_change_usd_6h : null,
          mark: parseFloat(t.mark_price) || null,
          spot: parseFloat(t.spot_price) || null,
          chg24: parseFloat(t.ltp_change_24h) || 0,
          bid, ask,
          imb: bid + ask > 0 ? (bid - ask) / (bid + ask) : null,
          spreadBps: bb > 0 && ba > 0 ? ((ba - bb) / ((ba + bb) / 2)) * 1e4 : null,
          beta: null, corr: null,
          pat: null, patStrength: 0,
          el: null,
        };
        recalc(s);
        S.rows.push(s);
        S.by.set(sym, s);
      }
      computeBeta();
      // baseline sort: liquidity first
      S.sort = { key: "vol", dir: -1 };
      for (const s of S.rows) listEl.appendChild(row(s));
      reorder(); stats(); markSort();
      document.getElementById("s-markets-sub").textContent =
        S.rows.length + " live perpetual futures";
      startFeed();
      startScanner();

      const want = new URLSearchParams(location.search).get("sym");
      if (want) { const s = S.by.get(want.toUpperCase()); if (s) openDrawer(s); }
    } catch (e) {
      const hint = location.protocol === "file:"
        ? " If this is a network problem, try serving the folder instead: python3 -m http.server 8099"
        : " Check your network/VPN or an ad-blocker, then reload.";
      fail("Could not load market data: " + e.message + "." + hint);
    }
  }

  /* ---------------- live feed (one socket) ---------------- */
  let ws, retry = 0;
  function startFeed() {
    const syms = S.rows.map((s) => s.sym);
    ws = new WebSocket(WS);
    ws.onopen = () => {
      retry = 0;
      document.getElementById("dot").classList.add("on");
      document.getElementById("dot").classList.remove("off");
      document.getElementById("feed").textContent = "live · " + syms.length + " symbols";
      ws.send(JSON.stringify({ type: "subscribe", payload: { channels: [{ name: "ticker", symbols: syms }] } }));
    };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type !== "ticker") return;
      const d = m.d && m.d[0];
      if (!d) return;
      const s = S.by.get(d.s);
      if (!s) return;
      const ltp = d.ohlc ? d.ohlc[3] : null;      // 24h candle close = last traded price
      if (!ltp) return;
      const prev = s.pts[s.pts.length - 1][1];
      s.pts[s.pts.length - 1][1] = ltp;
      s.price = ltp; // live price, used by price alerts
      if (d.to) s.vol = d.to[0];
      // oi = [oi_contracts, oi_change_usd_6h] — verified against the bulk
      // field to the cent, so the positioning column is live for free.
      if (d.oi && d.oi[1] != null) s.oi6 = +d.oi[1];
      // m = mark, sp = spot index (top level) → basis without a new request
      const sp = +m.sp;
      if (d.m && sp > 0) { s.mark = +d.m; s.spot = sp; s.basis = s.mark / s.spot - 1; }

      // q = [best_ask, ask_size, best_bid, bid_size, _] — verified against the
      // named bulk-ticker fields on quiet symbols (sizes match exactly). Note
      // the ask comes first, which is easy to read backwards.
      if (d.q && d.q[1] != null && d.q[3] != null) {
        const askSize = +d.q[1], bidSize = +d.q[3];
        const ask = +d.q[0], bid = +d.q[2];
        if (bidSize + askSize > 0) {
          s.bid = bidSize; s.ask = askSize;
          s.imb = (bidSize - askSize) / (bidSize + askSize);
        }
        if (bid > 0 && ask > bid) s.spreadBps = ((ask - bid) / ((ask + bid) / 2)) * 1e4;
      }
      recalc(s);

      // flash the price cell only when it actually moved
      if (ltp !== prev && s.el) {
        s.$price.classList.remove("flash-up", "flash-down");
        void s.$price.offsetWidth;
        s.$price.classList.add(ltp > prev ? "flash-up" : "flash-down");
      }
      if (s.el && !s.el.isConnected) { /* filtered out, skip DOM work */ return; }
      paint(s);
      if (s === S.sel) paintDrawer(s);
      checkPriceAlerts();
    };
    ws.onclose = () => {
      document.getElementById("dot").classList.remove("on");
      document.getElementById("dot").classList.add("off");
      document.getElementById("feed").textContent = "reconnecting…";
      setTimeout(startFeed, Math.min(15000, 500 * 2 ** retry++));
    };
  }


  /* ---------------- background pattern scanner ---------------- */

  /**
   * The table never waits for this. A slow loop walks the symbols in
   * liquidity order, fetches the same 15M / 1H / 1D windows the drawer uses,
   * runs the detector, and badges the row. Then it waits and sweeps again.
   *
   * Cost: 3 candle calls per symbol (9 weight). At ~550ms per symbol a full
   * 250-symbol sweep takes ~2.5 min and ~2,250 weight, against a 20,000
   * weight / 5 min budget. It pauses when the tab is hidden.
   */
  const SCAN = {
    gap: 550,
    cooldown: 240_000,
    results: new Map(),   // sym → { at, pats: {res: []}, best, n }
    done: 0,
    total: 0,
    stop: false,
    started: false,
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const scanOrder = () => [...S.rows].sort((a, b) => (b.vol || 0) - (a.vol || 0));

  async function scanSymbol(s) {
    const pats = {}, keep = {};
    await Promise.all(TFS.map(async (t) => {
      try {
        const cs = await candlesFor(s.sym, t, true);
        // barSec: judge closed candles only, so "confirmed" can't flip mid-bar
        const found = ChartPatterns.detectPatterns(cs, { timeframeLabel: t.label, barSec: t.sec })
          .map((p) => ({ ...p, _t0: cs[p.startIndex]?.t || 0 }));
        pats[t.res] = found;
        // Pattern overlays carry indices into the exact array they were found
        // in, so the array has to be kept whole — slicing would shift every
        // pivot. Each window is already bounded by the span in candlesFor.
        if (found.length) keep[t.res] = cs;
      } catch { pats[t.res] = []; }
    }));
    applyScan(s.sym, pats, keep);
  }

  function applyScan(sym, pats, candles = {}) {
    const s = S.by.get(sym);
    if (!s) return;
    const all = [];
    for (const t of TFS) for (const p of pats[t.res] || []) {
      p.fade = isFade(t.res, p);
      if (!p.fade) all.push({ p, tf: t }); // the row badge shows only reads that have not backfired
    }
    all.sort((a, b) => b.tf.weight * b.p.confidence - a.tf.weight * a.p.confidence);

    SCAN.results.set(sym, { at: Date.now(), pats, candles, best: all[0] || null, n: all.length });
    s.pat = all[0] || null;
    s.patStrength = s.pat ? s.pat.tf.weight * s.pat.p.confidence : 0;
    paintBadge(s);
    paintScanStat(); // keeps the nav count and progress in step with the rows
    schedulePatternsRefresh();
    checkAlerts(sym, pats);
  }

  /** Small chip next to the symbol: direction + timeframe of the strongest read. */
  function paintBadge(s) {
    const b = s.$badge;
    if (!b) return;
    if (!s.pat) {
      b.className = "pbadge";
      b.textContent = "";
      b.title = "";
      return;
    }
    const { p, tf } = s.pat;
    const dir = p.direction === "bullish" ? "bull" : p.direction === "bearish" ? "bear" : "neutral";
    const arrow = p.direction === "bullish" ? "▲" : p.direction === "bearish" ? "▼" : "◆";
    b.className = `pbadge ${dir} ${p.state}`;
    b.textContent = arrow + tf.label;
    const br = baseRate(tf.res, p);
    b.title = `${p.name} · ${tf.label} · ${p.state} · ${Math.round(p.confidence * 100)}% quality` +
      (br && !br.thin
        ? `\nhistory ${Math.round(br.follow * 100)}% follow vs ${Math.round(br.baseline * 100)}% baseline (n=${br.n})`
        : "");
  }

  function paintScanStat() {
    const el = document.getElementById("scanstat");
    const hits = [...SCAN.results.values()].filter((r) => r.n > 0).length;
    el.textContent = SCAN.done < SCAN.total
      ? `scan ${SCAN.done}/${SCAN.total}`
      : `scan ${SCAN.results.size} · ${hits} pattern${hits === 1 ? "" : "s"}`;
    el.title = `${SCAN.results.size} symbols scanned · ${hits} with at least one pattern`;
    document.getElementById("pat-count").textContent = hits ? String(hits) : "";
  }

  async function startScanner() {
    if (SCAN.started || !globalThis.ChartPatterns) return;
    SCAN.started = true;
    await sleep(800); // let the table paint first
    while (!SCAN.stop) {
      const order = scanOrder();
      SCAN.total = order.length;
      SCAN.done = 0;
      paintScanStat();
      for (const s of order) {
        if (SCAN.stop) break;
        // don't burn requests on a background tab
        while (document.hidden && !SCAN.stop) await sleep(2000);
        if (SCAN.stop) break;
        await scanSymbol(s);
        SCAN.done++;
        if (SCAN.done % 5 === 0 || SCAN.done === SCAN.total) paintScanStat();
        await sleep(SCAN.gap);
      }
      paintScanStat();
      for (let w = 0; w < SCAN.cooldown && !SCAN.stop; w += 2000) await sleep(2000);
    }
  }

  /* ---------------- alerts (watchlist + state change) ---------------- */

  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  };
  const WATCH_KEY = "delta.watch";
  const ALERT_KEY = "delta.alerts";
  const FIRED_KEY = "delta.fired";

  const watch = new Set(LS.get(WATCH_KEY, []));
  let alerts = LS.get(ALERT_KEY, []);
  let fired = new Set(LS.get(FIRED_KEY, []));
  const pendingSeed = new Set(); // watched before its first scan
  let unread = 0;

  const when = (t) => new Date(t).toLocaleTimeString("en-GB", {
    hour: "2-digit", minute: "2-digit", timeZone: "UTC",
  }) + " UTC";

  function paintStar() {
    const b = document.getElementById("d-star");
    const on = !!(S.sel && watch.has(S.sel.sym));
    b.textContent = on ? "★" : "☆";
    b.classList.toggle("on", on);
    b.title = on ? "Watching — you'll be alerted when a pattern confirms" : "Watch this symbol for alerts";
  }

  function paintBell() {
    const n = document.getElementById("bell-count");
    n.textContent = unread > 9 ? "9+" : String(unread);
    n.classList.toggle("on", unread > 0);
    document.getElementById("bell").classList.toggle("on", unread > 0);
  }

  function paintAlerts() {
    const box = document.getElementById("alist");
    if (!alerts.length) {
      box.innerHTML = `<div class="aempty">No alerts yet.<br>
        Open a symbol and hit <b>☆</b> to watch it. You'll be told when a pattern
        on it changes to <b>confirmed</b> — not on every sweep.</div>`;
      return;
    }
    box.innerHTML = alerts.map((a) => `
      <div class="aitem" data-sym="${a.sym}" role="button" tabindex="0">
        <div class="when">${when(a.at)} · ${a.tf} · ${a.state}</div>
        <div class="what"><b>${a.sym}</b> ${a.name}</div>
        <div class="sub2">${a.quality}% quality${a.history ? " · " + a.history : ""}</div>
      </div>`).join("");
  }

  function showToast(a) {
    const box = document.getElementById("toast");
    const el = document.createElement("div");
    el.className = "t";
    el.innerHTML = `<b>${a.sym}</b> · ${a.tf} ${a.name} confirmed` +
      `<br><span class="mono">${a.quality}% quality${a.history ? " · " + a.history : ""}</span>`;
    box.appendChild(el);
    setTimeout(() => el.remove(), 7000);
  }

  function toastMsg(text) {
    const box = document.getElementById("toast");
    const el = document.createElement("div");
    el.className = "t";
    el.textContent = text;
    box.appendChild(el);
    setTimeout(() => el.remove(), 5000);
  }

  function pushAlert(a) {
    alerts.unshift(a);
    alerts = alerts.slice(0, 50);
    LS.set(ALERT_KEY, alerts);
    unread++;
    paintBell();
    paintAlerts();
    showToast(a);
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      try {
        new Notification(`${a.sym} ${a.tf} ${a.name}`, {
          body: `${a.quality}% quality${a.history ? " · " + a.history : ""}`,
          tag: `${a.sym}|${a.tf}|${a.name}|${a.at}`,
        });
      } catch {}
    }
  }

  // Price alerts: a watched symbol + a threshold. Fires when price crosses it.
  const PRICE_KEY = "delta.pricealerts.v1";
  let priceAlerts = LS.get(PRICE_KEY) || [];
  let lastPrice = new Map(); // sym → last seen price, for cross detection

  function setPriceAlert(sym, above, below) {
    priceAlerts = priceAlerts.filter((a) => a.sym !== sym);
    if (above != null || below != null) {
      priceAlerts.push({ sym, above, below, at: Date.now() });
    }
    LS.set(PRICE_KEY, priceAlerts);
    paintDrawer(S.sel);
    toastMsg(`${sym} price alert set`);
  }

  function checkPriceAlerts() {
    for (const a of priceAlerts) {
      const s = S.by.get(a.sym);
      if (!s || s.price == null) continue;
      const prev = lastPrice.get(a.sym);
      const cur = s.price;
      if (prev == null) { lastPrice.set(a.sym, cur); continue; }
      let fired = false;
      if (a.above != null && prev < a.above && cur >= a.above) fired = true;
      if (a.below != null && prev > a.below && cur <= a.below) fired = true;
      if (fired) {
        lastPrice.set(a.sym, cur);
        const dir = cur >= a.above ? "above" : "below";
        const dirUp = cur >= a.above;
        pushAlert({
          at: Date.now(),
          sym: a.sym,
          tf: "price",
          name: `crossed ${dir}`,
          state: "confirmed",
          quality: 100,
          history: `${money(cur)} ${dirUp ? "▲" : "▼"} threshold ${money(a.above ?? a.below)}`,
        });
      } else {
        lastPrice.set(a.sym, cur);
      }
    }
  }

  const firedKey = (sym, res, p) => `${sym}|${res}|${p.name}|${p._t0 || p.startIndex}`;

  /** Mark everything already confirmed as "seen", so watching is not itself an alert. */
  function seedFrom(sym, pats) {
    for (const res of Object.keys(pats || {})) {
      for (const p of pats[res] || []) {
        if (p.state === "confirmed") fired.add(firedKey(sym, res, p));
      }
    }
    LS.set(FIRED_KEY, [...fired]);
  }

  /**
   * Seed the dedupe set so watching a symbol doesn't alert on what already
   * exists. If the scanner hasn't reached the symbol yet there is nothing to
   * read, so mark it pending and seed from the first scan that returns it —
   * otherwise the pending flag would swallow every later alert too.
   */
  function seedFired(sym) {
    const r = SCAN.results.get(sym);
    if (!r) { pendingSeed.add(sym); return; }
    seedFrom(sym, r.pats);
  }

  function checkAlerts(sym, pats) {
    if (!watch.has(sym)) return;
    if (pendingSeed.has(sym)) {
      pendingSeed.delete(sym);
      seedFrom(sym, pats);
      return;
    }
    for (const t of TFS) {
      for (const p of pats[t.res] || []) {
        if (p.state !== "confirmed") continue;
        if (p.fade) continue; // no alert for a shape whose history says the opposite
        // keyed on the first pivot's candle time, so the same pattern cannot
        // alert twice as the window slides
        const key = firedKey(sym, t.res, p);
        if (fired.has(key)) continue;
        fired.add(key);
        if (fired.size > 600) fired = new Set([...fired].slice(-400));
        LS.set(FIRED_KEY, [...fired]);

        const br = baseRate(t.res, p);
        pushAlert({
          at: Date.now(),
          sym,
          tf: t.label,
          name: p.name,
          state: p.state,
          quality: Math.round(p.confidence * 100),
          history: br && !br.thin
            ? `history ${Math.round(br.follow * 100)}% vs ${Math.round(br.baseline * 100)}% base (n=${br.n})`
            : "",
        });
      }
    }
  }

  function toggleWatch(sym) {
    if (watch.has(sym)) {
      watch.delete(sym);
      pendingSeed.delete(sym);
    } else {
      watch.add(sym);
      seedFired(sym);
      toastMsg(`${sym} watched — alerts fire when a pattern confirms.`);
    }
    LS.set(WATCH_KEY, [...watch]);
    paintStar();
  }

  // News / Binance announcements
  let newsCache = null;
  let newsCacheAt = 0;
  const NEWS_TTL = 5 * 60 * 1000; // 5 min

  async function loadNews() {
    const list = document.getElementById("news-list");
    const countEl = document.getElementById("news-count");
    if (newsCache && Date.now() - newsCacheAt < NEWS_TTL) {
      renderNews(newsCache);
      return;
    }
    list.innerHTML = `<div class="aempty">Loading…</div>`;
    try {
      const r = await fetch(
        "https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=20",
        { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(10000) }
      );
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      if (data.code !== "000000") throw new Error(data.message || "API error");
      const articles = (data.data?.articles || []).filter((a) => a.releaseDate);
      newsCache = articles;
      newsCacheAt = Date.now();
      renderNews(articles);
    } catch (e) {
      list.innerHTML = `<div class="aempty">Failed to load announcements.<br>${e.message}</div>`;
    }
  }

  function renderNews(articles) {
    const list = document.getElementById("news-list");
    const countEl = document.getElementById("news-count");
    if (!articles.length) {
      list.innerHTML = `<div class="aempty">No announcements.</div>`;
      countEl.textContent = "";
      countEl.classList.remove("on");
      return;
    }
    // Tag heuristics from title
    const tag = (title) => {
      const t = title.toLowerCase();
      if (t.includes("delist")) return { txt: "Delisting", cls: "down" };
      if (t.includes("list") || t.includes("launch")) return { txt: "New listing", cls: "up" };
      if (t.includes("maintenance") || t.includes("upgrade")) return { txt: "Maintenance", cls: "warn" };
      if (t.includes("margin") || t.includes("leverage")) return { txt: "Margin", cls: "" };
      if (t.includes("futures") || t.includes("perp")) return { txt: "Futures", cls: "" };
      return { txt: "Announcement", cls: "" };
    };
    list.innerHTML = articles.slice(0, 15).map((a) => {
      const t = tag(a.title);
      const date = new Date(a.releaseDate).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
      return `<div class="nitem">
        <div class="ntitle">${a.title}</div>
        <div class="nmeta">
          <span class="ntag ${t.cls}">${t.txt}</span>
          <span>${date}</span>
        </div>
        ${a.url ? `<a class="nlink" href="${a.url}" target="_blank" rel="noopener">Read more →</a>` : ""}
      </div>`;
    }).join("");
    countEl.textContent = articles.length > 9 ? "9+" : String(articles.length);
    countEl.classList.toggle("on", articles.length > 0);
  }

  document.getElementById("d-star").addEventListener("click", () => {
    if (S.sel) toggleWatch(S.sel.sym);
  });

  // Price alert modal
  document.getElementById("d-alert").addEventListener("click", () => {
    if (!S.sel) return;
    const w = document.getElementById("pricewrap");
    const on = !w.classList.contains("on");
    w.classList.toggle("on", on);
    w.setAttribute("aria-hidden", String(!on));
    if (on) paintPriceAlerts();
  });

  function paintPriceAlerts() {
    const list = document.getElementById("pa-list");
    const sym = S.sel?.sym;
    const mine = priceAlerts.filter((a) => a.sym === sym);
    if (!mine.length) {
      list.innerHTML = `<div class="aempty">No price alerts for ${sym}.<br>Set one below.</div>`;
      return;
    }
    list.innerHTML = mine.map((a) => `
      <div class="pa-item">
        <span class="what">${a.above != null ? `above ${money(a.above)}` : ""}${a.below != null ? `below ${money(a.below)}` : ""}</span>
        <span class="dir ${a.above != null ? "above" : "below"}">${a.above != null ? "▲" : "▼"}</span>
        <button class="x" data-sym="${a.sym}" data-above="${a.above ?? ""}" data-below="${a.below ?? ""}" title="remove">✕</button>
      </div>`).join("");
    list.querySelectorAll(".x").forEach((b) => {
      b.addEventListener("click", () => {
        setPriceAlert(b.dataset.sym,
          b.dataset.above ? parseFloat(b.dataset.above) : null,
          b.dataset.below ? parseFloat(b.dataset.below) : null);
        paintPriceAlerts();
      });
    });
  }

  document.getElementById("pa-set").addEventListener("click", () => {
    if (!S.sel) return;
    const above = parseFloat(document.getElementById("pa-above").value);
    const below = parseFloat(document.getElementById("pa-below").value);
    setPriceAlert(S.sel.sym,
      Number.isFinite(above) ? above : null,
      Number.isFinite(below) ? below : null);
    document.getElementById("pa-above").value = "";
    document.getElementById("pa-below").value = "";
    paintPriceAlerts();
  });

  document.getElementById("pa-clear").addEventListener("click", () => {
    if (!S.sel) return;
    setPriceAlert(S.sel.sym, null, null);
    paintPriceAlerts();
  });

  document.addEventListener("click", (e) => {
    const w = document.getElementById("pricewrap");
    if (!w.classList.contains("on")) return;
    if (e.target.closest("#pricewrap") || e.target.closest("#d-alert")) return;
    w.classList.remove("on");
    w.setAttribute("aria-hidden", "true");
  });

  function closeAlerts() {
    document.getElementById("alertwrap").classList.remove("on");
    document.getElementById("alertwrap").setAttribute("aria-hidden", "true");
  }

  document.getElementById("bell").addEventListener("click", () => {
    const w = document.getElementById("alertwrap");
    const on = !w.classList.contains("on");
    w.classList.toggle("on", on);
    w.setAttribute("aria-hidden", String(!on));
    if (on) {
      unread = 0;
      paintBell();
      paintAlerts();
    }
  });

  // News drawer
  document.getElementById("news-btn").addEventListener("click", async () => {
    const w = document.getElementById("newswrap");
    const on = !w.classList.contains("on");
    w.classList.toggle("on", on);
    w.setAttribute("aria-hidden", String(!on));
    if (on) await loadNews();
  });

  document.addEventListener("click", (e) => {
    const w = document.getElementById("newswrap");
    if (!w.classList.contains("on")) return;
    if (e.target.closest("#newswrap") || e.target.closest("#news-btn")) return;
    w.classList.remove("on");
    w.setAttribute("aria-hidden", "true");
  });

  document.getElementById("alist").addEventListener("click", (e) => {
    const item = e.target.closest("[data-sym]");
    if (!item) return;
    const s = S.by.get(item.dataset.sym);
    closeAlerts();
    if (s) openDrawer(s);
  });

  document.getElementById("a-clear").addEventListener("click", () => {
    alerts = [];
    LS.set(ALERT_KEY, alerts);
    unread = 0;
    paintBell();
    paintAlerts();
  });

  document.getElementById("a-enable").addEventListener("click", async () => {
    if (typeof Notification === "undefined") {
      toastMsg("This browser has no Notification API — in-app alerts still work.");
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm === "granted") {
        document.getElementById("a-enable").textContent = "Desktop on";
        toastMsg("Desktop notifications enabled.");
      } else {
        toastMsg(`Desktop notifications ${perm}. In-app alerts still work.`);
      }
    } catch (e) {
      toastMsg("Could not request permission (" + e.message + "). In-app alerts still work.");
    }
  });

  document.addEventListener("click", (e) => {
    const w = document.getElementById("alertwrap");
    if (!w.classList.contains("on")) return;
    if (e.target.closest("#alertwrap") || e.target.closest("#bell")) return;
    closeAlerts();
  });

  paintBell();
  paintAlerts();

  /* ---------------- toolbar ---------------- */
  const qEl = document.getElementById("q");
  qEl.addEventListener("input", () => { S.q = qEl.value; reorder(); });
  document.querySelectorAll(".tab").forEach((t) =>
    t.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("on", x === t));
      S.filter = t.dataset.f;
      reorder();
    })
  );

  function markSort() {
    document.querySelectorAll(".thead > div").forEach((d) => {
      const on = d.dataset.sort === S.sort.key || (d.dataset.sort === "chg2" && S.sort.key === "chg");
      d.classList.toggle("sort-active", on);
      const c = d.querySelector(".caret");
      if (c) c.textContent = on ? (S.sort.dir === -1 ? "▼" : "▲") : "";
    });
  }
  document.querySelectorAll(".thead > div").forEach((d) =>
    d.addEventListener("click", () => {
      const k = d.dataset.sort === "chg2" ? "chg" : d.dataset.sort;
      S.sort = { key: k, dir: S.sort.key === k ? -S.sort.dir : -1 };
      reorder(); markSort();
    })
  );

  /* ---------------- drawer ---------------- */
  const drawer = document.getElementById("drawer");
  const scrim = document.getElementById("scrim");

  // One candle cache for every timeframe, 60s TTL. Opening a drawer costs three
  // candle calls in total; switching timeframe afterwards is free.
  const candleCache = new Map();
  const CANDLE_TTL = 60_000;
  const TFS = [
    { res: "15m", label: "15M", span: 2 * 86400, weight: 1, sec: 900 },
    { res: "1h", label: "1H", span: 7 * 86400, weight: 2, sec: 3600 },
    { res: "1d", label: "1D", span: 180 * 86400, weight: 3, sec: 86400 },
  ];
  S.res = "1h";

  async function candlesFor(sym, tf, noCache = false) {
    const key = sym + ":" + tf.res;
    const hit = noCache ? null : candleCache.get(key);
    if (hit && Date.now() - hit.at < CANDLE_TTL) return hit.candles;
    const end = Math.floor(Date.now() / 1000);
    const j = await getJSON(
      `/v2/history/candles?resolution=${tf.res}&symbol=${sym}&start=${end - tf.span}&end=${end}`
    );
    const candles = (j.result || [])
      .map((c) => ({ t: c.time, o: +c.open, h: +c.high, l: +c.low, c: +c.close, v: +(c.volume || 0) }))
      .sort((a, b) => a.t - b.t); // API returns newest-first
    if (!noCache) {
      if (candleCache.size > 90) candleCache.delete(candleCache.keys().next().value);
      candleCache.set(key, { at: Date.now(), candles });
    }
    return candles;
  }

  function closeDrawer() {
    closeBig();
    drawer.classList.remove("on"); scrim.classList.remove("on");
    drawer.setAttribute("aria-hidden", "true");
    S.sel?.el.classList.remove("sel");
    S.sel = null;
  }
  scrim.addEventListener("click", closeDrawer);
  document.getElementById("d-close").addEventListener("click", closeDrawer);
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const aw = document.getElementById("alertwrap");
    if (aw.classList.contains("on")) closeAlerts();
    else if (document.getElementById("bigwrap").classList.contains("on")) closeBig();
    else closeDrawer();
  });

  function paintDrawer(s) {
    const up = s.chg >= 0;
    document.getElementById("d-price").innerHTML =
      `<span class="${up ? "up" : "down"}">${fmt(s.price)}</span>` +
      ` <span class="${up ? "up" : "down"}">${pct(s.chg)}</span> · 24h`;
    document.getElementById("d-chg").innerHTML = `<span class="${up ? "up" : "down"}">${pct(s.chg)}</span>`;
    const t = analyzeTrend(s.pts, { intervalSec: 3600 });
    const el = document.getElementById("d-score");
    if (t.ok) {
      const cls = t.score >= 0 ? "up" : "down";
      el.innerHTML = `<span class="${cls}">${t.score >= 0 ? "+" : ""}${t.score.toFixed(2)}</span>` +
        ` <span class="muted" style="font-size:10px">${t.label.replace("_", " ")}</span>`;
    } else el.textContent = "—";

    paintLiquidationLadder(s);

    document.getElementById("d-oi").textContent = money(s.oi);

    const oi6 = document.getElementById("d-oi6");
    if (s.oi6 == null) {
      oi6.innerHTML = `<span class="muted">—</span>`;
      document.getElementById("d-oi6-sub").textContent = "";
    } else {
      const quad = s.chg >= 0
        ? (s.oi6 >= 0 ? "new longs" : "short covering")
        : (s.oi6 >= 0 ? "new shorts" : "long exit");
      oi6.innerHTML = `<span class="${s.oi6 >= 0 ? "up" : "down"}">${(s.oi6 >= 0 ? "+" : "−")}${money(Math.abs(s.oi6))}</span>`;
      document.getElementById("d-oi6-sub").textContent = quad;
    }

    const apr = s.apr;
    document.getElementById("d-fund").innerHTML =
      apr == null ? `<span class="muted">—</span>`
        : `<span class="${apr >= 0 ? "up" : "down"}">${signed(apr)}%</span>`;
    document.getElementById("d-fund-when").textContent =
      `${s.fund >= 0 ? "+" : "−"}${Math.abs(s.fund).toFixed(4)}% / ${s.fundIv / 3600}h · next in ${untilText(nextFunding(s.fundIv))}`;

    const basis = s.basis;
    document.getElementById("d-basis").innerHTML = basis == null
      ? `<span class="muted">—</span>`
      : `<span class="${basis >= 0 ? "up" : "down"}">${signed(basis * 1e4)} bps</span>`;
    document.getElementById("d-basis-sub").textContent = basis == null
      ? "no mark/spot in the ticker"
      : basis >= 0 ? "mark above spot (contango)" : "mark below spot (backwardation)";

    const beta = document.getElementById("d-beta");
    if (s.beta == null) {
      beta.innerHTML = `<span class="muted">—</span>`;
      document.getElementById("d-beta-sub").textContent = "not enough overlapping hours";
    } else {
      beta.textContent = signed(s.beta, 2);
      document.getElementById("d-beta-sub").textContent =
        s.corr == null ? "" : `ρ ${s.corr.toFixed(2)} vs BTC · 24h hourly`;
    }

    document.getElementById("d-listed").innerHTML = s.launch
      ? `<span class="${Date.now() - s.launch < 30 * 864e5 ? "warn" : ""}">${ageText(s.launch)}</span>`
      : `<span class="muted">—</span>`;
    document.getElementById("d-listed-sub").textContent = s.launch
      ? new Date(s.launch).toISOString().slice(0, 10) + (Date.now() - s.launch < 30 * 864e5 ? " · new listing" : "")
      : "";

    // Resting size, not traded size: how much is queued on each side right now.
    const bk = document.getElementById("d-book");
    if (s.imb == null) {
      bk.innerHTML = `<span class="muted">—</span>`;
      bk.title = "no quotes in the ticker response";
    } else {
      const w = Math.round(Math.abs(s.imb) * 100);
      bk.innerHTML = `<span class="${s.imb >= 0 ? "up" : "down"}">${w}% ${s.imb >= 0 ? "bid" : "ask"}</span>`;
      bk.title = `resting bid ${num(s.bid)} vs ask ${num(s.ask)} contracts`;
    }
    const sp = document.getElementById("d-spread");
    const okSpread = s.spreadBps != null && s.spreadBps >= 0;
    sp.innerHTML = okSpread
      ? `<span class="${s.spreadBps <= 2 ? "up" : s.spreadBps >= 8 ? "down" : ""}">${s.spreadBps.toFixed(1)} bps</span>`
      : `<span class="muted">—</span>`;
    sp.title = okSpread ? "best ask − best bid, in basis points" : "no clean two-sided quote in this snapshot";
    paintBookNote();
  }

  /**
   * Liquidation ladder: resting liquidity from the L2 order book, bucketed into
   * price bands around the mid. Heavy bids below price = support where longs get
   * liquidated if it breaks; heavy asks above = resistance where shorts get stopped.
   * Fetched on demand per symbol and cached alongside candles (60s).
   */
  const liqCache = new Map();
  const LIQ_TTL = 60_000;

  async function paintLiquidationLadder(s) {
    const bars = document.getElementById("liq-bars");
    const sub = document.getElementById("liq-sub");
    if (!bars) return;

    const hit = liqCache.get(s.sym);
    if (hit && Date.now() - hit.at < LIQ_TTL) {
      renderLadder(bars, sub, hit.data);
      return;
    }

    bars.innerHTML = `<div class="liq-empty">loading order book…</div>`;
    sub.textContent = "";
    try {
      const j = await getJSON(`/v2/l2orderbook/${s.sym}`);
      const r = j.result || {};
      const bids = (r.bids || []).map(([p, size]) => ({ p: +p, size: +size }));
      const asks = (r.asks || []).map(([p, size]) => ({ p: +p, size: +size }));
      const data = { bids, asks };
      liqCache.set(s.sym, { at: Date.now(), data });
      if (S.sel === s) renderLadder(bars, sub, data);
    } catch (e) {
      bars.innerHTML = `<div class="liq-empty">Order book unavailable</div>`;
      sub.textContent = "";
    }
  }

  function renderLadder(bars, sub, { bids, asks }) {
    if (!bids.length && !asks.length) {
      bars.innerHTML = `<div class="liq-empty">Empty order book</div>`;
      return;
    }
    const mid = bids.length && asks.length
      ? (bids[0].p + asks[0].p) / 2
      : (bids[0]?.p ?? asks[0]?.p);

    // Bucket into 10 bands: 5 below mid (bids), 5 above (asks)
    const all = [...bids, ...asks];
    const prices = all.map((x) => x.p);
    const lo = Math.min(...prices), hi = Math.max(...prices);
    const span = hi - lo || mid * 0.01;
    const N = 12;
    const bucketOf = (p) => Math.min(N - 1, Math.max(0, Math.floor(((p - lo) / span) * N)));
    const sums = new Array(N).fill(0);
    const side = new Array(N).fill("mid");
    for (const b of bids) { const k = bucketOf(b.p); sums[k] += b.size * b.p; if (b.p < mid) side[k] = "long"; }
    for (const a of asks) { const k = bucketOf(a.p); sums[k] += a.size * a.p; if (a.p > mid) side[k] = "short"; }

    const maxSum = Math.max(...sums, 1);
    const bucketW = span / N;
    bars.innerHTML = sums.map((sum, i) => {
      const bandLo = lo + i * bucketW;
      const h = sum > 0 ? Math.max(2, (sum / maxSum) * 72) : 0;
      const cls = side[i] === "long" ? "long" : side[i] === "short" ? "short" : "";
      return `<div class="liq-col" title="${money(bandLo)}–${money(bandLo + bucketW)} · ${money(sum)} notional">
        <div class="liq-bar ${cls}" style="height:${h}px"></div>
        ${i % 3 === 0 ? `<div class="liq-price">${money(bandLo)}</div>` : ""}
      </div>`;
    }).join("");

    const bidNotional = bids.reduce((a, b) => a + b.size * b.p, 0);
    const askNotional = asks.reduce((a, b) => a + b.size * b.p, 0);
    const ratio = bidNotional / (bidNotional + askNotional || 1);
    sub.textContent = `bids ${money(bidNotional)} · asks ${money(askNotional)} · ` +
      `${Math.round(ratio * 100)}% bid-heavy`;
  }

  async function openDrawer(s, res) {
    S.sel?.el.classList.remove("sel");
    S.sel = s;
    s.el.classList.add("sel");
    document.getElementById("d-sym").textContent = s.sym;
    paintDrawer(s);
    paintStar();
    drawer.classList.add("on"); scrim.classList.add("on");
    drawer.setAttribute("aria-hidden", "false");
    CH = null;
    document.getElementById("big-sym").textContent = s.sym;
    S.res = TFS.some((t) => t.res === res) ? res : "1h";
    syncResButtons();
    loadChart(s);
  }

  /** One timeframe for both charts; switching either button group moves both. */
  function setRes(res) {
    if (!TFS.some((t) => t.res === res) || res === S.res) return;
    S.res = res;
    syncResButtons();
    if (S.sel) loadChart(S.sel);
  }

  function syncResButtons() {
    document.querySelectorAll("#d-res button[data-r], #big-res button[data-r]").forEach((b) =>
      b.classList.toggle("on", b.dataset.r === S.res));
    const tf = TFS.find((t) => t.res === S.res);
    document.getElementById("big-sub").textContent =
      `${tf.label} · ${tf.res === "1d" ? "6M" : tf.res === "1h" ? "7D" : "2D"} · ` +
      `${CH && CH.res === S.res ? CH.candles.length : "…"} bars`;
  }

  document.querySelectorAll("#d-res button[data-r], #big-res button[data-r]").forEach((b) =>
    b.addEventListener("click", () => setRes(b.dataset.r))
  );

  /**
   * Draw the active timeframe, then scan all three for patterns and label each
   * with its timeframe. `S.res` is captured up front so a fast timeframe switch
   * cannot paint a stale chart over a newer one.
   */
  async function loadChart(s) {
    const res = S.res;
    const tf = TFS.find((t) => t.res === res) || TFS[1];
    const box = document.getElementById("d-pats");
    if (!globalThis.ChartPatterns) {
      box.innerHTML = `<div class="patnone">Pattern engine not loaded — <code>patterns.js</code>
        must sit next to <code>index.html</code>.</div>`;
      return;
    }
    box.innerHTML = `<div class="patnone">Scanning 15M · 1H · 1D for chart patterns…</div>`;

    let candles = null;
    try { candles = await candlesFor(s.sym, tf); } catch { candles = null; }
    if (S.sel !== s || S.res !== res) return;

    const results = await Promise.all(TFS.map(async (t) => {
      try {
        const cs = t.res === res && candles ? candles : await candlesFor(s.sym, t);
        const pats = ChartPatterns.detectPatterns(cs, { timeframeLabel: t.label, barSec: t.sec });
        for (const p of pats) p.fade = isFade(t.res, p);
        return { tf: t, pats };
      } catch { return { tf: t, pats: [] }; }
    }));
    if (S.sel !== s || S.res !== res) return;

    const mine = results.find((r) => r.tf.res === res);
    CH = {
      sym: s.sym, res,
      candles: candles || s.pts.map((p) => ({ t: p[0], o: p[1], h: p[1], l: p[1], c: p[1] })),
      pat: (mine && mine.pats[0]) || null,
      results,
    };
    paintCharts();
    renderPatterns(results);

    // Markers only line up with the candles of their own timeframe, so point the
    // user at the chart where the pattern can actually be seen.
    const other = results
      .filter((r) => r.tf.res !== res && r.pats.length)
      .sort((a, b) => b.tf.weight - a.tf.weight)[0];
    const hint = document.getElementById("d-chart-hint");
    if (other && !(mine && mine.pats.length)) {
      hint.innerHTML = `Pattern found on <b>${other.tf.label}</b> — ` +
        `<button class="linkbtn" data-goto="${other.tf.res}">show the ${other.tf.label} chart</button>`;
      hint.style.display = "block";
    } else {
      hint.style.display = "none";
    }
  }

  document.getElementById("d-chart-hint").addEventListener("click", (e) => {
    const go = e.target.closest("[data-goto]");
    if (!go) return;
    document.querySelector(`#d-res button[data-r="${go.dataset.goto}"]`)?.click();
  });

  const SHORT = {
    "Inverse Head & Shoulders": "Inv. H&S",
    "Head & Shoulders": "H&S",
    "Double Top": "Dbl Top",
    "Double Bottom": "Dbl Bottom",
    "Ascending Triangle": "Asc. Tri",
    "Descending Triangle": "Desc. Tri",
    "Symmetrical Triangle": "Sym. Tri",
  };
  const short = (name) => SHORT[name] || name;

  /* ---------------- measured base rates ---------------- */

  // Produced by backtest.mjs: for every pattern event in a 250-symbol replay,
  // the close-to-close return over the next 10 bars, signed by direction.
  const BASERATES = (() => {
    const el = document.getElementById("baserates");
    if (!el) return null;
    try { return JSON.parse(el.textContent); } catch { return null; }
  })();

  /**
   * Most specific bucket with enough samples, else the next one up:
   *   tf|name|state → tf|name → name
   * Returns null only when the file is missing.
   */
  function baseRate(tfRes, p) {
    if (!BASERATES) return null;
    const minN = BASERATES.minN || 12;
    const tries = [
      [BASERATES.buckets, `${tfRes}|${p.name}|${p.state}`, ""],
      [BASERATES.byName, `${tfRes}|${p.name}`, " · forming + confirmed"],
      [BASERATES.byShape, p.name, " · all timeframes"],
    ];
    let best = null;
    for (const [src, key, note] of tries) {
      const b = src && src[key];
      if (!b || !b.n) continue;
      if (!best || b.n > best.n) best = { ...b, note };
      if (b.n >= minN) return { ...b, note, horizon: BASERATES.horizon?.[tfRes] || 10 };
    }
    return best ? { ...best, horizon: BASERATES.horizon?.[tfRes] || 10, thin: true } : null;
  }

  /**
   * A "fade": the backtest says this shape, on this timeframe and state, was
   * followed by the opposite move often enough to matter (edge <= -10pp on at
   * least 30 samples). Data-driven: it follows data/baserates.json, so a
   * re-run backtest can add or clear fades with no code change.
   */
  const FADE = { edge: -0.10, minN: 30 };
  function isFade(tfRes, p) {
    const b = baseRate(tfRes, p);
    return !!(b && !b.thin && b.n >= FADE.minN && b.edge <= FADE.edge);
  }
  const fadeChip = (p) => (p.fade
    ? `<span class="fadechip" title="History on this timeframe went the other way more often than not: treat it as a contrarian read">fade</span>`
    : "");

  function histHTML(tfRes, p) {
    const b = baseRate(tfRes, p);
    if (!b) return "";
    if (b.thin) {
      const need = BASERATES.minN || 12;
      return `<div class="hist"><span class="hl">history</span>
        <span class="thin">not enough samples yet (n=${b.n}, need ${need})</span></div>`;
    }
    const edgePp = b.edge * 100;
    const shown = Math.abs(edgePp) < 0.5 ? 0 : edgePp;
    const cls = shown >= 5 ? "up" : shown <= -5 ? "down" : "flat";
    const sign = shown > 0 ? "+" : "";
    const median = (b.median > 0 ? "+" : "") + b.median.toFixed(1) + "%";
    return `<div class="hist">
      <span class="hl">history</span>
      <span><b>${Math.round(b.follow * 100)}%</b> follow vs ${Math.round(b.baseline * 100)}% baseline</span>
      <span class="edge ${cls}">${sign}${shown.toFixed(0)}pp</span>${fadeChip(p)}
      <span>· median ${median} over ${b.horizon} bars · n=${b.n}${b.note}</span>
    </div>`;
  }

  function volText(p) {
    const v = p.volume;
    if (!v || !v.avg) return "";
    const bits = [];
    if (v.pivots) bits.push(`pivots ${v.pivots.toFixed(1)}× avg vol`);
    if (v.break != null) {
      bits.push(v.thin
        ? `<span class="down">break on thin ${v.break.toFixed(1)}× vol</span>`
        : `break on ${v.break.toFixed(1)}× vol`);
    }
    return bits.length ? " · " + bits.join(" · ") : "";
  }

  function renderPatterns(results) {
    const box = document.getElementById("d-pats");
    const chips = results.map(({ tf, pats }) => {
      const best = pats[0];
      const cls = !best ? "" : best.direction === "bullish" ? "bull" : best.direction === "bearish" ? "bear" : "";
      return `<span class="tfchip ${cls}" title="${best ? best.name + " — " + best.detail : "no pattern"}">` +
        `<b>${tf.label}</b>${best ? short(best.name) : "—"}</span>`;
    }).join("");

    // A single-timeframe pattern is a signal, not confluence — say so.
    const hits = results.filter((r) => r.pats.length);
    const bull = hits.filter((r) => r.pats[0].direction === "bullish").length;
    const bear = hits.filter((r) => r.pats[0].direction === "bearish").length;
    let verdict = "";
    if (!hits.length) {
      verdict = ""; // nothing to agree or disagree about
    } else if (hits.length === 1) {
      const h = hits[0];
      const d = h.pats[0].direction;
      verdict = d === "neutral"
        ? `<span style="color:var(--warn)">Neutral</span> pattern on <b>${h.tf.label}</b> only · 1 of 3 timeframes`
        : `<span class="${d === "bullish" ? "up" : "down"}">${d === "bullish" ? "Bullish" : "Bearish"}</span> signal on ` +
          `<b>${h.tf.label}</b> only · 1 of 3 timeframes`;
    } else if (!bull && !bear) {
      verdict = `<span style="color:var(--warn)">Neutral</span> patterns on ${hits.length} of 3 timeframes`;
    } else if (bull && !bear) {
      verdict = `<span class="up">Bullish confluence</span> · ${bull} of 3 timeframes agree`;
    } else if (bear && !bull) {
      verdict = `<span class="down">Bearish confluence</span> · ${bear} of 3 timeframes agree`;
    } else if (hits.length > 1) {
      verdict = `<span style="color:var(--warn)">Mixed timeframes</span> · 15M / 1H / 1D disagree`;
    }

    const cards = [];
    for (const { tf, pats } of results) for (const p of pats) cards.push({ tf, p, strength: tf.weight * p.confidence });
    cards.sort((a, b) => b.strength - a.strength);


    const body = cards.length
      ? cards.slice(0, 4).map(({ tf, p }) => {
          const dir = p.direction === "bullish" ? "bull" : p.direction === "bearish" ? "bear" : "";
          const arrow = p.direction === "bullish" ? "▲" : p.direction === "bearish" ? "▼" : "◆";
          const q = Math.round(p.confidence * 100);
          const bar = dir === "bull" ? "var(--up)" : dir === "bear" ? "var(--down)" : "var(--muted)";
          return `<div class="pat ${dir}">
            <div class="t">
              <span class="nm">${p.name}</span>
              <span class="tfchip"><b>${tf.label}</b></span>
              <span class="state ${p.state}">${p.state}</span>
              <span class="q ${dir}">${arrow} ${q}%</span>
            </div>
            <div class="qbar"><i style="width:${q}%;background:${bar}"></i></div>
            <div class="meta">${p.detail}${p.barsAgo > 0
              ? ` · ended ${p.barsAgo} bar${p.barsAgo === 1 ? "" : "s"} ago`
              : " · at the latest bar"}${volText(p)}</div>
            ${histHTML(tf.res, p)}
          </div>`;
        }).join("")
      : `<div class="patnone">No clean chart pattern on 15M, 1H or 1D right now. The scanner reports
          nothing rather than a guess, so “none” is a real answer.
          ${BASERATES ? `<br><br>Measured over ${BASERATES.timeframes["1h"]?.series || 250} symbols:
          on 1H a random 10-bar window rose ${Math.round(
            (BASERATES.timeframes["1h"]?.baselineUp || 0.5) * 100)}% of the time, so a shape has
          to beat that baseline to mean anything.` : ""}</div>`;

    box.innerHTML = `
      <div class="hd"><b>Chart patterns</b><span class="conf">${chips}</span></div>
      ${verdict ? `<div class="verdict">${verdict}</div>` : ""}
      <div class="booknote" id="d-booknote"></div>
      ${body}
      <div class="fine">“Quality” blends pattern geometry with volume confirmation — how clean the
        shape is, not a win rate. “History” is measured, not modelled: close-to-close over
        ${BASERATES ? BASERATES.horizon["1h"] : 10} bars across ${BASERATES
          ? (BASERATES.timeframes["1h"]?.series || 250) : 250} symbols, against a
        direction-matched baseline. Most shapes show little or no edge — that is the finding.</div>`;

    // The strongest read, for the live order-book caution below. The book moves
    // between sweeps, so the note is repainted with it rather than baked here.
    box.dataset.topDir = cards[0]?.p.direction || "";
    paintBookNote();
  }

  /**
   * One caution, only when the resting book is clearly one-sided against the
   * strongest pattern. The book refreshes on every socket tick, so this is
   * recomputed in paintDrawer rather than frozen when the patterns render.
   */
  function paintBookNote() {
    const el = document.getElementById("d-booknote");
    if (!el) return;
    const dir = document.getElementById("d-pats").dataset.topDir || "";
    const imb = S.sel?.imb;
    if ((dir !== "bullish" && dir !== "bearish") || imb == null || Math.abs(imb) < 0.15) {
      el.textContent = "";
      return;
    }
    const w = Math.round(Math.abs(imb) * 100);
    const side = imb > 0 ? "bid" : "ask";
    el.textContent = (dir === "bullish" && imb < 0) || (dir === "bearish" && imb > 0)
      ? `Order book is ${w}% ${side}-heavy — it leans against this ${dir} read. ` +
        `Resting size is not a forecast; treat it as a caution, not a veto.`
      : "";
  }

  /* ---------------- charts ---------------- */

  // Everything currently plotted: { sym, res, candles, pat, results }.
  let CH = null;
  const bigwrap = document.getElementById("bigwrap");
  const bigSvg = document.getElementById("big-chart");
  const bigInfo = document.getElementById("big-info");

  function paintCharts() {
    if (!CH) return;
    drawBig(CH.candles, CH.pat, { svg: document.getElementById("d-chart"), W: 360, H: 150 });
    if (!bigwrap.classList.contains("on")) return;

    const W = Math.max(320, Math.round(bigSvg.clientWidth) || 900);
    const H = Math.max(240, Math.round(bigSvg.clientHeight) || 520);
    drawBig(CH.candles, CH.pat, { svg: bigSvg, W, H, candles: true, axes: true, res: CH.res });
    syncResButtons();
    idleInfo();
  }

  function idleInfo() {
    if (!CH) { bigInfo.textContent = "Loading…"; return; }
    if (!CH.pat) { bigInfo.textContent = "No pattern on this timeframe · hover a bar for OHLC"; return; }
    const b = baseRate(CH.res, CH.pat);
    const hist = !b ? ""
      : b.thin ? ` · history n=${b.n} (too few to quote)`
      : ` · history ${Math.round(b.follow * 100)}% follow vs ${Math.round(b.baseline * 100)}% baseline` +
        ` (n=${b.n})`;
    bigInfo.textContent = `${CH.pat.name} · ${CH.pat.timeframe} · ${CH.pat.state} · ` +
      `${Math.round(CH.pat.confidence * 100)}% quality${hist} · hover a bar for OHLC`;
  }

  function openBig() {
    if (!S.sel) return;
    bigwrap.classList.add("on");
    bigwrap.setAttribute("aria-hidden", "false");
    document.getElementById("big-sym").textContent = S.sel.sym;
    if (!CH || CH.sym !== S.sel.sym) bigInfo.textContent = "Loading candles…";
    paintCharts();
  }

  function closeBig() {
    if (!bigwrap.classList.contains("on")) return;
    bigwrap.classList.remove("on");
    bigwrap.setAttribute("aria-hidden", "true");
  }

  document.getElementById("d-chart").addEventListener("click", openBig);
  document.getElementById("d-expand").addEventListener("click", openBig);
  document.getElementById("big-close").addEventListener("click", closeBig);
  document.getElementById("bigscrim").addEventListener("click", closeBig);

  // Expandable for keyboard users too.
  const dChart = document.getElementById("d-chart");
  dChart.setAttribute("tabindex", "0");
  dChart.setAttribute("role", "button");
  dChart.setAttribute("aria-label", "Expand chart");
  dChart.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openBig(); }
  });

  let rzT = 0;
  addEventListener("resize", () => {
    clearTimeout(rzT);
    rzT = setTimeout(() => { if (bigwrap.classList.contains("on")) paintCharts(); }, 120);
  });

  const stamp = (t, res) => {
    const d = new Date(t * 1000);
    return res === "1d"
      ? d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "2-digit", timeZone: "UTC" })
      : d.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  };

  // Hover readout on the expanded chart: nearest bar by x, no re-render of the chart.
  bigSvg.addEventListener("mousemove", (e) => {
    const g = bigSvg._geo;
    if (!g || !CH) return;
    const r = bigSvg.getBoundingClientRect();
    const x = (e.clientX - r.left) * (g.W / (r.width || g.W));
    const frac = (x - g.x0) / (g.x1 - g.x0);
    const i = Math.max(0, Math.min(g.n - 1, Math.round(frac * (g.n - 1))));
    const c = CH.candles[i];
    if (!c) return;

    const px = g.xOf(i);
    const cross = bigSvg.querySelector("#cross");
    if (cross) {
      cross.innerHTML =
        `<line style="stroke:var(--crosshair)" x1="${px.toFixed(1)}" y1="${g.y0}" x2="${px.toFixed(1)}" y2="${g.y1}"
           stroke-width="1" vector-effect="non-scaling-stroke"/>` +
        `<circle style="fill:var(--accent);stroke:var(--chart-bg)" cx="${px.toFixed(1)}" cy="${g.yOf(c.c).toFixed(1)}" r="3"
           stroke-width="1.5"/>`;
    }
    const chg = c.o ? (c.c / c.o - 1) * 100 : 0;
    bigInfo.innerHTML = `${stamp(c.t, CH.res)} UTC · O ${fmt(c.o)} · H ${fmt(c.h)} · L ${fmt(c.l)} · C ${fmt(c.c)} · ` +
      `<span class="${chg >= 0 ? "up" : "down"}">${pct(chg)}</span>`;
  });
  bigSvg.addEventListener("mouseleave", () => {
    bigSvg.querySelector("#cross")?.replaceChildren();
    idleInfo();
  });

  /**
   * One renderer for both charts.
   *   small: line + area, fixed 360×150 viewBox
   *   big:   candlesticks, price/time axes, hover crosshair
   * Pattern markers are drawn from candle *indices*, so they line up exactly.
   */
  function drawBig(candles, pat, o = {}) {
    const svg = o.svg || document.getElementById("d-chart");
    const W = o.W || 360, H = o.H || 150;
    const showCandles = !!o.candles, axes = !!o.axes, noLabel = !!o.noLabel;
    if (!candles || !candles.length) { svg.innerHTML = ""; return; }
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

    const x0 = 6, y0 = 8;
    const x1 = W - (axes ? 66 : 6);
    const y1 = H - (axes ? 24 : 8);

    let min = Infinity, max = -Infinity;
    for (const c of candles) { if (c.l < min) min = c.l; if (c.h > max) max = c.h; }
    if (pat) {
      for (const p of pat.points) { if (p.price < min) min = p.price; if (p.price > max) max = p.price; }
      if (pat.neckline != null) { min = Math.min(min, pat.neckline); max = Math.max(max, pat.neckline); }
    }
    const rng = max - min || Math.abs(max) * 0.01 || 1;
    min -= rng * 0.05; max += rng * 0.05;

    const n = candles.length;
    const xOf = (i) => x0 + (n <= 1 ? (x1 - x0) / 2 : (i / (n - 1)) * (x1 - x0));
    const yOf = (v) => y0 + (y1 - y0) * (1 - (v - min) / (max - min || 1));

    let body = "";

    if (axes) {
      for (let k = 0; k <= 4; k++) {
        const v = min + ((max - min) * k) / 4;
        const y = yOf(v);
        body += `<line style="stroke:var(--grid)" x1="${x0}" y1="${y.toFixed(1)}" x2="${x1}" y2="${y.toFixed(1)}"
          stroke-width="1" vector-effect="non-scaling-stroke"/>`;
        body += `<text style="fill:var(--dim)" x="${x1 + 8}" y="${(y + 3.5).toFixed(1)}" font-size="10"
          font-family="ui-monospace,monospace">${fmt(v)}</text>`;
      }
      const step = Math.max(1, Math.round(n / 6));
      for (let i = 0; i < n; i += step) {
        const x = xOf(i);
        body += `<line style="stroke:var(--grid)" x1="${x.toFixed(1)}" y1="${y0}" x2="${x.toFixed(1)}" y2="${y1}"
          stroke-width="1" vector-effect="non-scaling-stroke"/>`;
        body += `<text style="fill:var(--dim2)" x="${x.toFixed(1)}" y="${H - 7}" font-size="9.5"
          text-anchor="middle" font-family="ui-monospace,monospace">${stamp(candles[i].t, o.res)}</text>`;
      }
    }

    if (showCandles) {
      const bw = Math.max(1, Math.min(11, ((x1 - x0) / n) * 0.64));
      for (let i = 0; i < n; i++) {
        const c = candles[i];
        const up = c.c >= c.o;
        const col = up ? "var(--up)" : "var(--down)";
        const x = xOf(i);
        body += `<line x1="${x.toFixed(1)}" y1="${yOf(c.h).toFixed(1)}" x2="${x.toFixed(1)}"
          y2="${yOf(c.l).toFixed(1)}" style="stroke:${col}" stroke-width="1" opacity=".65"
          vector-effect="non-scaling-stroke"/>`;
        const top = Math.min(yOf(c.o), yOf(c.c));
        const hgt = Math.max(1, Math.abs(yOf(c.c) - yOf(c.o)));
        body += `<rect x="${(x - bw / 2).toFixed(1)}" y="${top.toFixed(1)}"
          width="${bw.toFixed(1)}" height="${hgt.toFixed(1)}" style="fill:${col}" opacity=".9"/>`;
      }
    } else {
      let line = "";
      for (let i = 0; i < n; i++) line += (i ? "L" : "M") + xOf(i).toFixed(1) + " " + yOf(candles[i].c).toFixed(1);
      const up = candles[n - 1].c >= candles[0].c;
      const col = up ? "var(--up)" : "var(--down)";
      body += `<defs><linearGradient id="g1" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" style="stop-color:${col}" stop-opacity=".28"/>
        <stop offset="100%" style="stop-color:${col}" stop-opacity="0"/>
      </linearGradient></defs>
      <path d="${line}L${x1.toFixed(1)} ${y1}L${x0} ${y1}Z" fill="url(#g1)"/>
      <path d="${line}" fill="none" style="stroke:${col}" stroke-width="1.6" stroke-linejoin="round"
        stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
      body += `<text style="fill:var(--dim)" x="4" y="11" font-size="9" font-family="ui-monospace,monospace">${fmt(max)}</text>
        <text style="fill:var(--dim)" x="4" y="146" font-size="9" font-family="ui-monospace,monospace">${fmt(min)}</text>`;
    }

    if (pat) {
      for (const ln of pat.lines || []) {
        body += `<line style="stroke:var(--warn)" x1="${xOf(ln.from).toFixed(1)}" y1="${yOf(ln.intercept + ln.slope * ln.from).toFixed(1)}"
          x2="${xOf(ln.to).toFixed(1)}" y2="${yOf(ln.intercept + ln.slope * ln.to).toFixed(1)}"
          stroke-width="1.2" stroke-dasharray="5 4" opacity=".8"
          vector-effect="non-scaling-stroke"/>`;
      }
      if (pat.neckline != null) {
        const a = pat.points[0].i, b = pat.points[pat.points.length - 1].i;
        body += `<line style="stroke:var(--soft)" x1="${xOf(a).toFixed(1)}" y1="${yOf(pat.neckline).toFixed(1)}"
          x2="${xOf(b).toFixed(1)}" y2="${yOf(pat.neckline).toFixed(1)}"
          stroke-width="1.1" stroke-dasharray="5 4" opacity=".85"
          vector-effect="non-scaling-stroke"/>`;
      }
      const rr = axes ? 3.4 : 2.6;
      for (const p of pat.points) {
        body += `<circle style="stroke:var(--chart-bg);fill:${p.type === "H" ? "var(--down)" : "var(--up)"}" cx="${xOf(p.i).toFixed(1)}" cy="${yOf(p.price).toFixed(1)}" r="${rr}"
          stroke-width="1.5"/>`;
      }
      // The card header already names the pattern and its timeframe, so the
      // in-chart label is optional (and unreadable at card size).
      if (!noLabel) body += `<text style="fill:var(--soft)" x="${x1}" y="14" text-anchor="end" font-size="${axes ? 11 : 9}"
        font-family="ui-monospace,monospace">${pat.name} · ${pat.timeframe}</text>`;
    }

    svg.innerHTML = body + (o.cross === false ? "" : `<g id="cross" pointer-events="none"></g>`);
    svg._geo = { W, H, x0, x1, y0, y1, n, xOf, yOf };
  }

  /* ---------------- pages: hash routes + pattern grouping ---------------- */

  /**
   * Everything here is built from SCAN.results, which the background scanner
   * already fills. Grouping and charting therefore cost zero requests; the
   * only cost is the DOM, and only for symbols that actually hit.
   *
   * Routes: #/markets, #/patterns, #/pattern/<encoded name>. The market table
   * and the socket stay mounted while another view is shown, so switching
   * back is instant and the scan never restarts.
   */
  const PG = { tf: "all", state: "all", dir: "all", fade: "hide" };
  const PD = { name: "", tf: "all" };
  const PO = { underlying: "all", expiry: "all", type: "all" };
  let pgTimer = 0;
  const pgSig = { groups: "", page: "" };

  const agoText = (t) => {
    if (!t) return "—";
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 90) return s + "s";
    const m = Math.round(s / 60);
    return m < 90 ? m + "m" : Math.round(m / 60) + "h";
  };

  function parseRoute() {
    const raw = location.hash.replace(/^#\/?/, "");
    const parts = raw.split("/").filter(Boolean);
    if (parts[0] === "patterns") return { view: "patterns" };
    if (parts[0] === "pattern" && parts.length > 1) {
      let name = parts.slice(1).join("/");
      try { name = decodeURIComponent(name); } catch {}
      return { view: "pattern", name };
    }
    if (parts[0] === "options") {
      const underlying = parts[1] ? decodeURIComponent(parts[1]) : "all";
      const expiry = parts[2] ? decodeURIComponent(parts[2]) : "all";
      const type = parts[3] ? decodeURIComponent(parts[3]) : "all";
      return { view: "options", underlying, expiry, type };
    }
    if (parts[0] === "regime") return { view: "regime" };
    return { view: "markets" };
  }

  /** Flat list of every current hit, before the page filters. */
  function patternItems() {
    const out = [];
    for (const [sym, r] of SCAN.results) {
      const s = S.by.get(sym);
      if (!s) continue;
      for (const t of TFS) for (const p of r.pats[t.res] || []) out.push({ sym, s, tf: t, p, at: r.at });
    }
    return out;
  }

  const pgMatch = (it) =>
    (PG.tf === "all" || it.tf.res === PG.tf) &&
    (PG.state === "all" || it.p.state === PG.state) &&
    (PG.dir === "all" || it.p.direction === PG.dir) &&
    (PG.fade === "show" || !it.p.fade);

  function groupItems(items) {
    const m = new Map();
    for (const it of items) {
      let g = m.get(it.p.name);
      if (!g) {
        g = { name: it.p.name, dir: it.p.direction, items: [], tfs: new Set(), syms: new Set() };
        m.set(it.p.name, g);
      }
      g.items.push(it);
      g.tfs.add(it.tf.res);
      g.syms.add(it.sym);
    }
    for (const g of m.values()) {
      g.median = median(g.items.map((it) => it.p.confidence));
      g.best = g.items.slice().sort((a, b) => b.p.confidence - a.p.confidence)[0];
      g.at = Math.max(...g.items.map((it) => it.at || 0));
    }
    // Most symbols first: a shape showing up across the market is the more
    // interesting read. Ties break on the median quality, then the name.
    return [...m.values()].sort((a, b) =>
      b.syms.size - a.syms.size || b.median - a.median || a.name.localeCompare(b.name));
  }

  const dirCls = (d) => (d === "bullish" ? "up" : d === "bearish" ? "down" : "");
  const dirArrow = (d) => (d === "bullish" ? "▲" : d === "bearish" ? "▼" : "◆");

  function groupHTML(g) {
    const q = Math.round(g.median * 100);
    const tfs = TFS.filter((t) => g.tfs.has(t.res))
      .map((t) => `<span class="tfchip"><b>${t.label}</b></span>`).join("");
    const chips = g.items.slice()
      .sort((a, b) => b.p.confidence - a.p.confidence)
      .slice(0, 30)
      .map((it) => `<button class="schip${it.p.fade ? " fade" : ""}" data-sym="${it.sym}" data-res="${it.tf.res}"
        title="${it.p.name} · ${it.tf.label} · ${it.p.state} · ${Math.round(it.p.confidence * 100)}% quality — open the chart">
        <b>${it.sym}</b> ${it.tf.label}</button>`).join("");
    const more = g.items.length > 30
      ? `<a class="schip" href="#/pattern/${encodeURIComponent(g.name)}">+${g.items.length - 30} more</a>` : "";
    return `<div class="pgroup">
      <a class="gh" href="#/pattern/${encodeURIComponent(g.name)}">
        <span class="gname">${g.name}</span>
        <span class="gtags">${tfs}</span>
        <span class="gmeta"><b>${g.syms.size}</b> symbol${g.syms.size === 1 ? "" : "s"}<br>
          median <b>${q}%</b> quality</span>
      </a>
      <div class="gsub">${histHTML(g.best.tf.res, g.best.p)}</div>
      <div class="gsyms">${chips}${more}</div>
    </div>`;
  }

  const itemKey = (it) =>
    it.sym + ":" + it.tf.res + ":" + it.p.name + ":" + it.p.state + ":" + Math.round(it.p.confidence * 20) + (it.p.fade ? "f" : "");

  /** Progress / count line only: safe to call on every scanned symbol. */
  function paintPgSummary() {
    const all = patternItems();
    const items = all.filter(pgMatch);
    const groups = new Set(items.map((it) => it.p.name));
    const syms = new Set(items.map((it) => it.sym));
    const summary = document.getElementById("pg-summary");
    if (!all.length) {
      summary.textContent = SCAN.total
        ? `scanner at ${SCAN.done}/${SCAN.total} symbols…`
        : "waiting for the scanner…";
    } else {
      summary.textContent =
        `${groups.size} pattern${groups.size === 1 ? "" : "s"} · ` +
        `${items.length} chart${items.length === 1 ? "" : "s"} across ${syms.size} symbol${syms.size === 1 ? "" : "s"}` +
        (SCAN.done < SCAN.total ? ` · scan ${SCAN.done}/${SCAN.total}` : "");
    }
  }

  function renderPatternGroups(force) {
    const all = patternItems();
    const items = all.filter(pgMatch);
    const groups = groupItems(items);
    paintPgSummary();
    // content only: no scan counter, no timestamps
    const sig = PG.tf + PG.state + PG.dir + PG.fade + "|" + (all.length ? "" : "empty:" + (SCAN.total > 0)) + "|" +
      items.map(itemKey).sort().join(",");
    if (!force && sig === pgSig.groups) return;
    pgSig.groups = sig;
    pgLastPaint = Date.now();

    const list = document.getElementById("pg-list");
    if (!items.length) {
      list.innerHTML = `<div class="pempty">${
        !all.length
          ? (SCAN.total
              ? "The scanner is working through the market. Groups appear as hits arrive — no need to reload."
              : "The scanner starts a few seconds after the market table loads.")
          : "No pattern matches these filters. That is a real answer: the detector reports nothing rather than a guess."
      }</div>`;
      return;
    }
    list.innerHTML = groups.map(groupHTML).join("");
  }

  function cardHTML(it) {
    const q = Math.round(it.p.confidence * 100);
    const d = dirCls(it.p.direction);
    return `<div class="pcard${it.p.fade ? " fade" : ""}" role="button" tabindex="0" data-sym="${it.sym}" data-res="${it.tf.res}"
      title="Open ${it.sym} at ${it.tf.label}">
      <div class="ch">
        <span class="sym">${it.sym}</span>
        <span class="tf">${it.tf.label}</span>
        <span class="q ${d}">${dirArrow(it.p.direction)} ${q}%</span>
      </div>
      <svg viewBox="0 0 300 120" preserveAspectRatio="none" aria-hidden="true"></svg>
      <div class="cf">
        <div class="d">${it.p.state} · ${it.p.detail}${it.p.barsAgo > 0
          ? ` · ended ${it.p.barsAgo} bar${it.p.barsAgo === 1 ? "" : "s"} ago` : " · at the latest bar"}${volText(it.p)}</div>
        ${histHTML(it.tf.res, it.p)}
        <div class="src">scanned ${agoText(it.at)} ago · click for the full chart</div>
      </div>
    </div>`;
  }

  function renderPatternPage(name, force) {
    PD.name = name;
    const all = patternItems().filter((it) => it.p.name === name)
      .sort((a, b) => b.p.confidence - a.p.confidence);
    const tfs = TFS.filter((t) => all.some((it) => it.tf.res === t.res));
    if (!tfs.some((t) => t.res === PD.tf)) PD.tf = "all";
    const items = all.filter((it) => PD.tf === "all" || it.tf.res === PD.tf);
    const sig = name + "|" + PD.tf + "|" + items.map(itemKey).join(",");
    if (!force && sig === pgSig.page) return;
    pgSig.page = sig;
    pgLastPaint = Date.now();

    document.getElementById("pd-name").textContent = name;
    document.getElementById("pd-tf").innerHTML = all.length
      ? [`<button data-ptf="all" class="${PD.tf === "all" ? "on" : ""}">All TF</button>`]
          .concat(tfs.map((t) => `<button data-ptf="${t.res}" class="${PD.tf === t.res ? "on" : ""}">${t.label}</button>`))
          .join("")
      : "";

    const syms = new Set(items.map((it) => it.sym));
    const q = median(items.map((it) => it.p.confidence));
    const sum = document.getElementById("pd-sum");
    sum.textContent = items.length
      ? `${items.length} chart${items.length === 1 ? "" : "s"} across ${syms.size} symbol${syms.size === 1 ? "" : "s"}` +
        ` · median ${Math.round(q * 100)}% quality · scanned ${agoText(Math.max(...items.map((it) => it.at)))} ago`
      : "";

    const grid = document.getElementById("pd-grid");
    if (!items.length) {
      grid.innerHTML = `<div class="pempty">${
        all.length
          ? `No ${name} hits on that timeframe right now.`
          : `No current ${name} hits. The shape may have completed, or the scanner has not reached it yet — the page fills in as sweeps finish.`
      }<br><br><a class="back" href="#/patterns">← All patterns</a></div>`;
      return;
    }

    grid.innerHTML = items.map(cardHTML).join("");
    const cards = [...grid.children];
    items.forEach((it, i) => {
      const cs = SCAN.results.get(it.sym)?.candles?.[it.tf.res];
      const svg = cards[i].querySelector("svg");
      if (cs && cs.length && svg) {
        drawBig(cs, it.p, { svg, W: 300, H: 120, candles: true, axes: false, noLabel: true, cross: false });
      }
    });
  }

  // Re-render after a scan lands, but not once per symbol: a sweep walks the
  // whole market and repainting the page 250 times would only flicker.
  // The scanner lands a symbol every ~550 ms. Repainting on each one rebuilt
  // the whole page about once a second (the old signature included the scan
  // counter and timestamp, so it always changed). Now:
  //   - the progress line updates in place, cheaply;
  //   - cards/groups are rebuilt only when the set of patterns really changes
  //     (symbol, timeframe, shape, state, quality to 5 points), and
  //   - at most once every PG_MIN_GAP ms, and never under the mouse pointer.
  const PG_MIN_GAP = 10_000;
  let pgLastPaint = 0;
  function schedulePatternsRefresh() {
    const r = parseRoute();
    if (r.view === "patterns") paintPgSummary();
    if (pgTimer) return;
    const wait = Math.max(1200, PG_MIN_GAP - (Date.now() - pgLastPaint));
    pgTimer = setTimeout(function tick() {
      const r = parseRoute();
      const host = document.getElementById(r.view === "pattern" ? "pd-grid" : "pg-list");
      if (host && host.matches(":hover")) { pgTimer = setTimeout(tick, 1500); return; }
      pgTimer = 0;
      if (r.view === "patterns") renderPatternGroups();
      else if (r.view === "pattern") renderPatternPage(r.name);
    }, wait);
  }

  // Route keys do not all match their element ids ("markets" → view-market).
  const VIEW_ID = { markets: "view-market", patterns: "view-patterns", pattern: "view-pattern", options: "view-options", regime: "view-regime" };

  function route(force = true) {
    const r = parseRoute();
    for (const [view, id] of Object.entries(VIEW_ID)) {
      const el = document.getElementById(id);
      if (!el) continue;
      const on = view === r.view;
      el.hidden = !on;
      el.classList.toggle("on", on);
    }
    const nav = r.view === "pattern" ? "patterns" : r.view;
    document.querySelectorAll(".pages .page").forEach((a) =>
      a.classList.toggle("on", a.dataset.page === nav));
    if (r.view === "patterns") renderPatternGroups(force);
    if (r.view === "pattern") renderPatternPage(r.name, force);
    if (r.view === "options") renderOptions(force);
    if (r.view === "regime") renderRegime(force);
    if (r.view !== "markets") scrollTo({ top: 0 });
  }

  function wireSeg(id, key, attr, obj, rerender) {
    document.getElementById(id).addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b || !(attr in b.dataset)) return;
      obj[key] = b.dataset[attr];
      document.querySelectorAll(`#${id} button`).forEach((x) => x.classList.toggle("on", x === b));
      rerender(true);
    });
  }
  wireSeg("pg-tf", "tf", "tf", PG, renderPatternGroups);
  wireSeg("pg-state", "state", "st", PG, renderPatternGroups);
  wireSeg("pg-dir", "dir", "dir", PG, renderPatternGroups);
  wireSeg("pg-fade", "fade", "fd", PG, renderPatternGroups);

  document.getElementById("pd-tf").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-ptf]");
    if (!b) return;
    PD.tf = b.dataset.ptf;
    renderPatternPage(PD.name, true);
  });

  // A chip is a shortcut to the drawer at that symbol and timeframe.
  document.getElementById("pg-list").addEventListener("click", (e) => {
    const chip = e.target.closest(".schip[data-sym]");
    if (!chip) return;
    e.preventDefault();
    const s = S.by.get(chip.dataset.sym);
    if (s) openDrawer(s, chip.dataset.res);
  });

  document.getElementById("pd-grid").addEventListener("click", (e) => {
    const card = e.target.closest(".pcard[data-sym]");
    if (!card) return;
    const s = S.by.get(card.dataset.sym);
    if (s) openDrawer(s, card.dataset.res);
  });
  document.getElementById("pd-grid").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target.closest(".pcard[data-sym]");
    if (!card) return;
    e.preventDefault();
    card.click();
  });

  // Options view
  const optSegments = {};

  async function renderOptions(force) {
    // fetch options data if not cached
    if (!optSegments.data || force) {
      try {
        await loadOptionsData();
      } catch (e) {
        document.getElementById("opt-grid").innerHTML =
          `<div class="opt-empty">Failed to load options: ${e.message}<br><br>` +
          `<a class="back" href="#/markets">← Markets</a></div>`;
        return;
      }
    }
    const tickers = optSegments.tickers || [];
    const products = optSegments.products || new Map();

    // Helper to get symbol from ticker or product (handles both 'symbol' and 'sym')
    const getSym = (obj) => obj?.symbol ?? obj?.sym ?? "";
    const getContractType = (obj) => obj?.contract_type ?? obj?.ct ?? "";
    // underlying_asset may be a string ("BTCUSD") or an object ({symbol: "BTCUSD"})
    const getUnderlying = (obj) => {
      const u = obj?.underlying_asset ?? obj?.underlying_asset_symbol;
      if (!u) return "";
      if (typeof u === "string") return u;
      if (typeof u === "object") return u.symbol ?? u.name ?? u.ticker ?? JSON.stringify(u);
      return "";
    };
    const getSettlement = (obj) => obj?.settlement_time ?? obj?.settle ?? "";
    const getStrike = (obj) => obj?.strike_price ?? obj?.strike ?? "";

    // filter
    const filtered = tickers.filter((t) => {
      const sym = getSym(t);
      const p = products.get(sym);
      if (!p) return false;
      if (PO.underlying !== "all" && getUnderlying(p) !== PO.underlying) return false;
      if (PO.expiry !== "all" && getSettlement(p) !== PO.expiry) return false;
      if (PO.type !== "all" && getContractType(p) !== PO.type + "_options") return false;
      return true;
    });

    // build segments from products (more complete)
    const allProducts = [...products.values()];
    const underlyings = [...new Set(allProducts.map(getUnderlying).filter(Boolean))].sort();
    const expiries = [...new Set(allProducts.map(getSettlement).filter(Boolean))].sort();
    const types = ["call", "put"];

    if (force || !optSegments.underlyings) {
      optSegments.underlyings = underlyings;
      optSegments.expiries = expiries;
      optSegments.types = types;
    }

    // update segment controls
    document.getElementById("opt-underlying").innerHTML =
      [`<button data-u="all" class="${PO.underlying === 'all' ? 'on' : ''}">All underlyings</button>`]
        .concat(underlyings.map(u => `<button data-u="${u}" class="${PO.underlying === u ? 'on' : ''}">${u}</button>`))
        .join("");

    document.getElementById("opt-expiry").innerHTML =
      [`<button data-e="all" class="${PO.expiry === 'all' ? 'on' : ''}">All expiries</button>`]
        .concat(expiries.map(e => `<button data-e="${e}" class="${PO.expiry === e ? 'on' : ''}">${new Date(e).toLocaleDateString(undefined, {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'})}</button>`))
        .join("");

    document.getElementById("opt-type").innerHTML =
      [`<button data-t="all" class="${PO.type === 'all' ? 'on' : ''}">Both</button>`,
       `<button data-t="call" class="${PO.type === 'call' ? 'on' : ''}">Calls</button>`,
       `<button data-t="put" class="${PO.type === 'put' ? 'on' : ''}">Puts</button>`]
        .join("");

    // render grid
    const grid = document.getElementById("opt-grid");
    document.getElementById("opt-summary").textContent =
      filtered.length ? `${filtered.length} contracts` : "no contracts match filters";

    if (!filtered.length) {
      grid.innerHTML = `<div class="opt-empty">No options match current filters.</div>`;
      return;
    }

    // ---- Cockpit cards: max pain, put/call OI, ATM IV term structure, expiry countdown ----
    const cards = document.getElementById("opt-cards");

    // Group by expiry for term structure
    const byExpiry = new Map();
    for (const t of filtered) {
      const p = products.get(getSym(t));
      const e = getSettlement(p);
      if (!e) continue;
      if (!byExpiry.has(e)) byExpiry.set(e, { calls: [], puts: [], ivs: [], oi: 0 });
      const g = byExpiry.get(e);
      const isCall = getContractType(p) === "call_options";
      const iv = t.quotes?.mark_iv ?? t.quotes?.bid_iv ?? t.mark_iv;
      const oi = +t.oi ?? +t.oi_contracts ?? 0;
      const mark = +t.mark_price ?? +t.mark ?? +t.ltp ?? 0;
      const strike = getStrike(p);
      g.oi += oi;
      if (iv) g.ivs.push(iv);
      if (isCall) g.calls.push({ mark, strike, oi });
      else g.puts.push({ mark, strike, oi });
    }

    // Max pain: strike with max total OI (calls + puts) → where the market is pinned
    let maxPain = null, maxPainOI = 0;
    const strikeOI = new Map();
    for (const t of filtered) {
      const p = products.get(getSym(t));
      const s = getStrike(p);
      if (!s) continue;
      const oi = +t.oi ?? +t.oi_contracts ?? 0;
      strikeOI.set(s, (strikeOI.get(s) || 0) + oi);
    }
    for (const [s, oi] of strikeOI) {
      if (oi > maxPainOI) { maxPainOI = oi; maxPain = s; }
    }

    // Put/call OI ratio
    let callOI = 0, putOI = 0, callIV = [], putIV = [];
    for (const t of filtered) {
      const p = products.get(getSym(t));
      const isCall = getContractType(p) === "call_options";
      const oi = +t.oi ?? +t.oi_contracts ?? 0;
      const iv = t.quotes?.mark_iv ?? t.quotes?.bid_iv ?? t.mark_iv;
      if (isCall) { callOI += oi; if (iv) callIV.push(iv); }
      else { putOI += oi; if (iv) putIV.push(iv); }
    }
    const putCallRatio = callOI > 0 ? putOI / callOI : null;
    const atmIV = callIV.length || putIV.length
      ? (median([...callIV, ...putIV]) * 100).toFixed(1) + "%"
      : "—";

    // Expiry countdown
    const now = Date.now() / 1000;
    let nextExpiry = null, nextExpirySec = Infinity;
    for (const e of expiries) {
      const t = new Date(e).getTime() / 1000;
      if (t > now && t < nextExpirySec) { nextExpirySec = t; nextExpiry = e; }
    }
    const countdown = nextExpiry
      ? `${Math.floor((nextExpirySec - now) / 3600)}h ${Math.floor(((nextExpirySec - now) % 3600) / 60)}m`
      : "—";

    // Max OI for bar scaling
    const maxOI = Math.max(...filtered.map(t => +t.oi ?? +t.oi_contracts ?? 0), 1);

    // ATM IV term structure: sorted expiries, median IV per expiry
    const sortedExpiries = [...byExpiry.keys()].sort((a, b) => new Date(a) - new Date(b));
    const maxTermOI = Math.max(...sortedExpiries.map(e => byExpiry.get(e).oi), 1);

    cards.innerHTML = `
      <div class="ocard2">
        <div class="k">Max pain</div>
        <div class="v">${maxPain ? (+maxPain).toLocaleString() : "—"}</div>
        <div class="s">${maxPainOI.toLocaleString()} OI at strike</div>
        <div class="bar"><i class="max" style="width:100%"></i></div>
      </div>
      <div class="ocard2">
        <div class="k">Put / call OI</div>
        <div class="v">${putCallRatio ? putCallRatio.toFixed(2) : "—"}</div>
        <div class="s">${putCallRatio && putCallRatio > 1 ? "Bearish skew" : putCallRatio && putCallRatio < 1 ? "Bullish skew" : ""}</div>
        <div class="bar"><i class="put" style="width:${putCallRatio ? Math.min(100, putCallRatio * 50) : 0}%"></i></div>
      </div>
      <div class="ocard2">
        <div class="k">ATM IV</div>
        <div class="v">${atmIV}</div>
        <div class="s">median mark IV across options</div>
        <div class="bar"><i class="term" style="width:100%"></i></div>
      </div>
      <div class="ocard2">
        <div class="k">Next expiry</div>
        <div class="v">${countdown}</div>
        <div class="s">${nextExpiry ? new Date(nextExpiry).toLocaleDateString(undefined, {month:'short', day:'numeric'}) : "—"}</div>
        <div class="termrow">
          ${sortedExpiries.slice(0, 5).map((e, i) => {
            const g = byExpiry.get(e);
            const w = (g.oi / maxTermOI * 100).toFixed(0);
            const cls = i === 0 ? "f1" : i === 1 ? "f2" : i === 2 ? "f3" : i === 3 ? "f4" : "f5";
            return `<div style="flex:${w}"><div class="termbar ${cls}" title="${new Date(e).toLocaleDateString()} · ${g.oi.toLocaleString()} OI · IV ${(median(g.ivs) * 100).toFixed(1)}%"></div></div>`;
          }).join("")}
        </div>
      </div>
    `;

    grid.innerHTML = filtered.map((t) => {
      const sym = getSym(t);
      const p = products.get(sym);
      const isCall = getContractType(p) === "call_options";
      const mark = +t.mark_price ?? +t.mark ?? +t.ltp ?? 0;
      const iv = t.quotes?.mark_iv ?? t.quotes?.bid_iv ?? t.mark_iv;
      const oi = +t.oi ?? +t.oi_contracts ?? 0;
      const oiUsd = +t.oi_usd ?? +t.oi_value_usd ?? 0;
      const vol24 = +t.volume ?? +t.turnover ?? 0;
      const chg24 = +t.mark_change_24h ?? +t.ltp_change_24h ?? 0;
      const strike = getStrike(p);
      const settle = getSettlement(p) ? new Date(getSettlement(p)).toLocaleDateString(undefined, {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'}) : "";
      const cl = isCall ? "call" : "put";
      const chgCls = chg24 >= 0 ? "up" : "down";
      // simple bar: oi vs max oi in filtered set
      const maxOi = Math.max(...filtered.map(f => +(f.oi ?? f.oi_contracts ?? 0)), 1);
      const oiPct = (oi / maxOi * 100).toFixed(0);
      return `<div class="ocard" data-sym="${sym}">
        <div class="ocrow">
          <div class="ocmain">
            <div class="ocsym">${sym}</div>
            <div class="ocmeta">
              <span class="ocpill ${cl}">${isCall ? 'Call' : 'Put'}</span>
              <span class="ocpill">${strike}</span>
              <span class="ocpill">${settle}</span>
            </div>
          </div>
          <div class="ocval ${chgCls}">${mark.toFixed(4)} <span class="ocpill">${chg24 >= 0 ? '+' : ''}${chg24.toFixed(2)}%</span></div>
          <div class="ocbars">
            <div class="ocbar ${cl}" style="width:${oiPct}%"></div>
          </div>
          <div class="ocmeta" style="min-width:100px;text-align:right">
            <div>IV: ${iv ? (iv * 100).toFixed(1) + '%' : '—'}</div>
            <div>OI: ${oi.toLocaleString()}</div>
            <div>Vol: ${vol24.toLocaleString()}</div>
          </div>
        </div>
      </div>`;
    }).join("");
  }

  async function loadOptionsData() {
    // Delta's contract_types filter takes call_options / put_options separately,
    // not the umbrella "options" value.
    const [callTickerRes, putTickerRes, callProductRes, putProductRes] = await Promise.all([
      fetch("https://api.india.delta.exchange/v2/tickers?contract_types=call_options", { headers: { "User-Agent": "x" } }).then(r => r.json()),
      fetch("https://api.india.delta.exchange/v2/tickers?contract_types=put_options", { headers: { "User-Agent": "x" } }).then(r => r.json()),
      fetch("https://api.india.delta.exchange/v2/products?contract_types=call_options&states=live", { headers: { "User-Agent": "x" } }).then(r => r.json()),
      fetch("https://api.india.delta.exchange/v2/products?contract_types=put_options&states=live", { headers: { "User-Agent": "x" } }).then(r => r.json())
    ]);
    const tickers = [
      ...(callTickerRes.result || []),
      ...(putTickerRes.result || [])
    ].filter(t => t.symbol);
    const products = new Map([
      ...(callProductRes.result || []),
      ...(putProductRes.result || [])
    ].map(p => [p.symbol, p]));
    optSegments.data = true;
    optSegments.tickers = tickers;
    optSegments.products = products;
  }

  // Wire option segment buttons
  document.getElementById("opt-underlying").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-u]");
    if (!b) return;
    PO.underlying = b.dataset.u;
    document.querySelectorAll("#opt-underlying button").forEach(x => x.classList.toggle("on", x === b));
    renderOptions(true);
  });
  document.getElementById("opt-expiry").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-e]");
    if (!b) return;
    PO.expiry = b.dataset.e;
    document.querySelectorAll("#opt-expiry button").forEach(x => x.classList.toggle("on", x === b));
    renderOptions(true);
  });
  document.getElementById("opt-type").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-t]");
    if (!b) return;
    PO.type = b.dataset.t;
    document.querySelectorAll("#opt-type button").forEach(x => x.classList.toggle("on", x === b));
    renderOptions(true);
  });

  document.getElementById("opt-refresh").addEventListener("click", async () => {
    optSegments.data = false;
    await renderOptions(true);
  });

  addEventListener("hashchange", () => route(true));
  route(false);

  // ---------- Regime page: funding arb, correlation, OI 6h ----------
  const REG = { sort: "arb" };

  function renderRegime(force) {
    const rows = S.rows.filter(s => s.apr != null || s.beta != null || s.oi6 != null || s.corr != null);
    const summary = document.getElementById("reg-summary");
    summary.textContent = `${rows.length} symbols · ${REG.sort === "arb" ? "funding vs basis" : REG.sort === "corr" ? "BTC correlation" : "OI 6h"}`;

    const grid = document.getElementById("reg-grid");
    if (!rows.length) {
      grid.innerHTML = `<div class="opt-empty">Regime data is loading…</div>`;
      return;
    }

    let sorted = rows.slice();
    if (REG.sort === "arb") {
      // Funding arbitrage: extreme APR that contradicts the 24h price move.
      // A perp paying 100%/yr while price is falling = shorts paying to stay short.
      sorted = rows.map(s => {
        const arb = s.apr != null ? Math.abs(s.apr) : 0;
        const sign = s.apr != null && s.apr > 0 ? 1 : -1;
        const agree = sign > 0 ? (s.chg >= 0) : (s.chg < 0);
        return { s, score: arb, agree };
      }).filter(x => x.score > 20).sort((a, b) => b.score - a.score);
    } else if (REG.sort === "corr") {
      sorted = rows.map(s => ({ s, score: s.corr != null ? Math.abs(s.corr) : 0 }))
        .filter(x => x.score > 0.15).sort((a, b) => b.score - a.score);
    } else {
      sorted = rows.map(s => ({ s, score: s.oi6 != null ? Math.abs(s.oi6) : 0 }))
        .filter(x => x.score > 1e6).sort((a, b) => b.score - a.score);
    }

    const maxScore = Math.max(...sorted.map(x => x.score), 1);
    grid.innerHTML = sorted.slice(0, 60).map(({ s, score, agree }) => {
      const sym = s.sym;
      const price = s.price != null ? money(s.price) : "—";
      const chg = s.chg != null ? (s.chg >= 0 ? "+" : "−") + Math.abs(s.chg).toFixed(2) + "%" : "—";
      const cls = s.chg != null ? (s.chg >= 0 ? "up" : "down") : "";
      const apr = s.apr != null ? (s.apr >= 0 ? "+" : "−") + Math.abs(s.apr).toFixed(0) + "%" : "—";
      const basis = s.basis != null ? (s.basis * 10000).toFixed(1) + " bps" : "—";
      const corr = s.corr != null ? s.corr.toFixed(2) : "—";
      const oi6 = s.oi6 != null ? money(s.oi6) : "—";
      const barCls = REG.sort === "arb" ? "arb" : REG.sort === "corr" ? "corr" : "oi6";
      const barW = (score / maxScore * 100).toFixed(0);
      const warn = REG.sort === "arb" && agree === false
        ? `<span class="rcpill warn">funding contradicts price</span>` : "";
      const decouple = REG.sort === "corr" && s.corr != null && s.corr < 0.3
        ? `<span class="rcpill warn">decoupled</span>` : "";
      return `<div class="rcard" data-sym="${sym}">
        <div class="rcrow">
          <div class="rcmain">
            <div class="rcsym">${sym}</div>
            <div class="rcmeta">
              <span class="rcpill">${price}</span>
              <span class="rcpill ${cls}">${chg}</span>
              ${warn || decouple}
            </div>
          </div>
          <div class="rcbars">
            <div class="rcbar ${barCls}" style="width:${barW}%"></div>
          </div>
          <div class="rcmeta" style="min-width:140px;text-align:right">
            <div>${REG.sort === "arb" ? `APR ${apr} · basis ${basis}` : REG.sort === "corr" ? `ρ ${corr}` : `OI 6h ${oi6}`}</div>
          </div>
        </div>
      </div>`;
    }).join("");
  }

  document.getElementById("reg-sort").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-s]");
    if (!b) return;
    REG.sort = b.dataset.s;
    document.querySelectorAll("#reg-sort button").forEach(x => x.classList.toggle("on", x === b));
    renderRegime(true);
  });

  // Click a regime card to open that symbol's drawer (chart + liquidation ladder).
  document.getElementById("reg-grid").addEventListener("click", (e) => {
    const card = e.target.closest(".rcard[data-sym]");
    if (!card) return;
    const s = S.by.get(card.dataset.sym);
    if (s) openDrawer(s);
  });
  document.getElementById("reg-grid").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const card = e.target.closest(".rcard[data-sym]");
    if (!card) return;
    e.preventDefault();
    card.click();
  });

  // Countdowns and the regime row drift on their own; no request is needed
  // because everything they show is already in memory and refreshed by the socket.
  setInterval(() => {
    if (S.rows.length) stats();
    if (S.sel) paintDrawer(S.sel);
  }, 15000);

  boot();
})();
