"""Fetch games from chess.com.

Two sources:
  * a single game link  -> chess.com's game callback endpoint, which returns the
    move list in chess.com's compact "TCN" encoding plus the PGN headers.
  * a username          -> the official public API monthly archives (full PGNs).
"""

from __future__ import annotations

import io
import re
from dataclasses import dataclass, field

import chess
import chess.pgn
import httpx

UA = "ChessLens/0.1 (personal game analysis tool)"
HEADERS = {"User-Agent": UA, "Accept": "application/json"}

TCN_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!?{~}(^)[_]@#$,./&-*++="
PROMO_PIECES = "qnrbkp"

GAME_URL_RE = re.compile(
    r"chess\.com/(?:analysis/)?(?:game/)?(?:(live|daily)/)?(?:game/)?(\d{5,})", re.I
)


class ChessComError(Exception):
    pass


@dataclass
class Game:
    id: str                      # e.g. "live-127862433585"
    url: str
    headers: dict[str, str]
    start_fen: str
    moves: list[str]             # UCI moves
    clocks: list[float | None] = field(default_factory=list)  # seconds left after each ply
    chess960: bool = False
    end_time: int | None = None
    time_class: str | None = None

    @property
    def white(self) -> str:
        return self.headers.get("White", "?")

    @property
    def black(self) -> str:
        return self.headers.get("Black", "?")


# --------------------------------------------------------------------------- TCN

def decode_tcn(tcn: str) -> list[dict]:
    """Decode chess.com's TCN move encoding into from/to/promotion dicts."""
    out = []
    for i in range(0, len(tcn) - 1, 2):
        frm = TCN_ALPHABET.index(tcn[i])
        to = TCN_ALPHABET.index(tcn[i + 1])
        mv: dict = {}
        if to > 63:
            mv["promotion"] = PROMO_PIECES[(to - 64) // 3]
            to = frm + (-8 if frm < 16 else 8) + ((to - 1) % 3) - 1
        if frm > 75:
            mv["drop"] = PROMO_PIECES[frm - 79]
        else:
            mv["from"] = TCN_ALPHABET[frm % 8] + str(frm // 8 + 1)
        mv["to"] = TCN_ALPHABET[to % 8] + str(to // 8 + 1)
        out.append(mv)
    return out


def tcn_to_uci(tcn: str, start_fen: str, chess960: bool) -> list[str]:
    board = chess.Board(start_fen, chess960=chess960)
    ucis = []
    for mv in decode_tcn(tcn):
        if "drop" in mv:
            raise ChessComError("Variant games with drops are not supported")
        frm = chess.parse_square(mv["from"])
        to = chess.parse_square(mv["to"])
        promo = chess.Piece.from_symbol(mv["promotion"]).piece_type if "promotion" in mv else None
        move = chess.Move(frm, to, promo)
        if move not in board.legal_moves:
            # chess.com encodes castling as king -> destination square; in 960 mode
            # python-chess wants king -> rook. Try to find the matching castle.
            alt = next(
                (m for m in board.legal_moves
                 if board.is_castling(m) and m.from_square == frm
                 and chess.square_file(to) in (2, 6)
                 and (chess.square_file(m.to_square) > chess.square_file(m.from_square))
                 == (chess.square_file(to) > chess.square_file(frm))),
                None,
            )
            if alt is None:
                raise ChessComError(f"Could not decode move {mv} in position {board.fen()}")
            move = alt
        ucis.append(move.uci())
        board.push(move)
    return ucis


# --------------------------------------------------------------------------- single game link

def parse_game_url(url: str) -> tuple[str | None, str]:
    url = url.strip()
    if url.isdigit():
        return None, url
    m = GAME_URL_RE.search(url)
    if not m:
        raise ChessComError("That doesn't look like a chess.com game link")
    return (m.group(1).lower() if m.group(1) else None), m.group(2)


async def fetch_game_by_url(client: httpx.AsyncClient, url: str) -> Game:
    kind, gid = parse_game_url(url)
    kinds = [kind] if kind else ["live", "daily"]
    data = None
    for k in kinds:
        r = await client.get(
            f"https://www.chess.com/callback/{k}/game/{gid}",
            headers={"User-Agent": "Mozilla/5.0 " + UA, "Accept": "application/json"},
        )
        if r.status_code == 200:
            try:
                data = r.json()
            except ValueError:
                continue
            if data.get("game", {}).get("moveList") is not None:
                kind = k
                break
            data = None
    if data is None:
        raise ChessComError(f"Couldn't find game {gid} on chess.com (is the link right?)")

    g = data["game"]
    if g.get("type") not in ("chess", "chess960"):
        raise ChessComError(f"Variant '{g.get('typeName')}' isn't supported, only standard chess and Chess960")
    if not g.get("isFinished", True):
        raise ChessComError("That game is still in progress")

    headers = {k: str(v) for k, v in (g.get("pgnHeaders") or {}).items()}
    chess960 = g.get("type") == "chess960"
    start_fen = headers.get("FEN") or g.get("initialSetup") or chess.STARTING_FEN
    moves = tcn_to_uci(g["moveList"], start_fen, chess960)

    clocks: list[float | None] = []
    ts = g.get("moveTimestamps")
    if ts and kind == "live":
        vals = [int(x) / 10 for x in str(ts).split(",") if x.strip().lstrip("-").isdigit()]
        clocks = vals[: len(moves)]  # tenths of a second remaining after each ply
    clocks += [None] * (len(moves) - len(clocks))

    return Game(
        id=f"{kind}-{gid}",
        url=f"https://www.chess.com/game/{kind}/{gid}",
        headers=headers,
        start_fen=start_fen,
        moves=moves,
        clocks=clocks,
        chess960=chess960,
        end_time=g.get("endTime"),
        time_class=_time_class(headers.get("TimeControl")),
    )


def _time_class(tc: str | None) -> str | None:
    if not tc:
        return None
    if "/" in tc:
        return "daily"
    try:
        base, _, inc = tc.partition("+")
        total = int(base) + 40 * int(inc or 0)
    except ValueError:
        return None
    return "bullet" if total < 180 else "blitz" if total < 600 else "rapid"


# --------------------------------------------------------------------------- archives by username

async def list_archives(client: httpx.AsyncClient, username: str) -> list[str]:
    r = await client.get(f"https://api.chess.com/pub/player/{username.lower()}/games/archives", headers=HEADERS)
    if r.status_code == 404:
        raise ChessComError(f"No chess.com user named '{username}'")
    r.raise_for_status()
    return r.json().get("archives", [])


async def fetch_archive(client: httpx.AsyncClient, archive_url: str) -> list[Game]:
    r = await client.get(archive_url, headers=HEADERS)
    r.raise_for_status()
    games = []
    for raw in r.json().get("games", []):
        g = game_from_archive(raw)
        if g:
            games.append(g)
    return games


def game_from_archive(raw: dict) -> Game | None:
    if raw.get("rules") not in ("chess", "chess960") or not raw.get("pgn"):
        return None
    pg = chess.pgn.read_game(io.StringIO(raw["pgn"]))
    if pg is None:
        return None
    url = raw.get("url", "")
    m = GAME_URL_RE.search(url)
    if not m:
        return None
    kind = (m.group(1) or "live").lower()
    board = pg.board()
    moves, clocks = [], []
    for node in pg.mainline():
        moves.append(node.move.uci())
        clocks.append(node.clock())
    return Game(
        id=f"{kind}-{m.group(2)}",
        url=url,
        headers=dict(pg.headers),
        start_fen=board.fen(),
        moves=moves,
        clocks=clocks,
        chess960=raw.get("rules") == "chess960",
        end_time=raw.get("end_time"),
        time_class=raw.get("time_class"),
    )
