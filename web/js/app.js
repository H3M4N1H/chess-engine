import { api, busy, DEFAULT_DEPTH, warmup } from "./backend.js";

const $ = (s, r = document) => r.querySelector(s);
const view = $("#view");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const CLASS_INFO = {
  brilliant: { sym: "!!", text: "is brilliant: a sound sacrifice" },
  great: { sym: "!", text: "is a great move: the only good move here" },
  best: { sym: "★", text: "is the best move" },
  excellent: { sym: "+", text: "is excellent" },
  good: { sym: "✓", text: "is good" },
  inaccuracy: { sym: "?!", text: "is an inaccuracy" },
  mistake: { sym: "?", text: "is a mistake" },
  blunder: { sym: "??", text: "is a blunder" },
  forced: { sym: "□", text: "is forced (only legal move)" },
};
// classes where showing "best was ..." would contradict the label (brilliant/great can be a
// hair below the engine's top choice at low depth)
const NO_ALTERNATIVE = ["forced", "brilliant", "great"];
const CLASS_ORDER = ["brilliant", "great", "best", "excellent", "good", "inaccuracy", "mistake", "blunder", "forced"];
const icon = (cls) => `<span class="icon c-${cls}" title="${cls}">${CLASS_INFO[cls].sym}</span>`;

const store = {
  get me() { return localStorage.getItem("me") || ""; },
  set me(v) { localStorage.setItem("me", v); },
  get recent() { try { return JSON.parse(localStorage.getItem("recent") || "[]"); } catch { return []; } },
  addRecent(u) { const r = [u, ...this.recent.filter((x) => x.toLowerCase() !== u.toLowerCase())].slice(0, 6); localStorage.setItem("recent", JSON.stringify(r)); },
  get depth() { return +(localStorage.getItem("depth") || DEFAULT_DEPTH); },
  set depth(v) { localStorage.setItem("depth", v); },
};

// keep the tab from being closed mid-analysis by accident
window.addEventListener("beforeunload", (e) => { if (busy()) { e.preventDefault(); e.returnValue = ""; } });

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 5000);
}

// thin animated bar at the top of the page while anything is loading
let loadingCount = 0;
const loading = {
  start() { loadingCount++; $("#topbar").classList.add("on"); },
  stop() { loadingCount = Math.max(0, loadingCount - 1); if (!loadingCount) $("#topbar").classList.remove("on"); },
};

function setButtonsBusy(text) {
  for (const b of document.querySelectorAll("#search button, #homeForm button")) {
    if (text) { b.dataset.label ??= b.textContent; b.disabled = true; b.innerHTML = `<span class="spinner on-accent"></span> ${text}`; }
    else if (b.dataset.label !== undefined) { b.disabled = false; b.textContent = b.dataset.label; delete b.dataset.label; }
  }
}

// start downloading/compiling Stockfish as soon as the user shows intent
let warmed = false;
const warm = () => { if (!warmed) { warmed = true; warmup(); } };
document.addEventListener("focusin", (e) => { if (e.target.matches("#q, #hq")) warm(); });

const looksLikeGame = (s) => /chess\.com\/.*\d{5,}/i.test(s) || /^\d{6,}$/.test(s.trim());

async function handleQuery(q) {
  q = q.trim();
  if (!q) return;
  if (looksLikeGame(q)) {
    warm();
    setButtonsBusy("Fetching game…");
    loading.start();
    try {
      const { id } = await api("/api/import", { method: "POST", body: { url: q } });
      location.hash = `#/game/${id}?auto=1`;
    } catch (e) { toast(e.message); }
    finally { setButtonsBusy(null); loading.stop(); }
  } else {
    const u = q.replace(/^.*chess\.com\/member\//i, "").replace(/[/?#].*$/, "");
    if (!/^[\w-]{3,25}$/.test(u)) return toast("That's neither a game link nor a valid username");
    location.hash = `#/player/${u}`;
  }
}

$("#search").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("#q").value;
  handleQuery(q).then(() => { $("#q").value = ""; });
});

// ---------------------------------------------------------------- router

let cleanup = null;
let inAppNavigations = 0; // >0 means history.back() stays inside the app

/** Back button: previous in-app page if there is one, otherwise a sensible parent. */
function goBack(fallback) {
  if (inAppNavigations > 0) history.back();
  else location.hash = fallback || (store.me ? `#/player/${store.me}` : "#/");
}

async function route() {
  if (cleanup) { cleanup(); cleanup = null; }
  const [path, query] = location.hash.slice(1).split("?");
  const params = new URLSearchParams(query || "");
  const parts = (path || "/").split("/").filter(Boolean);
  window.scrollTo(0, 0);
  if (parts[0] === "game" && parts[1]) return gameView(decodeURIComponent(parts[1]), params);
  if (parts[0] === "player" && parts[1]) return playerView(decodeURIComponent(parts[1]));
  if (parts[0] === "saved") return savedView(params);
  homeView();
}
window.addEventListener("hashchange", () => { inAppNavigations++; route(); });

api("/api/status").then((s) => { $("#engine").textContent = `${s.engine} · ${s.engines} engines`; }).catch(() => {});

// ---------------------------------------------------------------- home

function homeView() {
  const recent = store.recent;
  view.innerHTML = `
    <div class="home">
      <h1>Free game review for chess.com</h1>
      <p>Paste a game link to review it with Stockfish, or enter your username to analyse all your games.</p>
      <form class="big" id="homeForm">
        <input id="hq" placeholder="https://www.chess.com/game/live/123456789  or  your username" autofocus>
        <button class="primary">Analyse</button>
      </form>
      ${recent.length ? `<div class="recent">Recent: ${recent.map((u) => `<a href="#/player/${esc(u)}">${esc(u)}</a>`).join("")}</div>` : ""}
      <div id="homeSaved"></div>
      <ul>
        <li>Accuracy, best moves, inaccuracies, mistakes and blunders on every move</li>
        <li>Eval graph and engine lines, with arrows showing the better move</li>
        <li>Bulk-analyse your whole archive: accuracy trend, openings and error rates</li>
        <li>Stockfish runs in your browser. Unlimited, no account, your games stay on your device</li>
      </ul>
    </div>`;
  $("#homeForm").addEventListener("submit", (e) => { e.preventDefault(); handleQuery($("#hq").value); });
  api("/api/saved?limit=5").then((r) => {
    if (!r.total || !$("#homeSaved")) return;
    $("#homeSaved").innerHTML = `
      <div class="home-saved">
        <div class="home-saved-head"><b>Your analysed games</b><a href="#/saved">See all ${r.total} →</a></div>
        ${r.games.map((g) => `
          <a class="saved-row" href="#/game/${esc(g.id)}">
            <span><span class="dot white"></span>${esc(g.white)} <span class="muted">${esc(g.white_acc?.toFixed(1) ?? "–")}</span></span>
            <span class="muted">${esc(g.result || "")}</span>
            <span><span class="dot black"></span>${esc(g.black)} <span class="muted">${esc(g.black_acc?.toFixed(1) ?? "–")}</span></span>
            <span class="muted">${fmtDate(g.end_time)}</span>
          </a>`).join("")}
      </div>`;
  }).catch(() => {});
}

// ---------------------------------------------------------------- saved analyses

function savedView(params) {
  const st = { page: 0, per: 50 };
  view.innerHTML = `
    <div class="player-head">
      <button id="back" class="back">← Back</button>
      <h1>Saved analyses</h1>
      <span class="muted" id="savedCount"></span>
      <div class="actions">
        <button id="export">⇩ Export backup</button>
        <label class="button" for="importFile">⇧ Import backup</label>
        <input type="file" id="importFile" accept=".json,application/json" hidden>
      </div>
    </div>
    <div class="card muted small-note">Analyses are saved in this browser only. Use <b>Export backup</b> to keep a copy or move them to another device, and <b>Import backup</b> there.</div>
    <div class="card" id="savedList"><div class="progress indeterminate"><div></div></div></div>`;
  $("#back").onclick = () => goBack("#/");

  async function load() {
    const r = await api(`/api/saved?limit=${st.per}&offset=${st.page * st.per}`);
    $("#savedCount").textContent = `(${r.total})`;
    if (!r.total) {
      $("#savedList").innerHTML = `<div class="muted">Nothing saved yet. Paste a game link to analyse your first game.</div>`;
      return;
    }
    const pages = Math.ceil(r.total / st.per);
    $("#savedList").innerHTML = `
      <table class="list"><thead><tr><th>White</th><th>Black</th><th>Result</th><th>Accuracy</th><th title="brilliant / great / blunders (both players)">!! / ! / ??</th><th>Type</th><th>Played</th><th>Analysed</th><th></th></tr></thead>
      <tbody>${r.games.map((g) => {
        const c = g.counts || {};
        const both = (k) => (c[k] ? c[k].white + c[k].black : 0);
        return `<tr>
          <td>${esc(g.white)} <span class="muted">(${esc(g.white_elo ?? "?")})</span></td>
          <td>${esc(g.black)} <span class="muted">(${esc(g.black_elo ?? "?")})</span></td>
          <td>${esc(g.result || "")}</td>
          <td><b>${esc(g.white_acc?.toFixed(1) ?? "–")}</b> <span class="muted">/</span> <b>${esc(g.black_acc?.toFixed(1) ?? "–")}</b></td>
          <td class="mini"><span class="t-brilliant">${both("brilliant")}</span><span class="t-great">${both("great")}</span><span class="t-blunder">${both("blunder")}</span></td>
          <td><span class="pill">${esc(g.time_class || "")}</span></td>
          <td class="muted">${fmtDate(g.end_time)}</td>
          <td class="muted">${g.analysed_at ? fmtDate(g.analysed_at / 1000) : ""}</td>
          <td class="row-actions"><a href="#/game/${esc(g.id)}">Open</a><button class="link danger" data-del="${esc(g.id)}">Delete</button></td>
        </tr>`;
      }).join("")}</tbody></table>
      <div class="pager"><button id="pp" ${st.page === 0 ? "disabled" : ""}>‹ Prev</button><span class="muted">Page ${st.page + 1} / ${pages}</span><button id="np" ${st.page + 1 >= pages ? "disabled" : ""}>Next ›</button></div>`;
    $("#pp").onclick = () => { st.page--; load(); };
    $("#np").onclick = () => { st.page++; load(); };
  }

  // two-step delete: first click arms the button, second click (within 4s) deletes
  $("#savedList").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-del]");
    if (!b) return;
    if (!b.classList.contains("armed")) {
      b.classList.add("armed");
      b.textContent = "Confirm delete";
      setTimeout(() => { if (b.isConnected) { b.classList.remove("armed"); b.textContent = "Delete"; } }, 4000);
      return;
    }
    await api(`/api/saved/${encodeURIComponent(b.dataset.del)}`, { method: "DELETE" });
    toast("Deleted from this browser");
    load();
  });

  $("#export").onclick = async () => {
    $("#export").disabled = true;
    try {
      const data = await api("/api/export");
      const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `chesslens-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      toast(`Exported ${data.analyses.length} analysed games`);
    } catch (e) { toast(e.message); }
    $("#export").disabled = false;
  };

  $("#importFile").onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 300 * 1024 * 1024) return toast("That file is too large to be a ChessLens backup");
    loading.start();
    try {
      let data;
      try { data = JSON.parse(await file.text()); } catch { throw new Error("That file isn't valid JSON"); }
      const r = await api("/api/import-backup", { method: "POST", body: { data } });
      toast(`Imported ${r.analyses} analysed games`);
      st.page = 0;
      await load();
    } catch (err) { toast(err.message); }
    finally { loading.stop(); }
  };

  load().catch((e) => toast(e.message));
}

// ---------------------------------------------------------------- shared helpers

function fmtEval(ev) {
  if (!ev) return "";
  if ("mate" in ev) {
    if (ev.mate === 0) return ev.winner === "white" ? "1-0" : "0-1";
    return (ev.mate > 0 ? "" : "-") + "M" + Math.abs(ev.mate);
  }
  const v = ev.cp / 100;
  return (v > 0 ? "+" : "") + v.toFixed(Math.abs(v) >= 10 ? 0 : 1);
}

function fmtClock(s) {
  if (s == null) return "";
  if (s >= 3600 * 24) return `${Math.floor(s / 86400)}d`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const ss = s < 20 ? sec.toFixed(1).padStart(4, "0") : String(Math.floor(sec)).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function fmtDate(t) {
  if (!t) return "";
  return new Date(t * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

async function pollJob(jid, onUpdate) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const j = await api(`/api/jobs/${jid}`);
      onUpdate(j);
      if (j.status === "done" || j.status === "cancelled") return;
    } catch (e) { toast(e.message); return; }
    setTimeout(tick, 600);
  };
  tick();
  return () => { stopped = true; };
}

// ---------------------------------------------------------------- board

function parseFen(fen) {
  const rows = fen.split(" ")[0].split("/");
  const sq = {}; // "e4" -> "wP"
  rows.forEach((row, i) => {
    let f = 0;
    const rank = 8 - i;
    for (const ch of row) {
      if (/\d/.test(ch)) { f += +ch; continue; }
      const color = ch === ch.toUpperCase() ? "w" : "b";
      sq["abcdefgh"[f] + rank] = color + ch.toUpperCase();
      f++;
    }
  });
  return sq;
}

function renderBoard(el, { fen, flipped, lastMove, badge, arrows }) {
  const pieces = parseFen(fen);
  let html = "";
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const file = flipped ? 7 - c : c;
      const rank = flipped ? r + 1 : 8 - r;
      const name = "abcdefgh"[file] + rank;
      const light = (file + rank) % 2 === 1;
      const hl = lastMove && (lastMove.slice(0, 2) === name || lastMove.slice(2, 4) === name);
      let inner = "";
      if (pieces[name]) inner += `<img src="pieces/${pieces[name]}.svg" alt="${pieces[name]}" draggable="false">`;
      if (c === 0) inner += `<span class="coord r">${rank}</span>`;
      if (r === 7) inner += `<span class="coord f">${"abcdefgh"[file]}</span>`;
      if (badge && badge.square === name) inner += `<span class="badge c-${badge.cls}">${CLASS_INFO[badge.cls].sym}</span>`;
      html += `<div class="sq ${light ? "l" : "d"}${hl ? " hl" : ""}">${inner}</div>`;
    }
  }
  const center = (s) => {
    const f = s.charCodeAt(0) - 97, rk = +s[1];
    return [(flipped ? 7 - f : f) + 0.5, (flipped ? rk - 1 : 8 - rk) + 0.5];
  };
  let svg = `<svg class="arrows" viewBox="0 0 8 8"><defs>
    <marker id="ah-g" markerWidth="4" markerHeight="4" refX="2.2" refY="2" orient="auto"><path d="M0,0 L4,2 L0,4 z" fill="rgba(95,168,58,.9)"/></marker>
    <marker id="ah-b" markerWidth="4" markerHeight="4" refX="2.2" refY="2" orient="auto"><path d="M0,0 L4,2 L0,4 z" fill="rgba(60,130,220,.85)"/></marker>
  </defs>`;
  for (const a of arrows || []) {
    const [x1, y1] = center(a.uci.slice(0, 2)), [x2, y2] = center(a.uci.slice(2, 4));
    const len = Math.hypot(x2 - x1, y2 - y1), k = (len - 0.35) / len;
    const col = a.color === "blue" ? "rgba(60,130,220,.85)" : "rgba(95,168,58,.9)";
    svg += `<line x1="${x1}" y1="${y1}" x2="${x1 + (x2 - x1) * k}" y2="${y1 + (y2 - y1) * k}" stroke="${col}" stroke-width=".17" stroke-linecap="round" marker-end="url(#ah-${a.color === "blue" ? "b" : "g"})"/>`;
  }
  svg += "</svg>";
  el.innerHTML = html + svg;
}

// ---------------------------------------------------------------- game review

async function gameView(id, params) {
  warm();
  view.innerHTML = `
    <div class="review" aria-busy="true">
      <div class="board-col">
        <div class="skel" style="height:22px;width:40%"></div>
        <div class="board-wrap"><div class="evalbar skel"></div><div class="board skel"></div></div>
        <div class="skel" style="height:22px;width:40%"></div>
      </div>
      <div class="side">
        <div class="card"><div class="skel" style="height:90px"></div><div class="skel" style="height:150px;margin-top:12px"></div></div>
        <div class="card"><div class="skel" style="height:46px"></div></div>
        <div class="card"><div class="skel" style="height:110px"></div></div>
      </div>
    </div>`;
  loading.start();
  let data;
  try {
    data = await api(`/api/games/${encodeURIComponent(id)}`);
  } catch (e) {
    // A shared review link opened on another device: fetch the game from chess.com and analyse it here.
    const m = /^(live|daily)-(\d{5,15})$/.exec(id);
    if (e.status === 404 && m && !params.get("imported")) {
      try {
        await api("/api/import", { method: "POST", body: { url: `https://www.chess.com/game/${m[1]}/${m[2]}` } });
        loading.stop();
        params.set("auto", "1");
        params.set("imported", "1");
        history.replaceState(null, "", `#/game/${id}?${params}`);
        return gameView(id, params);
      } catch (err) { e = err; }
    }
    loading.stop();
    view.innerHTML = `<div class="card"><button id="back" class="back">← Back</button> Couldn't load game: ${esc(e.message)}</div>`;
    $("#back").onclick = () => goBack();
    return;
  }
  loading.stop();

  const g = data.game;
  const h = g.headers;
  const me = store.me.toLowerCase();
  const st = {
    ply: Math.max(0, Math.min(g.moves.length, +params.get("ply") || 0)),
    flipped: me && h.Black && h.Black.toLowerCase() === me,
    analysis: data.analysis,
    positions: data.positions,
  };
  const n = g.moves.length;

  view.innerHTML = `
    <div class="crumbs">
      <button id="back" class="back" title="Back (Backspace)">← Back</button>
      <span class="muted">${esc(h.White)} vs ${esc(h.Black)} · ${esc(h.Result || "")}${g.end_time ? " · " + fmtDate(g.end_time) : ""}</span>
      <span class="saved-badge" id="savedBadge" title="Saved in this browser"></span>
    </div>
    <div class="review">
      <div class="board-col">
        <div class="player-strip" id="pTop"></div>
        <div class="board-wrap">
          <div class="evalbar" id="evalbar"><div class="white"></div><div class="label"></div></div>
          <div class="board" id="board"></div>
        </div>
        <div class="player-strip" id="pBot"></div>
        <div class="controls">
          <button data-a="start" title="Start (Home)">⏮</button>
          <button data-a="prev" title="Previous (←)">◀</button>
          <button data-a="next" title="Next (→)">▶</button>
          <button data-a="end" title="End (End)">⏭</button>
          <button data-a="flip" title="Flip board (f)">⇅</button>
          <button data-a="err" title="Next inaccuracy/mistake/blunder (e)">Next error</button>
        </div>
      </div>
      <div class="side">
        <div class="card" id="summary"></div>
        <div class="card" id="explain"></div>
        <div class="card"><h3>Evaluation</h3><svg class="graph" id="graph" preserveAspectRatio="none"></svg></div>
        <div class="card"><h3>Moves <a class="muted" style="float:right;text-transform:none;letter-spacing:0" href="${esc(g.url)}" target="_blank" rel="noopener">open on chess.com ↗</a></h3><div class="moves" id="moves"></div></div>
      </div>
    </div>`;

  const board = $("#board");
  $("#back").onclick = () => goBack();

  function strip(color) {
    const name = color === "white" ? h.White : h.Black;
    const elo = color === "white" ? h.WhiteElo : h.BlackElo;
    // clock after the latest move made by this color
    let clock = null;
    for (let i = st.ply - 1; i >= 0; i--) {
      const isWhiteMove = (st.positions[i].fen.split(" ")[1] === "w");
      if ((color === "white") === isWhiteMove) { clock = g.clocks[i]; break; }
    }
    return `<span><span class="dot ${color}"></span> <a href="#/player/${esc(name)}">${esc(name)}</a> <span class="muted">(${esc(elo || "?")})</span></span>
            ${clock != null ? `<span class="clock">${fmtClock(clock)}</span>` : ""}`;
  }

  function renderSummary() {
    const a = st.analysis;
    const s = $("#summary");
    if (!a) {
      s.innerHTML = `<h3>Game review</h3>
        <div class="muted">${esc(h.White)} vs ${esc(h.Black)} · ${esc(h.Result)} · ${esc(h.Termination || "")}</div>
        <div id="analyseBox" style="margin-top:12px">
          <div class="analyse-cta">
            <label class="muted">Depth <select id="depth">${[12, 14, 16, 18, 20, 22].map((d) => `<option ${d === store.depth ? "selected" : ""}>${d}</option>`).join("")}</select></label>
            <button class="primary" id="go">Analyse with Stockfish</button>
          </div>
        </div>`;
      $("#go").onclick = () => startAnalysis(+$("#depth").value);
      return;
    }
    const acc = (v) => (v == null ? "–" : v.toFixed(1));
    const cnt = (c) => a.counts[c] || { white: 0, black: 0 };
    const rows = CLASS_ORDER.filter((c) => c !== "forced" || cnt("forced").white + cnt("forced").black > 0)
      .map((c) => `<tr><td class="t-${c}">${cnt(c).white}</td><td><span class="lbl">${icon(c)} ${c[0].toUpperCase() + c.slice(1)}</span></td><td class="t-${c}">${cnt(c).black}</td></tr>`).join("");
    const old = !a.version || a.version < 2;
    s.innerHTML = `
      <div class="acc-row">
        <div><div class="name">${esc(h.White)} <span class="elo">${esc(h.WhiteElo || "")}</span></div><div class="acc-box w">${acc(a.accuracy.white)}</div></div>
        <div class="vs">Accuracy<br>${esc(h.Result)}</div>
        <div><div class="name">${esc(h.Black)} <span class="elo">${esc(h.BlackElo || "")}</span></div><div class="acc-box b">${acc(a.accuracy.black)}</div></div>
      </div>
      <table class="counts">${rows}</table>
      <div class="muted" style="font-size:12px;margin-top:8px;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <span>${esc(a.engine)} · depth ${a.depth}</span>
        <span>${old ? `<a href="#" id="upgrade">re-analyse to find great/brilliant moves</a> · ` : ""}<a href="#" id="reanalyse">re-analyse deeper</a></span>
      </div>`;
    $("#reanalyse").onclick = (e) => { e.preventDefault(); startAnalysis(Math.min(30, a.depth + 4), true); };
    if (old) $("#upgrade").onclick = (e) => { e.preventDefault(); startAnalysis(a.depth, true); };
  }

  let stopPoll = null;
  async function startAnalysis(depth, force = false) {
    store.depth = depth;
    const s = $("#summary");
    s.innerHTML = `<h3>Analysing with Stockfish (depth ${depth})</h3>
      <div class="progress indeterminate"><div></div></div>
      <div class="muted" id="ptxt"><span class="spinner"></span> Starting…</div>`;
    loading.start();
    st.analysing = true;
    renderGraph();
    try {
      const job = await api("/api/analyze", { method: "POST", body: { game_ids: [id], depth, force } });
      stopPoll = await pollJob(job.id, async (j) => {
        const mine = j.current === id;
        const pct = j.status === "done" ? 100 : Math.round((mine ? j.current_progress : 0) * 100);
        const prog = $(".progress", s), bar = $(".progress > div", s), t = $("#ptxt");
        let text;
        if (j.status === "done") text = "Done";
        else if (!mine) text = "Waiting for other analyses to finish…";
        else if (j.phase === "engines" && j.engines) text = `Loading Stockfish… ${j.engines.loaded}/${j.engines.size} engines ready`;
        else text = pct ? `Analysing positions… ${pct}%` : "Analysing positions…";
        const determinate = mine && j.phase === "analysing" && pct > 0;
        if (prog) prog.classList.toggle("indeterminate", !determinate && j.status !== "done");
        if (bar) bar.style.width = determinate || j.status === "done" ? pct + "%" : "";
        if (t) t.innerHTML = j.status === "done" ? text : `<span class="spinner"></span> ${esc(text)}`;
        if (j.status === "done") {
          loading.stop();
          st.analysing = false;
          if (j.failed) { toast("Analysis failed: " + j.errors.join("; ")); }
          const d = await api(`/api/games/${encodeURIComponent(id)}`);
          st.analysis = d.analysis;
          renderAll();
        }
      });
    } catch (e) { loading.stop(); st.analysing = false; toast(e.message); renderSummary(); renderGraph(); }
  }

  function renderExplain() {
    const a = st.analysis;
    const ex = $("#explain");
    const pos = a ? a.positions[st.ply] : null;
    const evalTxt = pos ? `<span class="muted" style="float:right">${fmtEval(pos.eval)}</span>` : "";
    if (st.ply === 0) {
      ex.innerHTML = `<div class="explain"><div style="flex:1">${evalTxt}<b>Starting position</b>
        ${pos && pos.best_san ? `<div class="pv">Engine: ${esc(pos.pv.join(" "))}</div>` : `<div class="pv">Use ← → to step through the game.</div>`}</div></div>`;
      return;
    }
    const mvIdx = st.ply - 1;
    const [, side, , , , fullmove] = st.positions[mvIdx].fen.split(" ");
    const moveNo = `${fullmove}${side === "w" ? "." : "…"}`;
    if (!a) {
      ex.innerHTML = `<div class="explain"><div><b>${moveNo} ${esc(g.sans[mvIdx])}</b><div class="pv">Analyse the game to see evaluations.</div></div></div>`;
      return;
    }
    const m = a.moves[mvIdx];
    const prev = a.positions[mvIdx];
    let more = "";
    if (m.uci !== prev.best && !NO_ALTERNATIVE.includes(m.class) && prev.best_san) {
      more += `<div class="pv">Best was <b class="t-best">${esc(prev.best_san)}</b>${m.win_loss ? ` · lost ${m.win_loss}% win chance` : ""}<br>${esc(prev.pv.join(" "))}</div>`;
    }
    if (pos.pv && pos.pv.length) more += `<div class="pv">Now: ${esc(pos.pv.join(" "))}</div>`;
    ex.innerHTML = `<div class="explain">${icon(m.class)}<div style="flex:1">${evalTxt}<b class="t-${m.class}">${moveNo} ${esc(m.san)}</b> ${CLASS_INFO[m.class].text}${more}</div></div>`;
  }

  function renderGraph() {
    const svg = $("#graph");
    const a = st.analysis;
    const W = 1000, H = 100;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.classList.toggle("skel", !a && !!st.analysing);
    if (!a) {
      svg.innerHTML = st.analysing
        ? `<text x="${W / 2}" y="55" fill="#8a857b" font-size="14" text-anchor="middle">Analysing…</text>`
        : `<rect width="${W}" height="${H}" fill="#2c2a25"/><text x="${W / 2}" y="55" fill="#777" font-size="14" text-anchor="middle">Not analysed yet</text>`;
      return;
    }
    const xs = (i) => (n ? (i / n) * W : 0);
    const ys = (w) => H - (w / 100) * H;
    const pts = a.positions.map((p, i) => `${xs(i)},${ys(p.white_win)}`);
    let out = `<rect width="${W}" height="${H}" fill="#403d39"/>`;
    out += `<path d="M0,${H} L${pts.join(" L")} L${W},${H} Z" fill="#f0f0f0"/>`;
    out += `<line x1="0" x2="${W}" y1="${H / 2}" y2="${H / 2}" stroke="#888" stroke-width="1" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>`;
    a.moves.forEach((m, i) => {
      if (["inaccuracy", "mistake", "blunder"].includes(m.class)) {
        out += `<line x1="${xs(i + 1)}" x2="${xs(i + 1)}" y1="0" y2="${H}" stroke="var(--c-${m.class})" stroke-width="2" opacity=".55" vector-effect="non-scaling-stroke"/>`;
      }
    });
    out += `<line x1="${xs(st.ply)}" x2="${xs(st.ply)}" y1="0" y2="${H}" stroke="#81b64c" stroke-width="2.5" vector-effect="non-scaling-stroke"/>`;
    svg.innerHTML = out;
  }
  $("#graph").addEventListener("click", (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    go(Math.round(((e.clientX - r.left) / r.width) * n));
  });

  function renderMoves() {
    const a = st.analysis;
    const blackFirst = st.positions[0].fen.split(" ")[1] === "b";
    let html = "";
    let num = +st.positions[0].fen.split(" ")[5] || 1;
    const cell = (i) => {
      if (i < 0 || i >= n) return `<div class="m"></div>`;
      const cls = a ? a.moves[i].class : null;
      const showIcon = cls && cls !== "good" && cls !== "excellent";
      return `<div class="m${st.ply === i + 1 ? " cur" : ""}" data-ply="${i + 1}">${showIcon ? icon(cls) : ""}<span class="${cls ? "t-" + cls : ""}" style="${cls && ["best", "good", "excellent", "forced"].includes(cls) ? "color:inherit" : ""}">${esc(g.sans[i])}</span></div>`;
    };
    let i = blackFirst ? -1 : 0;
    for (; i < n; i += 2) {
      html += `<div class="n">${num}.</div>${cell(i)}${cell(i + 1)}`;
      num++;
    }
    const box = $("#moves");
    box.innerHTML = html;
    const cur = $(".m.cur", box);
    if (cur) {
      const top = cur.offsetTop - box.offsetTop;
      if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - 30) box.scrollTop = top - box.clientHeight / 2;
    }
  }
  $("#moves").addEventListener("click", (e) => { const m = e.target.closest("[data-ply]"); if (m) go(+m.dataset.ply); });

  function renderBoardState() {
    const a = st.analysis;
    const fen = st.positions[st.ply].fen;
    const last = st.ply > 0 ? g.moves[st.ply - 1] : null;
    let badge = null;
    const arrows = [];
    if (a && st.ply > 0) {
      const m = a.moves[st.ply - 1];
      badge = { square: m.uci.slice(2, 4), cls: m.class };
      const prevBest = a.positions[st.ply - 1].best;
      if (m.uci !== prevBest && !NO_ALTERNATIVE.includes(m.class) && prevBest) arrows.push({ uci: prevBest, color: "green" });
    }
    renderBoard(board, { fen, flipped: st.flipped, lastMove: last, badge, arrows });

    const bar = $("#evalbar");
    const pos = a ? a.positions[st.ply] : null;
    const ww = pos ? pos.white_win : 50;
    bar.style.height = board.offsetHeight + "px";
    bar.style.transform = st.flipped ? "rotate(180deg)" : "";
    $(".white", bar).style.height = ww + "%";
    const lab = $(".label", bar);
    lab.textContent = pos ? fmtEval(pos.eval).replace(/^[+-]/, "") : "";
    const whiteAhead = ww >= 50;
    lab.style.color = whiteAhead ? "#222" : "#eee";
    lab.style.top = whiteAhead ? "auto" : "4px";
    lab.style.bottom = whiteAhead ? "4px" : "auto";
    if (st.flipped) lab.style.transform = "rotate(180deg)";
    else lab.style.transform = "";

    $("#pTop").innerHTML = strip(st.flipped ? "white" : "black");
    $("#pBot").innerHTML = strip(st.flipped ? "black" : "white");
  }

  function renderAll() {
    $("#savedBadge").textContent = st.analysis ? "✓ Saved" : "";
    renderSummary();
    renderPosition();
  }
  function renderPosition() {
    renderBoardState();
    renderExplain();
    renderGraph();
    renderMoves();
  }

  function go(p) {
    st.ply = Math.max(0, Math.min(n, p));
    renderPosition();
  }

  function nextError() {
    if (!st.analysis) return;
    const bad = ["inaccuracy", "mistake", "blunder"];
    for (let k = 1; k <= n; k++) {
      const p = ((st.ply + k - 1) % n) + 1;
      if (bad.includes(st.analysis.moves[p - 1].class)) return go(p);
    }
  }

  document.querySelector(".controls").addEventListener("click", (e) => {
    const a = e.target.closest("button")?.dataset.a;
    if (a === "start") go(0);
    if (a === "prev") go(st.ply - 1);
    if (a === "next") go(st.ply + 1);
    if (a === "end") go(n);
    if (a === "flip") { st.flipped = !st.flipped; renderPosition(); }
    if (a === "err") nextError();
  });
  const onKey = (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    if (e.key === "ArrowLeft") { go(st.ply - 1); e.preventDefault(); }
    else if (e.key === "ArrowRight") { go(st.ply + 1); e.preventDefault(); }
    else if (e.key === "ArrowUp" || e.key === "Home") { go(0); e.preventDefault(); }
    else if (e.key === "ArrowDown" || e.key === "End") { go(n); e.preventDefault(); }
    else if (e.key === "f") { st.flipped = !st.flipped; renderPosition(); }
    else if (e.key === "e") nextError();
    else if (e.key === "Backspace") { e.preventDefault(); goBack(); }
  };
  const onResize = () => renderBoardState();
  window.addEventListener("keydown", onKey);
  window.addEventListener("resize", onResize);
  cleanup = () => {
    window.removeEventListener("keydown", onKey);
    window.removeEventListener("resize", onResize);
    if (stopPoll) stopPoll();
  };

  renderAll();
  if (!st.analysis && params.get("auto")) startAnalysis(store.depth);
}

// ---------------------------------------------------------------- player dashboard

async function playerView(username) {
  store.me = username;
  store.addRecent(username);
  const st = { tc: "", page: 0, per: 50, stopPoll: null, refreshTimer: null };

  view.innerHTML = `
    <div class="player-head">
      <h1>${esc(username)}</h1>
      <a class="muted" href="https://www.chess.com/member/${esc(username)}" target="_blank" rel="noopener">chess.com ↗</a>
      <select id="tc">
        <option value="">All time controls</option><option value="bullet">Bullet</option><option value="blitz">Blitz</option>
        <option value="rapid">Rapid</option><option value="daily">Daily</option>
      </select>
      <div class="actions">
        <button id="sync">↻ Sync games</button>
        <select id="limit"><option value="20">Last 20 games</option><option value="50">Last 50</option><option value="100" selected>Last 100</option><option value="500">Last 500</option><option value="">All games</option></select>
        <select id="adepth">${[12, 14, 16, 18, 20].map((d) => `<option value="${d}" ${d === store.depth ? "selected" : ""}>Depth ${d}</option>`).join("")}</select>
        <button class="primary" id="all">Analyse all</button>
      </div>
    </div>
    <div class="card hidden" id="jobCard"></div>
    <div id="statsBox"></div>
    <div class="card">
      <h3>Games <span id="gcount" class="muted" style="text-transform:none;letter-spacing:0"></span></h3>
      <div id="glist"><div class="progress indeterminate"><div></div></div><span class="spinner"></span> <span class="muted sync-msg">Fetching your games from chess.com…</span></div>
    </div>`;

  async function sync() {
    $("#sync").disabled = true;
    $("#sync").innerHTML = `<span class="spinner"></span> Syncing…`;
    loading.start();
    try {
      const r = await api(`/api/player/${encodeURIComponent(username)}/sync`, {
        method: "POST",
        onProgress: ({ done, total, games }) => {
          $("#sync").innerHTML = `<span class="spinner"></span> ${done}/${total} months`;
          const gl = $("#glist .sync-msg");
          if (gl) gl.textContent = `Fetching your games from chess.com… ${done}/${total} months · ${games} games`;
        },
      });
      $("#sync").textContent = `↻ Sync games`;
      if (!r.games) $("#glist").innerHTML = `<div class="muted">No standard or Chess960 games found for this user.</div>`;
    } catch (e) {
      toast(e.message);
      $("#glist").innerHTML = `<div class="muted">${esc(e.message)}</div>`;
      $("#sync").textContent = `↻ Sync games`;
    }
    loading.stop();
    $("#sync").disabled = false;
    await Promise.all([loadGames(), loadStats()]);
  }

  async function loadGames() {
    const r = await api(`/api/player/${encodeURIComponent(username)}/games?limit=${st.per}&offset=${st.page * st.per}${st.tc ? "&time_class=" + st.tc : ""}`);
    $("#gcount").textContent = `(${r.total})`;
    if (!r.total) return;
    const rows = r.games.map((g) => {
      const meW = g.my_color === "white";
      const opp = meW ? g.black : g.white, oppElo = meW ? g.black_elo : g.white_elo;
      const myElo = meW ? g.white_elo : g.black_elo;
      const myAcc = meW ? g.white_acc : g.black_acc;
      const oppAcc = meW ? g.black_acc : g.white_acc;
      const c = g.counts;
      const side = g.my_color;
      const goodies = c ? [["brilliant", "!!"], ["great", "!"]].filter(([k]) => c[k] && c[k][side]).map(([k, sym]) => `<span class="t-${k}" title="${k}">${c[k][side]}${sym}</span>`).join("") : "";
      const errs = c ? `<span class="mini">${goodies ? goodies + "<span class=muted>·</span>" : ""}<span class="t-inaccuracy">${c.inaccuracy[side]}</span><span class="t-mistake">${c.mistake[side]}</span><span class="t-blunder">${c.blunder[side]}</span></span>` : "";
      return `<tr>
        <td><span class="res ${g.outcome}">${g.outcome === "win" ? "W" : g.outcome === "loss" ? "L" : g.outcome === "draw" ? "D" : "?"}</span></td>
        <td><span class="dot ${g.my_color}"></span>${esc(myElo ?? "")}</td>
        <td><a href="#/player/${esc(opp)}">${esc(opp)}</a> <span class="muted">(${esc(oppElo ?? "?")})</span></td>
        <td><span class="pill">${esc(g.time_class || "")}</span></td>
        <td class="muted" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(g.opening || "")}">${esc(g.opening || "")}</td>
        <td>${myAcc != null ? `<b>${myAcc.toFixed(1)}</b> <span class="muted">vs ${oppAcc?.toFixed(1) ?? "–"}</span>` : `<span class="muted">–</span>`}</td>
        <td title="inaccuracies / mistakes / blunders">${errs}</td>
        <td class="muted">${Math.ceil(g.plies / 2)}</td>
        <td class="muted">${fmtDate(g.end_time)}</td>
        <td><a href="#/game/${esc(g.id)}${c ? "" : "?auto=1"}">${c ? "Review" : "Analyse"}</a></td>
      </tr>`;
    }).join("");
    const pages = Math.ceil(r.total / st.per);
    $("#glist").innerHTML = `
      <table class="list"><thead><tr><th></th><th>You</th><th>Opponent</th><th>Type</th><th>Opening</th><th>Accuracy</th><th title="brilliant/great · inaccuracies / mistakes / blunders">!! ! · ?! ? ??</th><th>Moves</th><th>Date</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table>
      <div class="pager"><button id="pp" ${st.page === 0 ? "disabled" : ""}>‹ Prev</button><span class="muted">Page ${st.page + 1} / ${pages}</span><button id="np" ${st.page + 1 >= pages ? "disabled" : ""}>Next ›</button></div>`;
    $("#pp").onclick = () => { st.page--; loadGames(); };
    $("#np").onclick = () => { st.page++; loadGames(); };
  }

  async function loadStats() {
    const s = await api(`/api/player/${encodeURIComponent(username)}/stats${st.tc ? "?time_class=" + st.tc : ""}`);
    const box = $("#statsBox");
    if (!s.games) {
      box.innerHTML = `<div class="card muted" style="margin-bottom:14px">No analysed games yet. Hit <b>Analyse all</b> to review your games in bulk, or open any game below.</div>`;
      return;
    }
    const pg = s.per_game;
    box.innerHTML = `
      <div class="stat-grid">
        <div class="stat"><div class="k">Analysed games</div><div class="v">${s.games}</div></div>
        <div class="stat"><div class="k">Your avg accuracy</div><div class="v">${s.avg_accuracy ?? "–"}</div></div>
        <div class="stat"><div class="k">Opponents' avg</div><div class="v muted">${s.avg_opp_accuracy ?? "–"}</div></div>
        <div class="stat"><div class="k">Brilliant moves</div><div class="v t-brilliant">${s.classes.brilliant ?? 0}</div></div>
        <div class="stat"><div class="k">Great moves</div><div class="v t-great">${s.classes.great ?? 0}</div></div>
        <div class="stat"><div class="k">Blunders / game</div><div class="v t-blunder">${(pg.blunder ?? 0).toFixed(2)}</div></div>
        <div class="stat"><div class="k">Mistakes / game</div><div class="v t-mistake">${(pg.mistake ?? 0).toFixed(2)}</div></div>
        <div class="stat"><div class="k">Inaccuracies / game</div><div class="v t-inaccuracy">${(pg.inaccuracy ?? 0).toFixed(2)}</div></div>
      </div>
      <div class="two">
        <div class="card"><h3>Accuracy over time <span class="muted" style="text-transform:none;letter-spacing:0">(green win · red loss · grey draw · line = 10-game avg)</span></h3><svg class="trend" id="trend" preserveAspectRatio="none"></svg></div>
        <div class="card"><h3>By time control</h3>
          <table class="list">${Object.entries(s.by_time_class).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="muted">${v.games} games</td><td><b>${v.acc}</b></td></tr>`).join("")}</table>
        </div>
      </div>
      <div class="card" style="margin-bottom:14px"><h3>Openings (most played)</h3>
        <table class="list"><thead><tr><th>Opening</th><th>Games</th><th>Win / Draw / Loss</th><th style="width:30%"></th><th>Avg accuracy</th></tr></thead><tbody>
        ${s.openings.map((o) => `<tr><td>${esc(o.name)}</td><td>${o.games}</td><td><span class="t-best">${o.win}</span> / <span class="muted">${o.draw}</span> / <span class="t-blunder">${o.loss}</span></td>
          <td><div class="bar-mini"><div style="width:${Math.round((o.win / o.games) * 100)}%"></div></div></td><td><b>${o.acc}</b></td></tr>`).join("")}
        </tbody></table></div>`;
    drawTrend(s.trend);
  }

  function drawTrend(trend) {
    const svg = $("#trend");
    const W = 1000, H = 160;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    if (trend.length < 2) { svg.innerHTML = ""; return; }
    const x = (i) => 10 + (i / (trend.length - 1)) * (W - 20);
    const y = (a) => H - 8 - (a / 100) * (H - 16);
    let out = "";
    for (const g of [50, 75, 90]) out += `<line x1="0" x2="${W}" y1="${y(g)}" y2="${y(g)}" stroke="#3a3731" vector-effect="non-scaling-stroke"/><text x="2" y="${y(g) - 2}" fill="#77736a" font-size="10">${g}</text>`;
    const col = { win: "#5fa83a", loss: "#d23c33", draw: "#8f8a80" };
    trend.forEach((t, i) => { out += `<circle cx="${x(i)}" cy="${y(t.acc)}" r="3" fill="${col[t.outcome] || "#888"}" opacity=".75"/>`; });
    const avg = trend.map((_, i) => { const w = trend.slice(Math.max(0, i - 9), i + 1); return w.reduce((s, t) => s + t.acc, 0) / w.length; });
    out += `<polyline fill="none" stroke="#e8e6e1" stroke-width="2" vector-effect="non-scaling-stroke" points="${avg.map((a, i) => `${x(i)},${y(a)}`).join(" ")}"/>`;
    svg.innerHTML = out;
  }

  function showJob(j) {
    const card = $("#jobCard");
    card.classList.remove("hidden");
    const pct = j.total ? ((j.done + (j.status === "running" ? j.current_progress : 0)) / j.total) * 100 : 100;
    const running = j.status === "running" || j.status === "queued";
    const starting = running && (j.phase !== "analysing" || pct === 0);
    const enginesTxt = j.phase === "engines" && j.engines ? `Loading Stockfish… ${j.engines.loaded}/${j.engines.size} engines ready · ` : "";
    card.innerHTML = `<h3>${running ? "Analysing" : j.status === "done" ? "Finished" : "Cancelled"}: ${esc(j.label)}</h3>
      <div class="progress${starting ? " indeterminate" : ""}"><div style="${starting ? "" : `width:${pct.toFixed(1)}%`}"></div></div>
      <div style="display:flex;justify-content:space-between;align-items:center" class="muted">
        <span>${running ? '<span class="spinner"></span> ' : ""}${enginesTxt}${j.done} / ${j.total} games${j.failed ? ` · ${j.failed} failed` : ""}${j.status === "running" && j.total && !enginesTxt ? ` · ~${eta(j)} left` : ""}</span>
        ${running ? `<button id="cancel">Cancel</button>` : ""}
      </div>`;
    if (running) $("#cancel").onclick = () => api(`/api/jobs/${j.id}`, { method: "DELETE" });
  }
  function eta(j) {
    const elapsed = Date.now() / 1000 - j.started;
    const prog = j.done + j.current_progress;
    if (prog < 0.3) return "…";
    const left = (elapsed / prog) * (j.total - prog);
    return left > 3600 ? `${(left / 3600).toFixed(1)}h` : left > 60 ? `${Math.round(left / 60)}m` : `${Math.round(left)}s`;
  }

  async function trackJob(jid) {
    if (st.stopPoll) st.stopPoll();
    let lastDone = -1;
    st.stopPoll = await pollJob(jid, (j) => {
      showJob(j);
      if (j.done !== lastDone) {
        lastDone = j.done;
        // refresh the table + stats every few finished games
        if (j.done % 5 === 0 || j.status !== "running") { loadGames(); loadStats(); }
      }
    });
  }

  $("#tc").onchange = (e) => { st.tc = e.target.value; st.page = 0; loadGames(); loadStats(); };
  $("#sync").onclick = sync;
  $("#all").onclick = async () => {
    const depth = +$("#adepth").value;
    store.depth = depth;
    const lim = $("#limit").value;
    try {
      const j = await api(`/api/player/${encodeURIComponent(username)}/analyze-all`, {
        method: "POST", body: { depth, time_class: st.tc || null, limit: lim ? +lim : null },
      });
      if (!j.total) return toast("Everything in that range is already analysed.");
      showJob({ ...j, status: "queued" });
      trackJob(j.id);
    } catch (e) { toast(e.message); }
  };

  cleanup = () => { if (st.stopPoll) st.stopPoll(); };

  // resume a running bulk job for this user, if any
  api("/api/jobs").then((list) => {
    const j = list.find((x) => x.label.toLowerCase().startsWith(username.toLowerCase() + ":"));
    if (j) trackJob(j.id);
  });
  sync();
}

route();
