// In-browser "backend". Answers the same /api/... calls the Python server does, so the UI
// works unchanged; the engine runs in Web Workers and data lives in IndexedDB.
import { Chess } from "../vendor/chess.js";
import * as cc from "./chesscom.js";
import * as db from "./db.js";
import { EnginePool } from "./engine.js";
import { analyseGame, ANALYSIS_VERSION } from "./review.js";

export const DEFAULT_DEPTH = 14;
let pool = null;
const getPool = () => (pool ||= new EnginePool());

/** Start downloading/compiling the engines early (e.g. when the user focuses the search box). */
export function warmup() { getPool(); }

/** Engine loading state for progress UIs: null until the pool is created. */
export const engineState = () => (pool ? { loaded: pool.loaded, size: pool.size } : null);

// ------------------------------------------------------------------ job queue

const jobs = new Map();
let queue = [];
let nextId = 1;
let running = false;

function submit(gameIds, depth, force, label, priority = false) {
  const job = { id: nextId++, label, total: gameIds.length, done: 0, failed: 0, current: null,
                current_progress: 0, status: gameIds.length ? "queued" : "done", errors: [], started: Date.now() / 1000 };
  jobs.set(job.id, job);
  const items = gameIds.map((gid) => ({ jid: job.id, gid, depth, force }));
  queue = priority ? [...items, ...queue] : [...queue, ...items];
  work();
  return { ...job };
}

async function needsAnalysis(gid, depth) {
  const a = await db.getAnalysis(gid);
  return !a || a.depth < depth || (a.version || 1) < ANALYSIS_VERSION;
}

async function work() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const { jid, gid, depth, force } = queue.shift();
      const job = jobs.get(jid);
      if (job.status === "cancelled") continue;
      job.status = "running";
      job.current = gid;
      job.current_progress = 0;
      try {
        if (force || (await needsAnalysis(gid, depth))) {
          const game = await db.getGame(gid);
          if (!game) throw new Error("game not imported");
          const p = getPool();
          job.phase = "engines";
          await p.ready;
          job.phase = "analysing";
          const r = await analyseGame(game, p, depth, (d, t) => { job.current_progress = d / t; });
          await db.putReview(gid, r, {
            version: r.version, depth: r.depth, white_acc: r.accuracy.white, black_acc: r.accuracy.black, counts: r.counts,
          });
        }
      } catch (e) {
        console.error(e);
        job.failed++;
        job.errors.push(`${gid}: ${e.message}`);
      }
      job.done++;
      job.current_progress = 1;
      if (job.done >= job.total && job.status !== "cancelled") { job.status = "done"; job.current = null; }
    }
  } finally {
    running = false;
  }
}

export const busy = () => queue.length > 0 || running;

// ------------------------------------------------------------------ handlers

async function importGame({ url }) {
  const game = await cc.fetchGameByUrl(url);
  await db.putGames([game]);
  return { id: game.id };
}

async function getGame(id) {
  const g = await db.getGame(id);
  if (!g) throw httpError(404, "game not found");
  const b = new Chess(g.start_fen);
  const positions = [{ fen: b.fen() }];
  const sans = [];
  for (const u of g.moves) {
    sans.push(b.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san);
    positions.push({ fen: b.fen() });
  }
  return { game: { ...g, sans }, positions, analysis: await db.getReview(id) };
}

async function syncPlayer(username, onProgress) {
  const archives = await cc.listArchives(username);
  const d = new Date();
  const current = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const todo = [];
  for (const a of archives) {
    if (a.endsWith(current) || a === archives[archives.length - 1] || !(await db.archiveFetched(a))) todo.push(a);
  }
  // 3 at a time: polite to chess.com, and each user's browser fetches its own data
  let i = 0, fetched = 0, newGames = 0;
  onProgress?.({ done: 0, total: todo.length, games: 0 });
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (i < todo.length) {
      const url = todo[i++];
      try {
        const games = await cc.fetchArchive(url);
        await db.putGames(games);
        await db.markArchive(url);
        newGames += games.length;
      } catch (e) { console.warn("archive failed", url, e); }
      onProgress?.({ done: ++fetched, total: todo.length, games: newGames });
    }
  }));
  return { months: archives.length, fetched_months: todo.length, games: (await db.playerGames(username)).length };
}

function outcome(res, meWhite) {
  if (res === "1/2-1/2") return "draw";
  if (res === "1-0" || res === "0-1") return (res === "1-0") === meWhite ? "win" : "loss";
  return "?";
}

async function playerGames(username, q) {
  const u = username.toLowerCase();
  let games = await db.playerGames(u);
  const tc = q.get("time_class");
  if (tc) games = games.filter((g) => g.time_class === tc);
  const limit = Math.min(+q.get("limit") || 50, 500), offset = +q.get("offset") || 0;
  const page = games.slice(offset, offset + limit);
  const an = await db.analysesFor(page.map((g) => g.id));
  return {
    total: games.length,
    games: page.map((g) => {
      const a = an.get(g.id);
      const meWhite = g.white_lc === u;
      return {
        id: g.id, url: g.url, white: g.white, black: g.black,
        white_elo: +g.headers.WhiteElo || null, black_elo: +g.headers.BlackElo || null,
        result: g.headers.Result, end_time: g.end_time, time_class: g.time_class, opening: g.opening,
        plies: g.moves.length, white_acc: a?.white_acc ?? null, black_acc: a?.black_acc ?? null,
        counts: a?.counts || null, depth: a?.depth ?? null,
        my_color: meWhite ? "white" : "black", outcome: outcome(g.headers.Result, meWhite),
      };
    }),
  };
}

async function analyzeAll(username, { depth, time_class, limit, force }) {
  let games = await db.playerGames(username);
  if (time_class) games = games.filter((g) => g.time_class === time_class);
  if (limit) games = games.slice(0, limit);
  const ids = [];
  for (const g of games) if (force || (await needsAnalysis(g.id, depth))) ids.push(g.id);
  return submit(ids, depth, !!force, `${username}: ${ids.length} games`);
}

async function playerStats(username, q) {
  const u = username.toLowerCase();
  let games = await db.playerGames(u);
  const tc = q.get("time_class");
  if (tc) games = games.filter((g) => g.time_class === tc);
  const an = await db.analysesFor(games.map((g) => g.id));
  const done = games.filter((g) => an.has(g.id)).reverse(); // oldest first

  let accSum = 0, accN = 0, oppSum = 0;
  const classes = {}, openings = {}, byTc = {}, trend = [];
  for (const g of done) {
    const a = an.get(g.id);
    const me = g.white_lc === u ? "white" : "black", opp = me === "white" ? "black" : "white";
    const acc = a[`${me}_acc`], oppAcc = a[`${opp}_acc`];
    for (const [k, v] of Object.entries(a.counts)) classes[k] = (classes[k] || 0) + v[me];
    const out = outcome(g.headers.Result, me === "white");
    if (acc != null) { accSum += acc; accN++; oppSum += oppAcc || 0; trend.push({ t: g.end_time, acc, outcome: out }); }
    const key = `${g.opening || "Unknown"} (${me})`;
    const o = (openings[key] ||= { name: key, games: 0, win: 0, draw: 0, loss: 0, acc_sum: 0 });
    o.games++; if (o[out] !== undefined) o[out]++; o.acc_sum += acc || 0;
    const t = (byTc[g.time_class || "?"] ||= { games: 0, acc_sum: 0 });
    t.games++; t.acc_sum += acc || 0;
  }
  const r1 = (x) => Math.round(x * 10) / 10;
  const ops = Object.values(openings).sort((a, b) => b.games - a.games).slice(0, 15)
    .map(({ acc_sum, ...o }) => ({ ...o, acc: r1(acc_sum / o.games) }));
  return {
    games: done.length,
    avg_accuracy: accN ? r1(accSum / accN) : null,
    avg_opp_accuracy: accN ? r1(oppSum / accN) : null,
    per_game: Object.fromEntries(Object.entries(classes).map(([k, v]) => [k, Math.round((v / Math.max(1, done.length)) * 100) / 100])),
    classes,
    trend: trend.slice(-200),
    openings: ops,
    by_time_class: Object.fromEntries(Object.entries(byTc).map(([k, v]) => [k, { games: v.games, acc: r1(v.acc_sum / v.games) }])),
  };
}

// ------------------------------------------------------------------ router

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

const ROUTES = [
  ["GET", /^\/api\/status$/, () => ({
    engine: getPoolName(), engines: Math.max(1, Math.min(12, (navigator.hardwareConcurrency || 4) - 1)), threads: 1, default_depth: DEFAULT_DEPTH,
  })],
  ["POST", /^\/api\/import$/, (m, q, body) => importGame(body)],
  ["GET", /^\/api\/games\/([\w-]+)$/, (m) => getGame(m[1])],
  ["POST", /^\/api\/analyze$/, (m, q, b) => submit(b.game_ids, clampDepth(b.depth), !!b.force, `${b.game_ids.length} game(s)`, true)],
  ["GET", /^\/api\/jobs$/, () => [...jobs.values()].filter((j) => j.status === "queued" || j.status === "running").map((j) => ({ ...j }))],
  ["GET", /^\/api\/jobs\/(\d+)$/, (m) => { const j = jobs.get(+m[1]); if (!j) throw httpError(404, "no such job"); return { ...j, engines: engineState() }; }],
  ["DELETE", /^\/api\/jobs\/(\d+)$/, (m) => {
    const j = jobs.get(+m[1]);
    if (j) { j.status = "cancelled"; queue = queue.filter((x) => x.jid !== j.id); }
    return { ok: true };
  }],
  ["POST", /^\/api\/player\/([\w-]+)\/sync$/, (m, q, b, opts) => syncPlayer(m[1], opts.onProgress)],
  ["GET", /^\/api\/player\/([\w-]+)\/games$/, (m, q) => playerGames(m[1], q)],
  ["POST", /^\/api\/player\/([\w-]+)\/analyze-all$/, (m, q, b) => analyzeAll(m[1], { ...b, depth: clampDepth(b.depth) })],
  ["GET", /^\/api\/player\/([\w-]+)\/stats$/, (m, q) => playerStats(m[1], q)],
];

const getPoolName = () => "Stockfish 19 lite (in your browser)";
const clampDepth = (d) => Math.max(8, Math.min(24, Math.round(+d || DEFAULT_DEPTH)));

export async function api(path, opts = {}) {
  const [p, qs] = path.split("?");
  const method = (opts.method || "GET").toUpperCase();
  for (const [m, re, fn] of ROUTES) {
    const match = m === method && re.exec(p);
    if (!match) continue;
    try {
      return await fn(match, new URLSearchParams(qs || ""), opts.body || {}, opts);
    } catch (e) {
      if (e instanceof cc.ChessComError) throw e;
      throw e.status ? e : new Error(e.message || String(e));
    }
  }
  throw httpError(404, `unknown route ${method} ${p}`);
}
