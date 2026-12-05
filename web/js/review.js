// Game review: evals, move classification (incl. great/brilliant), accuracy.
// Same rules as chesslens/analysis.py; accuracy follows lichess' published formulas.
import { Chess } from "../vendor/chess.js";

export const ANALYSIS_VERSION = 2;
export const MOVE_CLASSES = ["brilliant", "great", "best", "excellent", "good", "inaccuracy", "mistake", "blunder", "forced"];
const LOSS_CLASSES = [[2, "excellent"], [5, "good"], [10, "inaccuracy"], [20, "mistake"], [Infinity, "blunder"]];
const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 1000 };

// ------------------------------------------------------------------ math

export function winPct(cp) {
  cp = Math.max(-1000, Math.min(1000, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}

function moveAccuracy(before, after) {
  const loss = Math.max(0, before - after);
  return Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669 + 1));
}

function stdev(xs) {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length);
}

function gameAccuracy(whiteWins, accs, whiteFirst) {
  const n = accs.length;
  if (!n) return [null, null];
  const ws = Math.max(2, Math.min(8, Math.floor(n / 10)));
  const windows = [];
  for (let k = 0; k < Math.min(ws - 2, n); k++) windows.push(whiteWins.slice(0, ws));
  for (let i = 0; i + ws <= whiteWins.length; i++) windows.push(whiteWins.slice(i, i + ws));
  const weights = windows.slice(0, n).map((w) => Math.max(0.5, Math.min(12, stdev(w))));
  while (weights.length < n) weights.push(1);
  return [true, false].map((white) => {
    const idx = [...Array(n).keys()].filter((i) => ((i % 2 === 0) === whiteFirst) === white);
    if (!idx.length) return null;
    const a = idx.map((i) => accs[i]), w = idx.map((i) => weights[i]);
    const weighted = a.reduce((s, x, k) => s + x * w[k], 0) / w.reduce((s, x) => s + x, 0);
    const harmonic = a.length / a.reduce((s, x) => s + 1 / Math.max(x, 0.5), 0);
    return Math.round(((weighted + harmonic) / 2) * 10) / 10;
  });
}

// scores are {cp} | {mate} from the side to move; mate 0 = side to move is mated
const stmCp = (s) => ("mate" in s ? (s.mate > 0 ? 100000 - s.mate : -100000 - s.mate) : s.cp);
const povCp = (s, stm, color) => (stm === color ? stmCp(s) : -stmCp(s));

function whiteJson(s, stm) {
  if ("mate" in s) {
    if (s.mate === 0) return { mate: 0, winner: stm === "w" ? "black" : "white" };
    return { mate: stm === "w" ? s.mate : -s.mate };
  }
  return { cp: stm === "w" ? s.cp : -s.cp };
}

// ------------------------------------------------------------------ static exchange evaluation

const sqIndex = (s) => (s.charCodeAt(0) - 97) + (s.charCodeAt(1) - 49) * 8;

function boardArray(fen) {
  const arr = new Array(64).fill(null);
  fen.split(" ")[0].split("/").forEach((row, i) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) { f += +ch; continue; }
      arr[(7 - i) * 8 + f] = { t: ch.toLowerCase(), c: ch === ch.toUpperCase() ? "w" : "b" };
      f++;
    }
  });
  return arr;
}

function attackers(arr, sq, color) {
  const out = [];
  const f = sq % 8, r = Math.floor(sq / 8);
  const at = (ff, rr) => (ff >= 0 && ff < 8 && rr >= 0 && rr < 8 ? rr * 8 + ff : -1);
  const is = (i, types) => i >= 0 && arr[i] && arr[i].c === color && types.includes(arr[i].t);
  const dr = color === "w" ? -1 : 1;  // pawns attack forward, so they sit behind the square
  for (const df of [-1, 1]) { const i = at(f + df, r + dr); if (is(i, "p")) out.push(i); }
  for (const [a, b] of [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]) {
    const i = at(f + a, r + b); if (is(i, "n")) out.push(i);
  }
  for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const i = at(f + a, r + b); if (is(i, "k")) out.push(i);
    const sliders = a && b ? "bq" : "rq";
    for (let k = 1; k < 8; k++) {
      const j = at(f + a * k, r + b * k);
      if (j < 0) break;
      if (arr[j]) { if (is(j, sliders)) out.push(j); break; }
    }
  }
  return out;
}

/** Material `side` wins by capturing on `sq` (0 if it doesn't pay), x-rays included. */
function see(arr, sq, side) {
  const target = arr[sq];
  if (!target) return 0;
  const att = attackers(arr, sq, side);
  if (!att.length) return 0;
  const frm = att.reduce((a, b) => (VALUE[arr[b].t] < VALUE[arr[a].t] ? b : a));
  const next = arr.slice();
  next[sq] = next[frm];
  next[frm] = null;
  return Math.max(0, VALUE[target.t] - see(next, sq, side === "w" ? "b" : "w"));
}

/** Net material the mover newly leaves to be won after `uci` (minor piece or bigger). */
function sacrificedMaterial(beforeFen, afterFen, afterLegal, uci) {
  const mover = beforeFen.split(" ")[1], opp = mover === "w" ? "b" : "w";
  const before = boardArray(beforeFen), after = boardArray(afterFen);
  const from = sqIndex(uci.slice(0, 2)), to = sqIndex(uci.slice(2, 4));
  let captured = before[to];
  if (!captured && before[from]?.t === "p" && from % 8 !== to % 8) captured = { t: "p" }; // en passant
  let gained = captured ? VALUE[captured.t] : 0;
  if (uci.length > 4) gained += VALUE[uci[4]] - 1;

  const targets = new Set(afterLegal.filter((m) => m.captured).map((m) => sqIndex(m.to)));
  let worst = 0;
  for (const sq of targets) {
    const p = after[sq];
    if (!p || p.c !== mover || p.t === "k" || VALUE[p.t] < 3) continue;
    const lost = see(after, sq, opp);
    // already hanging/trapped before this move and simply left there: not a new sacrifice
    if (sq !== to && before[sq] && before[sq].t === p.t && before[sq].c === p.c && see(before, sq, opp) >= lost) continue;
    worst = Math.max(worst, lost);
  }
  return worst - gained;
}

function isBrilliant(sacrificed, loss, winAfter, secondWin) {
  if (loss > 2 || winAfter < 50) return false;
  if (secondWin != null && secondWin >= 90) return false; // alternatives also crushing: sac not needed
  return sacrificed >= 2;
}

function isGreat({ isBest, winBefore, winAfter, secondWin, beforeFen, afterFen, uci, prevUci, isCapture }) {
  if (!isBest || secondWin == null) return false;
  if (winBefore - secondWin < 10 || secondWin > 70 || winAfter < 40) return false;
  if (isCapture) {
    if (prevUci && prevUci.slice(2, 4) === uci.slice(2, 4)) return false; // obvious recapture
    const to = sqIndex(uci.slice(2, 4));
    const cap = boardArray(beforeFen)[to];
    const opp = beforeFen.split(" ")[1] === "w" ? "b" : "w";
    if (cap && VALUE[cap.t] - see(boardArray(afterFen), to, opp) >= 2) return false; // free material
  }
  return true;
}

// ------------------------------------------------------------------ review

const toUci = (m) => m.from + m.to + (m.promotion || "");
const fromUci = (u) => ({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });

function pvToSan(fen, pv) {
  const b = new Chess(fen);
  const out = [];
  for (const u of pv) {
    try { out.push(b.move(fromUci(u)).san); } catch { break; }
  }
  return out;
}

export async function analyseGame(game, pool, depth = 16, progress) {
  const chess = new Chess(game.start_fen);
  const pos = [];
  const snap = () => {
    const legal = chess.moves({ verbose: true });
    pos.push({
      fen: chess.fen(), stm: chess.turn(), legal,
      terminal: chess.isCheckmate() ? "mate" : (chess.isStalemate() || chess.isInsufficientMaterial() || chess.isDrawByFiftyMoves()) ? "draw" : null,
    });
  };
  snap();
  const sans = [], captures = [];
  for (const u of game.moves) {
    const mv = chess.move(fromUci(u));
    sans.push(mv.san);
    captures.push(mv.isCapture());
    snap();
  }

  let total = pos.length, done = 0;
  const tick = () => { done++; progress?.(done, total); };

  // pass 1: every position
  const evals = await Promise.all(pos.map(async (p) => {
    let r;
    if (p.terminal === "mate") r = { score: { mate: 0 }, pv: [] };
    else if (p.terminal === "draw") r = { score: { cp: 0 }, pv: [] };
    else r = await pool.analyse(p.fen, depth);
    tick();
    return r;
  }));

  // pass 2: second-best score only where a great/brilliant is possible
  const sacs = {};
  const candidates = [];
  game.moves.forEach((u, i) => {
    const p = pos[i], e = evals[i];
    if (!e.pv.length || p.legal.length < 2) return;
    if (e.pv[0] === u && winPct(stmCp(e.score)) >= 40) { candidates.push(i); return; }
    const after = winPct(povCp(evals[i + 1].score, pos[i + 1].stm, p.stm));
    if (after < 50) return;
    sacs[i] = sacrificedMaterial(p.fen, pos[i + 1].fen, pos[i + 1].legal, u);
    if (sacs[i] >= 2) candidates.push(i);
  });
  total += candidates.length;
  await Promise.all(candidates.map(async (i) => {
    const rest = pos[i].legal.map(toUci).filter((u) => u !== evals[i].pv[0]);
    evals[i].second = (await pool.analyse(pos[i].fen, depth, rest)).score;
    tick();
  }));

  const positions = pos.map((p, i) => {
    const e = evals[i];
    const pvSan = pvToSan(p.fen, e.pv.slice(0, 8));
    return {
      fen: p.fen,
      eval: whiteJson(e.score, p.stm),
      best: e.pv[0] || null,
      best_san: pvSan[0] || null,
      pv: pvSan,
      white_win: Math.round(winPct(povCp(e.score, p.stm, "w")) * 10) / 10,
      second: e.second ? whiteJson(e.second, p.stm) : null,
    };
  });

  const counts = Object.fromEntries(MOVE_CLASSES.map((c) => [c, { white: 0, black: 0 }]));
  const accs = [];
  const moves = game.moves.map((uci, i) => {
    const p = pos[i], mover = p.stm;
    const before = winPct(stmCp(evals[i].score));
    const after = winPct(povCp(evals[i + 1].score, pos[i + 1].stm, mover));
    const isBest = positions[i].best === uci;
    const loss = isBest ? 0 : Math.max(0, before - after);
    const acc = moveAccuracy(before, before - loss);
    accs.push(acc);
    const secondWin = evals[i].second ? winPct(stmCp(evals[i].second)) : null;

    let cls;
    if (p.legal.length === 1) cls = "forced";
    else if (isBrilliant(sacs[i] ?? sacrificedMaterial(p.fen, pos[i + 1].fen, pos[i + 1].legal, uci), loss, after, secondWin)) cls = "brilliant";
    else if (isGreat({ isBest, winBefore: before, winAfter: after, secondWin, beforeFen: p.fen, afterFen: pos[i + 1].fen,
                       uci, prevUci: game.moves[i - 1], isCapture: captures[i] })) cls = "great";
    else if (isBest) cls = "best";
    else cls = LOSS_CLASSES.find(([lim]) => loss < lim)[1];

    const side = mover === "w" ? "white" : "black";
    counts[cls][side]++;
    return {
      ply: i + 1, uci, san: sans[i], color: side, class: cls,
      win_loss: Math.round(loss * 10) / 10, accuracy: Math.round(acc * 10) / 10,
      clock: game.clocks?.[i] ?? null,
    };
  });

  const [w, b] = gameAccuracy(positions.map((p) => p.white_win), accs, pos[0].stm === "w");
  return {
    version: ANALYSIS_VERSION,
    engine: pool.name,
    depth,
    positions,
    moves,
    accuracy: { white: w, black: b },
    counts,
  };
}
