"""Stockfish-powered game review: evals, best moves, move classification, accuracy.

Accuracy and win% follow lichess' published formulas
(https://lichess.org/page/accuracy), so numbers are comparable to lichess and in
the same ballpark as chess.com's CAPS (which is proprietary).
"""

from __future__ import annotations

import math
import os
import queue
import shutil
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable

import chess
import chess.engine

from .chesscom import Game

ROOT = Path(__file__).resolve().parent.parent

# Win-percentage drop (from the mover's point of view) thresholds.
CLASSES = [  # (max_loss_exclusive, label)
    (2.0, "excellent"),
    (5.0, "good"),
    (10.0, "inaccuracy"),
    (20.0, "mistake"),
    (math.inf, "blunder"),
]


MOVE_CLASSES = ["brilliant", "great", "best", "excellent", "good", "inaccuracy", "mistake", "blunder", "forced"]
ANALYSIS_VERSION = 2  # v2: MultiPV 2, adds great/brilliant

PIECE_VALUE = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3, chess.ROOK: 5, chess.QUEEN: 9, chess.KING: 1000}


def see(board: chess.Board, square: chess.Square) -> int:
    """Static exchange evaluation: material the side to move wins by capturing on `square`
    (0 if capturing doesn't pay). Plays out the sequence of cheapest captures, x-rays included."""
    target = board.piece_at(square)
    attackers = board.attackers(board.turn, square)
    if target is None or not attackers:
        return 0
    frm = min(attackers, key=lambda sq: PIECE_VALUE[board.piece_type_at(sq)])
    b = board.copy(stack=False)
    piece = b.remove_piece_at(frm)
    b.set_piece_at(square, piece)
    b.turn = not b.turn
    return max(0, PIECE_VALUE[target.piece_type] - see(b, square))


def sacrificed_material(before: chess.Board, after: chess.Board, move: chess.Move) -> int:
    """Net material the mover leaves to be won after `move` (opponent to move in `after`).

    Checks every piece of the mover worth >= a minor piece: if the opponent can legally
    capture it and come out ahead on the exchange, that's material being sacrificed.
    Material grabbed by `move` itself is subtracted (Bxh7+ wins a pawn, gives a bishop).
    """
    mover = before.turn
    captured = before.piece_at(move.to_square)
    if before.is_en_passant(move):
        captured = chess.Piece(chess.PAWN, not mover)
    gained = PIECE_VALUE[captured.piece_type] if captured else 0
    if move.promotion:
        gained += PIECE_VALUE[move.promotion] - 1

    # what the opponent could already win before this move (as if we passed)
    passed = before.copy(stack=False)
    passed.push(chess.Move.null())

    capture_targets = {m.to_square for m in after.legal_moves if after.is_capture(m)}
    worst = 0
    for sq in capture_targets:
        p = after.piece_at(sq)
        if p is None or p.color != mover or PIECE_VALUE[p.piece_type] < 3 or p.piece_type == chess.KING:
            continue
        lost = see(after, sq)
        # a piece that was already hanging/trapped and simply left there isn't a new sacrifice
        if sq != move.to_square and before.piece_at(sq) == p and see(passed, sq) >= lost:
            continue
        worst = max(worst, lost)
    return worst - gained


def is_brilliant(before: chess.Board, after: chess.Board, move: chess.Move, loss: float,
                 win_before: float, win_after: float, second_win: float | None) -> bool:
    """A sound sacrifice: a top move that gives up >= 2 points of material (a minor piece
    or more), after which the mover still stands well, and the position wasn't already so
    won that any move would do."""
    if loss > 2.0 or win_after < 50:
        return False
    if second_win is not None and second_win >= 90:
        return False  # alternatives also keep a crushing position (~+6): the sac wasn't needed
    return sacrificed_material(before, after, move) >= 2


def is_great(before: chess.Board, after: chess.Board, move: chess.Move, prev_move: chess.Move | None,
             is_best: bool, win_before: float, win_after: float, second_win: float | None) -> bool:
    """The only good move: engine's top choice, every alternative is clearly worse and
    gives away a good position, and it isn't an obvious recapture or free material."""
    if not is_best or second_win is None:
        return False
    if win_before - second_win < 10 or second_win > 70 or win_after < 40:
        return False
    if before.is_capture(move):
        if prev_move is not None and move.to_square == prev_move.to_square:
            return False  # obvious recapture
        captured = before.piece_at(move.to_square)
        if captured and PIECE_VALUE[captured.piece_type] - see(after, move.to_square) >= 2:
            return False  # just taking material that was left hanging
    return True


def find_stockfish() -> str:
    env = os.environ.get("STOCKFISH_PATH")
    if env and Path(env).exists():
        return env
    for p in sorted((ROOT / "bin").glob("stockfish*")):
        if p.is_file() and os.access(p, os.X_OK):
            return str(p)
    found = shutil.which("stockfish")
    if found:
        return found
    raise RuntimeError("Stockfish not found. Run ./scripts/get-stockfish.sh or set STOCKFISH_PATH.")


class EnginePool:
    """A few Stockfish processes so positions of a game are analysed in parallel."""

    def __init__(self, engines: int | None = None, threads: int | None = None, hash_mb: int = 32):
        # Many single-threaded engines beat few multi-threaded ones here: positions are
        # independent, and Stockfish's thread scaling is sublinear (benchmarked 4x faster).
        cpus = os.cpu_count() or 2
        self.size = engines or int(os.environ.get("CHESSLENS_ENGINES", 0)) or max(1, min(16, cpus))
        self.threads = threads or int(os.environ.get("CHESSLENS_THREADS", 0)) or 1
        self.path = find_stockfish()
        self._q: queue.Queue[chess.engine.SimpleEngine] = queue.Queue()
        for _ in range(self.size):
            eng = chess.engine.SimpleEngine.popen_uci(self.path)
            eng.configure({"Threads": self.threads, "Hash": hash_mb})
            self._q.put(eng)
        self._exec = ThreadPoolExecutor(max_workers=self.size)
        self.name = self._peek_name()

    def _peek_name(self) -> str:
        eng = self._q.get()
        try:
            return eng.id.get("name", "Stockfish")
        finally:
            self._q.put(eng)

    def analyse(self, board: chess.Board, limit: chess.engine.Limit,
                root_moves: list[chess.Move] | None = None) -> chess.engine.InfoDict:
        eng = self._q.get()
        try:
            # fresh game per position: no stale hash bias
            return eng.analyse(board, limit, root_moves=root_moves, game=object())
        except chess.engine.EngineTerminatedError:
            eng = chess.engine.SimpleEngine.popen_uci(self.path)
            eng.configure({"Threads": self.threads})
            return eng.analyse(board, limit, root_moves=root_moves)
        finally:
            self._q.put(eng)

    def map(self, fn, items):
        return self._exec.map(fn, items)

    def close(self):
        while not self._q.empty():
            try:
                self._q.get_nowait().quit()
            except Exception:
                pass
        self._exec.shutdown(wait=False)


# --------------------------------------------------------------------------- math

def win_pct(cp: float) -> float:
    """Win chance (0-100) for the side whose centipawn score this is."""
    cp = max(-1000.0, min(1000.0, cp))
    return 50 + 50 * (2 / (1 + math.exp(-0.00368208 * cp)) - 1)


def move_accuracy(win_before: float, win_after: float) -> float:
    loss = max(0.0, win_before - win_after)
    return max(0.0, min(100.0, 103.1668 * math.exp(-0.04354 * loss) - 3.1669 + 1))


def _stdev(xs: list[float]) -> float:
    m = sum(xs) / len(xs)
    return math.sqrt(sum((x - m) ** 2 for x in xs) / len(xs))


def game_accuracy(white_wins: list[float], accs: list[float], white_first: bool) -> tuple[float | None, float | None]:
    """lichess game accuracy: mean of volatility-weighted mean and harmonic mean."""
    n = len(accs)
    if n == 0:
        return None, None
    ws = max(2, min(8, n // 10))
    windows = [white_wins[:ws]] * min(ws - 2, n) + [white_wins[i:i + ws] for i in range(0, len(white_wins) - ws + 1)]
    weights = [max(0.5, min(12.0, _stdev(w))) for w in windows[:n]]
    weights += [1.0] * (n - len(weights))

    result = []
    for color_is_white in (True, False):
        idx = [i for i in range(n) if ((i % 2 == 0) == white_first) == color_is_white]
        if not idx:
            result.append(None)
            continue
        a = [accs[i] for i in idx]
        w = [weights[i] for i in idx]
        weighted = sum(x * y for x, y in zip(a, w)) / sum(w)
        harmonic = len(a) / sum(1 / max(x, 0.5) for x in a)
        result.append(round((weighted + harmonic) / 2, 1))
    return result[0], result[1]


def score_json(score: chess.engine.PovScore) -> dict:
    w = score.white()
    if w.is_mate():
        m = w.mate()
        if m == 0:  # game over by checkmate: encode who delivered it via sign
            return {"mate": 0, "winner": "white" if w.score(mate_score=100000) > 0 else "black"}
        return {"mate": m}
    return {"cp": w.score()}


def score_cp(score: chess.engine.PovScore, color: chess.Color) -> float:
    return score.pov(color).score(mate_score=100000)


# --------------------------------------------------------------------------- review

def analyse_game(
    game: Game,
    pool: EnginePool,
    depth: int = 16,
    progress: Callable[[int, int], None] | None = None,
) -> dict:
    board = chess.Board(game.start_fen, chess960=game.chess960)
    boards = [board.copy()]
    sans = []
    for uci in game.moves:
        mv = chess.Move.from_uci(uci)
        sans.append(board.san(mv))
        board.push(mv)
        boards.append(board.copy())

    total = len(boards)
    done = 0
    lock = threading.Lock()
    limit = chess.engine.Limit(depth=depth)

    def tick():
        nonlocal done
        with lock:
            done += 1
            if progress:
                progress(done, total)

    def evaluate(b: chess.Board) -> dict:
        if b.is_checkmate():
            # side to move is mated
            res = {"score": chess.engine.PovScore(chess.engine.Mate(0), b.turn), "pv": []}
        elif b.is_stalemate() or b.is_insufficient_material() or b.is_fifty_moves():
            res = {"score": chess.engine.PovScore(chess.engine.Cp(0), b.turn), "pv": []}
        else:
            info = pool.analyse(b, limit)
            res = {"score": info["score"], "pv": info.get("pv", [])[:8], "depth": info.get("depth")}
        tick()
        return res

    # pass 1: evaluate every position
    evals = list(pool.map(evaluate, boards))

    # pass 2: the second-best move's score, needed only where a great/brilliant is possible.
    # Searching with the best move excluded costs the same as one normal search; running
    # MultiPV 2 everywhere would double the total time.
    def is_candidate(i: int) -> bool:
        b, uci, e = boards[i], game.moves[i], evals[i]
        if not e["pv"] or b.legal_moves.count() < 2:
            return False
        mover = b.turn
        if e["pv"][0].uci() == uci and win_pct(score_cp(e["score"], mover)) >= 40:
            return True  # possible "great"
        after = win_pct(score_cp(evals[i + 1]["score"], mover))
        return after >= 50 and sacrificed_material(b, boards[i + 1], chess.Move.from_uci(uci)) >= 2

    candidates = [i for i in range(len(game.moves)) if is_candidate(i)]
    total += len(candidates)

    def second_best(i: int):
        b, best = boards[i], evals[i]["pv"][0]
        info = pool.analyse(b, limit, root_moves=[m for m in b.legal_moves if m != best])
        tick()
        return info.get("score")

    for i, sc in zip(candidates, pool.map(second_best, candidates)):
        evals[i]["second"] = sc

    positions = []
    for b, e in zip(boards, evals):
        pv_san = []
        tmp = b.copy()
        for mv in e["pv"]:
            if mv not in tmp.legal_moves:
                break
            pv_san.append(tmp.san(mv))
            tmp.push(mv)
        positions.append({
            "fen": b.fen(),
            "eval": score_json(e["score"]),
            "best": e["pv"][0].uci() if e["pv"] else None,
            "best_san": pv_san[0] if pv_san else None,
            "pv": pv_san,
            "white_win": round(win_pct(score_cp(e["score"], chess.WHITE)), 1),
            "second": score_json(e["second"]) if e.get("second") is not None else None,
        })

    moves = []
    accs = []
    counts = {c: {"white": 0, "black": 0} for c in MOVE_CLASSES}
    for i, uci in enumerate(game.moves):
        b = boards[i]
        mover = b.turn
        before = win_pct(score_cp(evals[i]["score"], mover))
        after = win_pct(score_cp(evals[i + 1]["score"], mover))
        is_best = positions[i]["best"] == uci
        loss = 0.0 if is_best else max(0.0, before - after)
        acc = move_accuracy(before, before - loss)
        accs.append(acc)

        second = evals[i].get("second")
        second_win = win_pct(score_cp(second, mover)) if second is not None else None
        move = chess.Move.from_uci(uci)
        prev_move = chess.Move.from_uci(game.moves[i - 1]) if i > 0 else None

        if b.legal_moves.count() == 1:
            cls = "forced"
        elif is_brilliant(b, boards[i + 1], move, loss, before, after, second_win):
            cls = "brilliant"
        elif is_great(b, boards[i + 1], move, prev_move, is_best, before, after, second_win):
            cls = "great"
        elif is_best:
            cls = "best"
        else:
            cls = next(label for limit_, label in CLASSES if loss < limit_)
        side = "white" if mover == chess.WHITE else "black"
        counts[cls][side] += 1

        moves.append({
            "ply": i + 1,
            "uci": uci,
            "san": sans[i],
            "color": side,
            "class": cls,
            "win_loss": round(loss, 1),
            "accuracy": round(acc, 1),
            "clock": game.clocks[i] if i < len(game.clocks) else None,
        })

    white_first = boards[0].turn == chess.WHITE
    w_acc, b_acc = game_accuracy([p["white_win"] for p in positions], accs, white_first)

    return {
        "version": ANALYSIS_VERSION,
        "engine": pool.name,
        "depth": depth,
        "positions": positions,
        "moves": moves,
        "accuracy": {"white": w_acc, "black": b_acc},
        "counts": counts,
    }
