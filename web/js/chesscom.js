// chess.com data: single games via our /api/game proxy, player archives straight from
// the public API (it allows cross-origin requests, so no server is involved).
import { Chess } from "../vendor/chess.js";

const TCN = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?{~}(^)[_]@#$,./&-*++=";
const PROMO = "qnrbkp";
const GAME_URL_RE = /chess\.com\/(?:analysis\/)?(?:game\/)?(?:(live|daily)\/)?(?:game\/)?(\d{5,15})/i;
export const STANDARD_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

export class ChessComError extends Error {}

export function decodeTcn(tcn) {
  const out = [];
  for (let i = 0; i + 1 < tcn.length; i += 2) {
    const frm = TCN.indexOf(tcn[i]);
    let to = TCN.indexOf(tcn[i + 1]);
    if (frm < 0 || to < 0) throw new ChessComError("Corrupt move list");
    const mv = {};
    if (to > 63) {
      mv.promotion = PROMO[Math.floor((to - 64) / 3)];
      to = frm + (frm < 16 ? -8 : 8) + ((to - 1) % 3) - 1;
    }
    if (frm > 75) throw new ChessComError("Variant games with drops are not supported");
    mv.from = TCN[frm % 8] + (Math.floor(frm / 8) + 1);
    mv.to = TCN[to % 8] + (Math.floor(to / 8) + 1);
    out.push(mv);
  }
  return out;
}

/** Decode TCN and validate every move by replaying it. Returns UCI strings. */
export function tcnToUci(tcn, startFen) {
  const board = new Chess(startFen);
  return decodeTcn(tcn).map((m) => {
    let mv;
    try { mv = board.move(m); } catch { mv = null; }
    if (!mv) throw new ChessComError(`Could not decode move ${m.from}${m.to}`);
    return mv.from + mv.to + (mv.promotion || "");
  });
}

export function parseGameUrl(url) {
  url = url.trim();
  if (/^\d{5,15}$/.test(url)) return { kind: null, id: url };
  const m = GAME_URL_RE.exec(url);
  if (!m) throw new ChessComError("That doesn't look like a chess.com game link");
  return { kind: m[1] ? m[1].toLowerCase() : null, id: m[2] };
}

export function timeClass(tc) {
  if (!tc) return null;
  if (tc.includes("/")) return "daily";
  const [base, inc] = tc.split("+").map(Number);
  if (Number.isNaN(base)) return null;
  const total = base + 40 * (inc || 0);
  return total < 180 ? "bullet" : total < 600 ? "blitz" : "rapid";
}

function makeGame({ kind, id, url, headers, startFen, moves, clocks, endTime, timeClass: tcls }) {
  return {
    id: `${kind}-${id}`,
    url: url || `https://www.chess.com/game/${kind}/${id}`,
    headers,
    start_fen: startFen,
    moves,
    clocks,
    chess960: false,
    end_time: endTime ?? null,
    time_class: tcls ?? timeClass(headers.TimeControl),
    white: headers.White || "?",
    black: headers.Black || "?",
    white_lc: (headers.White || "").toLowerCase(),
    black_lc: (headers.Black || "").toLowerCase(),
    opening: openingName(headers),
  };
}

export function openingName(headers) {
  const url = headers.ECOUrl || "";
  const i = url.indexOf("/openings/");
  if (i < 0) return headers.ECO || null;
  const name = url.slice(i + 10).replace(/-/g, " ");
  const cut = name.search(/ \d/);  // drop move-sequence suffixes like "3.Nc3"
  return (cut > 0 ? name.slice(0, cut) : name).trim();
}

// ------------------------------------------------------------------ single game link

export async function fetchGameByUrl(url) {
  const { kind, id } = parseGameUrl(url);
  const q = new URLSearchParams({ id });
  if (kind) q.set("type", kind);
  const r = await fetch(`/api/game?${q}`);
  let body = null;
  try { body = await r.json(); } catch {}
  if (!r.ok) {
    if (r.status === 429) throw new ChessComError(body?.error || "Too many requests, wait a minute and try again");
    throw new ChessComError(body?.error || `Lookup failed (${r.status})`);
  }
  const g = body.game;
  if (g.type !== "chess") throw new ChessComError(`'${g.typeName || g.type}' isn't supported, only standard chess`);
  if (g.isFinished === false) throw new ChessComError("That game is still in progress");

  const headers = Object.fromEntries(Object.entries(g.pgnHeaders || {}).map(([k, v]) => [k, String(v)]));
  const startFen = headers.FEN || g.initialSetup || STANDARD_FEN;
  const moves = tcnToUci(g.moveList || "", startFen);
  let clocks = [];
  if (g.moveTimestamps && body.kind === "live") {
    clocks = String(g.moveTimestamps).split(",").map((x) => Number(x) / 10).slice(0, moves.length);
  }
  while (clocks.length < moves.length) clocks.push(null);
  return makeGame({ kind: body.kind, id: body.id, headers, startFen, moves, clocks, endTime: g.endTime });
}

// ------------------------------------------------------------------ archives by username

async function getJson(url) {
  let r;
  try {
    r = await fetch(url);
  } catch {
    throw new ChessComError("Couldn't reach chess.com (offline, or the request was blocked by an extension or network filter)");
  }
  if (r.status === 404) return null;
  if (r.status === 429) throw new ChessComError("chess.com is rate-limiting us, try again in a minute");
  if (!r.ok) throw new ChessComError(`chess.com request failed (${r.status})`);
  return r.json();
}

export async function listArchives(username) {
  const d = await getJson(`https://api.chess.com/pub/player/${encodeURIComponent(username.toLowerCase())}/games/archives`);
  if (!d) throw new ChessComError(`No chess.com user named '${username}'`);
  return d.archives || [];
}

export async function fetchArchive(url) {
  if (!url.startsWith("https://api.chess.com/pub/player/")) throw new ChessComError("Unexpected archive URL");
  const d = await getJson(url);
  const out = [];
  for (const raw of d?.games || []) {
    try {
      const g = gameFromArchive(raw);
      if (g) out.push(g);
    } catch { /* skip undecodable games */ }
  }
  return out;
}

const HEADER_RE = /^\[(\w+) "(.*)"\]$/gm;
const CLK_RE = /\[%clk (\d+):(\d+):(\d+(?:\.\d+)?)\]/g;

export function gameFromArchive(raw) {
  if (raw.rules !== "chess" || !raw.tcn) return null;
  const m = GAME_URL_RE.exec(raw.url || "");
  if (!m) return null;
  const headers = {};
  for (const [, k, v] of (raw.pgn || "").matchAll(HEADER_RE)) headers[k] = v;
  const startFen = raw.initial_setup || headers.FEN || STANDARD_FEN;
  const moves = tcnToUci(raw.tcn, startFen);
  const clocks = [...(raw.pgn || "").matchAll(CLK_RE)].map(([, h, mi, s]) => +h * 3600 + +mi * 60 + +s);
  while (clocks.length < moves.length) clocks.push(null);
  return makeGame({
    kind: (m[1] || "live").toLowerCase(), id: m[2], url: raw.url, headers, startFen, moves,
    clocks: clocks.slice(0, moves.length), endTime: raw.end_time, timeClass: raw.time_class,
  });
}
