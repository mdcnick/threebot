// threebot.dev public stats charts, shared by /stats/ and the landing page's #pulse section.
// Draws a 100% stacked area (or bar) chart of daily shares with a ranked sidebar and a hover tooltip,
// from the aggregate at /stats/data.json (written by .github/workflows/landing.yml). The data file is
// treated as untrusted: only known series keys, YYYY-MM-DD days and finite numbers are read from it.
(() => {
  "use strict";

  const LOGOS = {
    "Anthropic": '<svg viewBox="0 0 24 24" fill="#df9477" fill-rule="evenodd" aria-hidden="true"><path d="M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z"/></svg>',
    "OpenAI": '<svg viewBox="0 0 611 611" fill="none" aria-hidden="true"><path fill-rule="evenodd" clip-rule="evenodd" d="M252.794 108.802C289.191 99.0484 326.265 110.305 351.148 135.135C385.113 126.072 422.85 134.862 449.492 161.505C476.136 188.149 484.925 225.888 475.862 259.85V259.854C500.696 284.735 511.95 321.81 502.198 358.207C492.447 394.602 464.161 421.084 430.215 430.217C421.083 464.162 394.603 492.448 358.206 502.199C321.812 511.951 284.734 500.693 259.852 475.864C225.887 484.927 188.15 476.137 161.507 449.495C134.864 422.851 126.073 385.111 135.136 351.149C110.304 326.266 99.0496 289.192 108.801 252.795C118.552 216.4 146.84 189.918 180.784 180.785C189.917 146.841 216.396 118.553 252.794 108.802ZM374.292 407.145C374.292 411.271 372.092 415.086 368.517 417.148L283.723 466.102C302.487 480.585 327.555 486.459 352.217 479.852C386.997 470.532 410.068 439.312 410.555 405.006V317.717C410.555 315.08 409.125 312.621 406.843 311.303L374.292 292.509V407.145ZM251.868 415.897C248.296 417.959 243.893 417.959 240.317 415.897L155.526 366.942C152.366 390.436 159.811 415.08 177.866 433.136H177.863C203.325 458.594 241.896 462.962 271.85 446.232L347.449 402.586C349.735 401.268 351.148 398.8 351.148 396.163V358.579L251.868 415.897ZM368.602 220.628C366.319 219.309 363.474 219.318 361.191 220.637L328.641 239.431L427.921 296.749C431.496 298.811 433.697 302.627 433.697 306.752V404.661C455.622 395.654 473.244 376.881 479.851 352.218C489.169 317.442 473.668 281.85 444.201 264.274L368.602 220.628ZM177.303 206.34C155.377 215.348 137.756 234.122 131.148 258.783C121.832 293.561 137.331 329.153 166.799 346.727L242.398 390.373C244.68 391.692 247.525 391.684 249.807 390.366L282.357 371.572L183.078 314.253C179.504 312.189 177.303 308.375 177.303 304.251V206.34ZM259.849 279.145V331.858L305.5 358.213L351.15 331.858V279.145L305.5 252.789L259.849 279.145ZM327.276 144.9C308.512 130.418 283.445 124.543 258.782 131.15C224.002 140.471 200.931 171.691 200.445 205.995V293.286C200.445 295.923 201.875 298.381 204.158 299.7L236.707 318.493V203.856C236.707 199.731 238.909 195.916 242.483 193.853L327.276 144.9ZM433.137 177.867C407.675 152.407 369.103 148.038 339.149 164.769L263.55 208.415C261.265 209.734 259.852 212.202 259.852 214.838V252.423L359.132 195.105C362.703 193.041 367.108 193.041 370.682 195.105L455.473 244.06C458.635 220.567 451.189 195.922 433.135 177.867H433.137Z" fill="#f1f3f5"/></svg>',
    "Google": '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"/><path fill="#34A853" d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"/><path fill="#FBBC05" d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 0 0 0 10.76l3.98-3.09z"/><path fill="#EA4335" d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0c-4.69 0-8.74 2.7-10.71 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"/></svg>',
    "Z.ai (GLM)": '<svg viewBox="0 0 24 24" fill="#ecd36e" fill-rule="evenodd" aria-hidden="true"><path d="M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z"/></svg>',
    "DeepSeek": '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#52cdd2" d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 0 1-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 0 0-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 0 1-.465.137 9.597 9.597 0 0 0-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 0 0 1.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 0 1 1.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614z"/></svg>',
    "xAI / Other": '<svg viewBox="201.61 56.91 438.67 481.45" fill="#9b94ee" aria-hidden="true"><path d="m557.09 211.99 8.31 326.37h66.56l8.32-445.18zM640.28 56.91H538.72L379.35 284.53l50.78 72.52zM201.61 538.36h101.56l50.79-72.52-50.79-72.53zM201.61 211.99l228.52 326.37h101.56L303.17 211.99z"/></svg>',
    "macOS": '<svg viewBox="0 0 24 24" fill="#f1f3f5" aria-hidden="true"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.96 6.32c.67-.82 1.13-1.95 1-3.09-.97.04-2.15.65-2.85 1.46-.62.71-1.16 1.87-1.01 2.98 1.09.08 2.19-.54 2.86-1.35z"/></svg>',
    "Linux": '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#56ca80" d="M12 2.2c-2.6 0-4.4 1.9-4.4 4.7 0 1.4.4 2.5-.5 4.2-.9 1.6-2.2 3.3-2.5 5.1-.2 1.2.4 2.2 1.3 2.4.4.1.8-.1 1.1-.4.9 1.3 2.7 2.2 5 2.2s4.1-.9 5-2.2c.3.3.7.5 1.1.4.9-.2 1.5-1.2 1.3-2.4-.3-1.8-1.6-3.5-2.5-5.1-.9-1.7-.5-2.8-.5-4.2 0-2.8-1.8-4.7-4.4-4.7z"/><path fill="#0b0a12" d="M12 10.6c-2.3 0-3.8 2.2-3.8 4.8 0 2.3 1.5 3.8 3.8 3.8s3.8-1.5 3.8-3.8c0-2.6-1.5-4.8-3.8-4.8z"/><circle cx="10.3" cy="6.4" r="1.05" fill="#0b0a12"/><circle cx="13.7" cy="6.4" r="1.05" fill="#0b0a12"/><path fill="#f5b942" d="M9.9 8.1c.7.9 1.4 1.3 2.1 1.3s1.4-.4 2.1-1.3c-.7-.5-1.4-.7-2.1-.7s-1.4.2-2.1.7z"/><path fill="#f5b942" d="M7.6 19.6c-1.1.2-1.8.8-1.8 1.4 0 .5.8.8 2 .8 1 0 2-.3 2.4-.9-.8-.3-1.8-.7-2.6-1.3zm8.8 0c-.8.6-1.8 1-2.6 1.3.4.6 1.4.9 2.4.9 1.2 0 2-.3 2-.8 0-.6-.7-1.2-1.8-1.4z"/></svg>',
    "Windows": '<svg viewBox="0 0 24 24" fill="#9b94ee" aria-hidden="true"><path d="M3 5.55L10.35 4.55v7.1H3V5.55zm0 12.9l7.35 1v-7.05H3v6.05zm8.2 1.12L21 21v-8.6h-9.8v7.17zm0-15.14v7.22H21V3l-9.8 1.43z"/></svg>',
    "x64": '<svg viewBox="0 0 24 24" fill="none" stroke="#52cdd2" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx=".5" fill="#52cdd2" stroke="none"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/></svg>',
    "arm64": '<svg viewBox="0 0 24 24" fill="none" stroke="#ecd36e" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="3"/><path d="M9 15l3-6 3 6M10.2 13h3.6"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/></svg>',
  };

  const LAB_SERIES = [
    { key: "Anthropic", label: "Anthropic", color: "#df9477" },
    { key: "OpenAI", label: "OpenAI", color: "#f1f3f5" },
    { key: "Google", label: "Google", color: "#56ca80" },
    { key: "Z.ai (GLM)", label: "Z.ai (GLM)", color: "#ecd36e" },
    { key: "DeepSeek", label: "DeepSeek", color: "#52cdd2" },
    { key: "xAI / Other", label: "xAI & Other", color: "#9b94ee" },
  ];
  const OS_SERIES = [
    { key: "macOS", label: "macOS", color: "#f1f3f5" },
    { key: "Linux", label: "Linux", color: "#56ca80" },
    { key: "Windows", label: "Windows", color: "#9b94ee" },
  ];
  const ARCH_SERIES = [
    { key: "x64", label: "x64 (Intel / AMD)", color: "#52cdd2" },
    { key: "arm64", label: "arm64 (Apple silicon, ARM)", color: "#ecd36e" },
  ];
  const METRICS = ["tokens", "output", "turns"];
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const fmtDay = (day) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`;
  const fmtVal = (v, metric) => metric === "turns"
    ? Math.round(v).toLocaleString("en-US")
    : v >= 1e9 ? (v / 1e9).toFixed(2) + "B"
    : v >= 1e6 ? (v / 1e6 >= 10 ? (v / 1e6).toFixed(0) : (v / 1e6).toFixed(1)) + "M"
    : v >= 1e3 ? Math.round(v / 1e3) + "K"
    : String(Math.round(v));
  /** A real calendar day as YYYY-MM-DD (not just the shape: 2026-99-99 is not one). */
  const isDay = (v) => {
    if (typeof v !== "string" || !DAY.test(v)) return false;
    const t = Date.parse(`${v}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
  };
  const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const pick = (obj, series) => Object.fromEntries(series.map((s) => [s.key, num(obj && obj[s.key])]));

  /** Keeps only what the charts read: known keys, real days and non-negative numbers. */
  function clean(raw) {
    const d = raw && typeof raw === "object" ? raw : {};
    const days = (Array.isArray(d.days) ? d.days : []).filter((r) => r && isDay(r.day))
      .map((r) => ({ day: r.day, ...Object.fromEntries(METRICS.map((m) => [m, pick(r[m], LAB_SERIES)])) }))
      .sort((a, b) => a.day.localeCompare(b.day));
    const platformDays = (Array.isArray(d.platformDays) ? d.platformDays : []).filter((r) => r && isDay(r.day))
      .map((r) => ({ day: r.day, os: pick(r.os, OS_SERIES), arch: pick(r.arch, ARCH_SERIES) }))
      .sort((a, b) => a.day.localeCompare(b.day));
    const last = [days.at(-1)?.day, platformDays.at(-1)?.day].filter(Boolean).sort().at(-1) ?? null;
    const generated = typeof d.generatedAt === "string" && isDay(d.generatedAt.slice(0, 10)) ? d.generatedAt.slice(0, 10) : null;
    // The newest day is still being counted when the file was made that same UTC day.
    return { days, platformDays, latestDay: last, partialDay: last && last === generated ? last : null };
  }

  /** The rows of the last `range` calendar days up to the newest day (0 or Infinity: every row). */
  function inRange(rows, range, latestDay) {
    if (!latestDay || !Number.isFinite(range) || range <= 0) return rows;
    const from = new Date(Date.parse(`${latestDay}T00:00:00Z`) - (range - 1) * 86400000).toISOString().slice(0, 10);
    return rows.filter((r) => r.day >= from);
  }

  /** Each day's values and shares of that day's total. */
  function parse(rows, series) {
    return rows.map((r) => {
      const vals = series.map((s) => num(r.values[s.key]));
      const total = vals.reduce((a, b) => a + b, 0);
      return { day: r.day, total, vals, pcts: vals.map((v) => (total ? (100 * v) / total : 0)) };
    }).filter((r) => Number.isFinite(r.total) && r.total > 0);
  }

  /** Sidebar numbers: volume and share over the window, and the shift in points between its first and last
   * full days (3-day averages when there are enough days; the partial newest day is left out). */
  function ranking(parsed, series, partialDay) {
    const sums = series.map((_, i) => parsed.reduce((acc, r) => acc + r.vals[i], 0));
    const grand = sums.reduce((a, b) => a + b, 0) || 1;
    const full = parsed.filter((r) => r.day !== partialDay);
    const win = Math.min(3, Math.floor(full.length / 2));
    const avg = (rows, i) => rows.reduce((acc, r) => acc + r.pcts[i], 0) / rows.length;
    return series.map((s, i) => ({
      ...s,
      total: sums[i],
      share: (100 * sums[i]) / grand,
      shift: win >= 1 ? avg(full.slice(-win), i) - avg(full.slice(0, win), i) : null,
    })).sort((a, b) => b.share - a.share);
  }

  /** The page's key findings, from complete days only: every token counted, how many days that covers, and the
   * lab with the most tokens over the last 7 calendar days with its share. Nulls when there is nothing to say. */
  function findings(data) {
    const d = data && typeof data === "object" ? data : {};
    const sumOf = (r) => LAB_SERIES.reduce((acc, s) => acc + num(r.tokens && r.tokens[s.key]), 0);
    const days = (Array.isArray(d.days) ? d.days : []).filter((r) => r && isDay(r.day) && r.day !== d.partialDay && sumOf(r) > 0);
    const totalTokens = days.reduce((acc, r) => acc + sumOf(r), 0);
    const latestDay = days.length ? days[days.length - 1].day : null;
    const week = inRange(days, 7, latestDay);
    const weekTotal = week.reduce((acc, r) => acc + sumOf(r), 0);
    const leader = LAB_SERIES.map((s) => ({ ...s, total: week.reduce((acc, r) => acc + num(r.tokens && r.tokens[s.key]), 0) }))
      .sort((a, b) => b.total - a.total)[0];
    return {
      totalTokens: Number.isFinite(totalTokens) && totalTokens > 0 ? totalTokens : null,
      days: days.length,
      firstDay: days.length ? days[0].day : null,
      latestDay,
      weekFrom: week.length ? week[0].day : null,
      leader: leader && weekTotal > 0 && Number.isFinite(weekTotal)
        ? { key: leader.key, label: leader.label, color: leader.color, share: (100 * leader.total) / weekTotal }
        : null,
    };
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const svgEl = (tag, attrs, text) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, String(v));
    if (text !== undefined) node.textContent = text;
    return node;
  };

  /**
   * One chart and its sidebar. cfg: { svg, tooltip, ranks, contextLeft, contextRight, height }.
   * update({ rows: [{ day, values }], series, style: "area"|"bar", metric: "tokens"|"output"|"turns"|null, partialDay, context })
   */
  function createPanel(cfg) {
    const { svg, tooltip, ranks, contextLeft, contextRight, height } = cfg;
    const state = { parsed: [], series: [], style: "area", metric: null, partialDay: null, hoverDay: null, hoverKey: null, pinnedKey: null, geom: null, upper: [], layer: null };
    const focus = () => state.hoverKey ?? state.pinnedKey;

    function applyFocus() {
      const key = focus();
      for (const node of svg.querySelectorAll(".slop-band")) {
        node.setAttribute("fill-opacity", key ? (key === node.dataset.key ? "0.94" : "0.14") : node.dataset.base);
      }
      for (const row of ranks.querySelectorAll(".slop-rank")) {
        row.classList.toggle("focused", key === row.dataset.key);
        row.classList.toggle("dimmed", Boolean(key && key !== row.dataset.key));
        row.setAttribute("aria-pressed", String(state.pinnedKey === row.dataset.key));
      }
      const hint = ranks.querySelector(".slop-hint");
      if (hint) hint.textContent = state.pinnedKey ? "Pinned · click again or press Esc to reset" : "Click a row to isolate · hover the chart for each day";
    }

    function renderRanks() {
      const { parsed, series, metric, partialDay } = state;
      if (!parsed.length) { ranks.replaceChildren(); return; }
      const volume = Boolean(metric);
      const head = volume
        ? `<div class="slop-rank-head"><span>${parsed.length}-day averages</span><span>${metric === "turns" ? "Turns" : "Volume"}</span><span>Share</span></div>`
        : `<div class="slop-rank-head two-col"><span>${parsed.length}-day averages</span><span>Share</span></div>`;
      const rows = ranking(parsed, series, partialDay).map((item, i) => {
        const shift = item.shift !== null && Math.abs(item.shift) >= 0.1
          ? `<small class="${item.shift > 0 ? "up" : "dn"}">${item.shift > 0 ? "+" : "−"}${Math.abs(item.shift).toFixed(1)}pp</small>` : "";
        return `<button type="button" class="slop-rank${volume ? "" : " two-col"}" data-key="${esc(item.key)}" aria-pressed="false">`
          + `<span class="slop-rank-num">${i + 1}</span>`
          + `<span class="slop-rank-name" style="color:${item.color}"><span class="slop-logo">${LOGOS[item.key] || ""}</span><span>${esc(item.label)}</span>`
          + `<i class="slop-rank-bar" style="width:${Math.max(0, Math.min(100, item.share)).toFixed(1)}%;background:${item.color}"></i></span>`
          + (volume ? `<span class="slop-rank-metric">${fmtVal(item.total, metric)}</span>` : "")
          + `<span class="slop-rank-share"><span>${item.share.toFixed(1)}%</span>${shift}</span></button>`;
      }).join("");
      ranks.innerHTML = `${head}<div class="slop-ranks">${rows}</div><div class="slop-hint"></div>`;
      for (const row of ranks.querySelectorAll(".slop-rank")) {
        const key = row.dataset.key;
        row.addEventListener("mouseenter", () => { state.hoverKey = key; applyFocus(); });
        row.addEventListener("mouseleave", () => { state.hoverKey = null; applyFocus(); });
        row.addEventListener("focus", () => { state.hoverKey = key; applyFocus(); });
        row.addEventListener("blur", () => { state.hoverKey = null; applyFocus(); });
        row.addEventListener("click", () => { state.pinnedKey = state.pinnedKey === key ? null : key; applyFocus(); });
      }
      applyFocus();
    }

    function drawCursor(pointerY) {
      if (!state.layer || !state.geom) return;
      state.layer.replaceChildren();
      const { parsed, series, style, metric, partialDay, upper, geom } = state;
      const r = parsed[state.hoverDay];
      if (!r) { if (tooltip) tooltip.hidden = true; return; }
      const n = parsed.length;
      const x = style === "area" && n >= 2 ? geom.xAt(state.hoverDay) : geom.padL + (state.hoverDay + 0.5) * (geom.plotW / n);
      state.layer.appendChild(svgEl("line", { x1: x, x2: x, y1: geom.padT, y2: geom.padT + geom.plotH, class: "slop-cursor" }));
      series.forEach((s, i) => {
        if (r.pcts[i] < 0.2) return;
        state.layer.appendChild(svgEl("circle", { cx: x, cy: geom.yAt(upper[i][state.hoverDay]), r: 3.5, fill: s.color, stroke: "#0b0a12", "stroke-width": 1.6, class: "slop-dot" }));
      });
      if (!tooltip) return;
      const lines = series.map((s, i) => ({ s, p: r.pcts[i], v: r.vals[i] })).filter((l) => l.p > 0.05).sort((a, b) => b.p - a.p)
        .map((l) => `<div class="slop-tt-r"><span class="slop-tt-l" style="color:${l.s.color}"><span class="slop-logo">${LOGOS[l.s.key] || ""}</span>${esc(l.s.label)}</span>`
          + `<span class="slop-tt-v"><b>${l.p.toFixed(1)}%</b>${metric ? ` · ${fmtVal(l.v, metric)}` : ""}</span></div>`).join("");
      tooltip.innerHTML = `<div class="slop-tt-h"><span>${fmtDay(r.day)}${r.day === partialDay ? "*" : ""}</span><span>${metric ? fmtVal(r.total, metric) : "100%"}</span></div>${lines}`;
      tooltip.hidden = false;
      // Beside the cursor, flipping to its left past the middle, and following it up and down.
      const box = svg.getBoundingClientRect();
      const px = (x / geom.W) * box.width;
      const gap = 14;
      const w = tooltip.offsetWidth, h = tooltip.offsetHeight;
      const left = px + gap + w > box.width ? px - gap - w : px + gap;
      const top = Math.max(0, Math.min(box.height - h, (pointerY ?? box.height / 3) - h / 2));
      tooltip.style.left = `${Math.max(0, left)}px`;
      tooltip.style.top = `${top}px`;
    }

    function draw() {
      svg.replaceChildren();
      const { parsed, series, style, partialDay } = state;
      const W = Math.max(280, Math.round(svg.getBoundingClientRect().width) || 640), H = height;
      const padL = 40, padR = 12, padT = 12, padB = 26;
      const plotW = W - padL - padR, plotH = H - padT - padB, n = parsed.length;
      const xAt = (i) => (n > 1 ? padL + (i / (n - 1)) * plotW : padL + plotW / 2);
      const yAt = (pct) => padT + (1 - pct / 100) * plotH;
      svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
      state.geom = { W, H, padL, padT, plotW, plotH, xAt, yAt };
      for (const t of [0, 25, 50, 75, 100]) {
        svg.appendChild(svgEl("line", { x1: padL, x2: W - padR, y1: yAt(t), y2: yAt(t), class: "slop-gridline" }));
        svg.appendChild(svgEl("text", { x: padL - 9, y: yAt(t) + 4, "text-anchor": "end" }, `${t}%`));
      }
      if (!n) {
        svg.appendChild(svgEl("text", { x: padL + plotW / 2, y: padT + plotH / 2, "text-anchor": "middle", class: "slop-empty" }, "No public numbers for this range yet"));
        state.layer = null;
        if (tooltip) tooltip.hidden = true;
        return;
      }
      const ticks = [...new Set(W > 520 && n >= 8 ? [0, Math.round((n - 1) / 4), Math.round((n - 1) / 2), Math.round(((n - 1) * 3) / 4), n - 1] : [0, Math.round((n - 1) / 2), n - 1])];
      for (const i of ticks) {
        const x = style === "area" && n >= 2 ? xAt(i) : padL + (i + 0.5) * (plotW / n);
        const anchor = n === 1 ? "middle" : i === 0 ? "start" : i === n - 1 ? "end" : "middle";
        svg.appendChild(svgEl("text", { x, y: H - 4, "text-anchor": anchor }, fmtDay(parsed[i].day) + (parsed[i].day === partialDay ? "*" : "")));
      }
      const lower = series.map(() => []), upper = series.map(() => []);
      for (const r of parsed) {
        let acc = 0;
        series.forEach((_, i) => { lower[i].push(acc); acc += r.pcts[i]; upper[i].push(Math.min(100, acc)); });
      }
      state.upper = upper;
      if (style === "area" && n >= 2) {
        series.forEach((s, i) => {
          if (!parsed.some((r) => r.pcts[i] > 0)) return;
          const top = parsed.map((_, d) => `${d ? "L" : "M"}${xAt(d).toFixed(1)},${yAt(upper[i][d]).toFixed(1)}`).join(" ");
          const bottom = parsed.map((_, d) => d).reverse().map((d) => `L${xAt(d).toFixed(1)},${yAt(lower[i][d]).toFixed(1)}`).join(" ");
          svg.appendChild(svgEl("path", { d: `${top} ${bottom} Z`, fill: s.color, "fill-opacity": 0.8, stroke: "#0b0a12", "stroke-width": 0.75, class: "slop-band", "data-key": s.key, "data-base": 0.8 }));
        });
      } else {
        const step = plotW / n, barW = Math.max(5, Math.min(36, step * 0.76));
        parsed.forEach((r, d) => {
          const base = r.day === partialDay ? 0.64 : 0.86;
          series.forEach((s, i) => {
            if (r.pcts[i] <= 0) return;
            const yTop = yAt(upper[i][d]), yBottom = yAt(lower[i][d]);
            svg.appendChild(svgEl("rect", { x: padL + d * step + (step - barW) / 2, y: yTop, width: barW, height: Math.max(0.8, yBottom - yTop), fill: s.color, "fill-opacity": base, class: "slop-band", "data-key": s.key, "data-base": base }));
          });
        });
      }
      state.layer = svgEl("g", { class: "slop-cursor-layer" });
      svg.appendChild(state.layer);
      applyFocus();
      drawCursor();
    }

    const dayAt = (ev) => {
      const box = svg.getBoundingClientRect(), { W, padL, plotW } = state.geom;
      const n = state.parsed.length;
      const frac = Math.max(0, Math.min(1, ((((ev.clientX - box.left) / box.width) * W) - padL) / plotW));
      return state.style === "area" && n >= 2 ? Math.round(frac * (n - 1)) : Math.min(n - 1, Math.floor(frac * n));
    };
    svg.addEventListener("pointermove", (ev) => {
      if (!state.parsed.length || !state.geom) return;
      state.hoverDay = dayAt(ev);
      drawCursor(ev.clientY - svg.getBoundingClientRect().top);
    });
    svg.addEventListener("pointerleave", () => { state.hoverDay = null; drawCursor(); });
    svg.addEventListener("keydown", (ev) => {
      if (!state.parsed.length || (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight")) return;
      ev.preventDefault();
      const at = state.hoverDay ?? state.parsed.length - 1;
      state.hoverDay = Math.max(0, Math.min(state.parsed.length - 1, at + (ev.key === "ArrowRight" ? 1 : -1)));
      drawCursor();
    });
    svg.addEventListener("blur", () => { state.hoverDay = null; drawCursor(); });
    document.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape" || (!state.pinnedKey && !state.hoverKey && state.hoverDay === null)) return;
      state.pinnedKey = null; state.hoverKey = null; state.hoverDay = null;
      applyFocus(); drawCursor();
    });
    if (typeof ResizeObserver === "function") {
      let width = 0;
      new ResizeObserver(() => { const w = Math.round(svg.getBoundingClientRect().width); if (w && w !== width) { width = w; draw(); } }).observe(svg);
    }

    return {
      update(next) {
        state.series = next.series;
        state.style = next.style;
        state.metric = next.metric || null;
        state.partialDay = next.partialDay || null;
        state.parsed = parse(next.rows, next.series);
        state.hoverDay = null;
        state.hoverKey = null;
        if (state.pinnedKey && !state.series.some((s) => s.key === state.pinnedKey)) state.pinnedKey = null;
        if (contextLeft && next.context) contextLeft.textContent = next.context;
        if (contextRight) contextRight.textContent = state.parsed.length ? `${fmtDay(state.parsed[0].day)} – ${fmtDay(state.parsed.at(-1).day)} · UTC` : "";
        draw();
        renderRanks();
      },
    };
  }

  /** Underline tabs: marks the clicked button active and passes its data-* values on. */
  function bindTabs(root, onChange) {
    const buttons = [...root.querySelectorAll("button")];
    for (const button of buttons) {
      button.setAttribute("aria-pressed", String(button.classList.contains("active")));
      button.addEventListener("click", () => {
        for (const b of buttons) { b.classList.toggle("active", b === button); b.setAttribute("aria-pressed", String(b === button)); }
        onChange(button.dataset);
      });
    }
  }

  /** The published aggregate from this site, trying /welcome/stats/ when /stats/ isn't there. */
  async function load(urls = ["/stats/data.json", "/welcome/stats/data.json"]) {
    for (const url of urls) {
      try {
        const response = await fetch(url, { credentials: "omit", cache: "no-cache" });
        if (response.ok) return clean(await response.json());
      } catch { /* try the next one */ }
    }
    return clean(null);
  }

  const lede = (metric) => metric === "tokens" ? "total tokens (input + output)" : metric === "output" ? "output tokens" : "model turns";
  const api = { LOGOS, LAB_SERIES, OS_SERIES, ARCH_SERIES, clean, inRange, parse, ranking, findings, fmtDay, fmtVal, lede, createPanel, bindTabs, load };
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof window === "object") window.ThreebotStats = api;
})();
