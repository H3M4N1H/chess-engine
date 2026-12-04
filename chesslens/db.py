"""SQLite storage for imported games and their analyses."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from dataclasses import asdict
from pathlib import Path

from .analysis import ANALYSIS_VERSION
from .chesscom import Game

DB_PATH = Path(__file__).resolve().parent.parent / "data" / "chesslens.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS games (
    id TEXT PRIMARY KEY,
    url TEXT,
    white TEXT, black TEXT,
    white_lc TEXT, black_lc TEXT,
    white_elo INTEGER, black_elo INTEGER,
    result TEXT,
    end_time INTEGER,
    time_class TEXT,
    opening TEXT,
    plies INTEGER,
    data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS games_white ON games(white_lc);
CREATE INDEX IF NOT EXISTS games_black ON games(black_lc);
CREATE TABLE IF NOT EXISTS analyses (
    game_id TEXT PRIMARY KEY,
    depth INTEGER,
    white_acc REAL, black_acc REAL,
    counts TEXT,
    data TEXT NOT NULL,
    created INTEGER
);
CREATE TABLE IF NOT EXISTS archives (
    url TEXT PRIMARY KEY,
    fetched_at INTEGER
);
"""


def _opening(headers: dict) -> str | None:
    url = headers.get("ECOUrl") or ""
    if "/openings/" in url:
        name = url.rsplit("/openings/", 1)[1].replace("-", " ")
        # trim move-sequence suffixes like "...3.Nc3"
        cut = [i for i, ch in enumerate(name) if ch.isdigit() and i > 0 and name[i - 1] == " "]
        return name[: cut[0]].strip() if cut else name
    return headers.get("ECO")


def _int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


class DB:
    def __init__(self, path: Path = DB_PATH):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(analyses)")}
        if "version" not in cols:  # migrate DBs from before great/brilliant existed
            self.conn.execute("ALTER TABLE analyses ADD COLUMN version INTEGER DEFAULT 1")
            self.conn.commit()
        self.lock = threading.Lock()

    # ---- games
    def save_game(self, g: Game):
        h = g.headers
        with self.lock, self.conn:
            self.conn.execute(
                """INSERT OR REPLACE INTO games
                   (id,url,white,black,white_lc,black_lc,white_elo,black_elo,result,end_time,time_class,opening,plies,data)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (g.id, g.url, g.white, g.black, g.white.lower(), g.black.lower(),
                 _int(h.get("WhiteElo")), _int(h.get("BlackElo")), h.get("Result"),
                 g.end_time, g.time_class, _opening(h), len(g.moves), json.dumps(asdict(g))),
            )

    def save_games(self, games: list[Game]):
        for g in games:
            self.save_game(g)

    def get_game(self, gid: str) -> Game | None:
        row = self.conn.execute("SELECT data FROM games WHERE id=?", (gid,)).fetchone()
        return Game(**json.loads(row["data"])) if row else None

    def player_games(self, username: str, time_class: str | None = None, limit: int = 100, offset: int = 0):
        u = username.lower()
        q = """SELECT g.id,g.url,g.white,g.black,g.white_elo,g.black_elo,g.result,g.end_time,g.time_class,
                      g.opening,g.plies,a.white_acc,a.black_acc,a.counts,a.depth
               FROM games g LEFT JOIN analyses a ON a.game_id=g.id
               WHERE (g.white_lc=? OR g.black_lc=?)"""
        args: list = [u, u]
        if time_class:
            q += " AND g.time_class=?"
            args.append(time_class)
        total = self.conn.execute(f"SELECT COUNT(*) FROM ({q})", args).fetchone()[0]
        q += " ORDER BY g.end_time DESC LIMIT ? OFFSET ?"
        rows = self.conn.execute(q, args + [limit, offset]).fetchall()
        return total, [self._row(r, u) for r in rows]

    def player_game_ids(self, username: str, time_class: str | None = None, only_unanalysed=True, limit=None):
        """The `limit` most recent games, then (optionally) only those not yet analysed."""
        u = username.lower()
        q = f"SELECT g.id, COALESCE(a.version, 0) >= {ANALYSIS_VERSION} AS done FROM games g LEFT JOIN analyses a ON a.game_id=g.id WHERE (g.white_lc=? OR g.black_lc=?)"
        args: list = [u, u]
        if time_class:
            q += " AND g.time_class=?"
            args.append(time_class)
        q += " ORDER BY g.end_time DESC"
        if limit:
            q += f" LIMIT {int(limit)}"
        return [r[0] for r in self.conn.execute(q, args) if not (only_unanalysed and r[1])]

    @staticmethod
    def _row(r, u: str | None = None) -> dict:
        d = dict(r)
        d["counts"] = json.loads(d["counts"]) if d.get("counts") else None
        if u:
            me_white = (d["white"] or "").lower() == u
            d["my_color"] = "white" if me_white else "black"
            res = d["result"] or ""
            d["outcome"] = ("draw" if res == "1/2-1/2" else
                            "win" if (res == "1-0") == me_white and res in ("1-0", "0-1") else
                            "loss" if res in ("1-0", "0-1") else "?")
        return d

    # ---- analyses
    def save_analysis(self, gid: str, a: dict):
        with self.lock, self.conn:
            self.conn.execute(
                "INSERT OR REPLACE INTO analyses (game_id,depth,white_acc,black_acc,counts,data,created,version) VALUES (?,?,?,?,?,?,?,?)",
                (gid, a["depth"], a["accuracy"]["white"], a["accuracy"]["black"],
                 json.dumps(a["counts"]), json.dumps(a), int(time.time()), a.get("version", 1)),
            )

    def get_analysis(self, gid: str) -> dict | None:
        row = self.conn.execute("SELECT data FROM analyses WHERE game_id=?", (gid,)).fetchone()
        return json.loads(row["data"]) if row else None

    def has_analysis(self, gid: str, min_depth: int = 0) -> bool:
        row = self.conn.execute("SELECT depth, version FROM analyses WHERE game_id=?", (gid,)).fetchone()
        return bool(row) and row["depth"] >= min_depth and (row["version"] or 1) >= ANALYSIS_VERSION

    # ---- archives
    def archive_fetched(self, url: str) -> bool:
        return self.conn.execute("SELECT 1 FROM archives WHERE url=?", (url,)).fetchone() is not None

    def mark_archive(self, url: str):
        with self.lock, self.conn:
            self.conn.execute("INSERT OR REPLACE INTO archives VALUES (?,?)", (url, int(time.time())))

    # ---- stats
    def player_stats(self, username: str, time_class: str | None = None) -> dict:
        u = username.lower()
        q = """SELECT g.white_lc,g.result,g.time_class,g.opening,g.end_time,a.white_acc,a.black_acc,a.counts
               FROM games g JOIN analyses a ON a.game_id=g.id WHERE (g.white_lc=? OR g.black_lc=?)"""
        args: list = [u, u]
        if time_class:
            q += " AND g.time_class=?"
            args.append(time_class)
        q += " ORDER BY g.end_time"
        rows = self.conn.execute(q, args).fetchall()

        tot = {"games": 0, "acc_sum": 0.0, "acc_n": 0, "opp_acc_sum": 0.0}
        classes: dict[str, int] = {}
        trend = []
        openings: dict[str, dict] = {}
        by_tc: dict[str, dict] = {}
        for r in rows:
            me = "white" if r["white_lc"] == u else "black"
            opp = "black" if me == "white" else "white"
            acc = r[f"{me}_acc"]
            opp_acc = r[f"{opp}_acc"]
            counts = json.loads(r["counts"])
            tot["games"] += 1
            for k, v in counts.items():
                classes[k] = classes.get(k, 0) + v[me]
            res = r["result"]
            outcome = "draw" if res == "1/2-1/2" else ("win" if (res == "1-0") == (me == "white") else "loss")
            if acc is not None:
                tot["acc_sum"] += acc
                tot["acc_n"] += 1
                tot["opp_acc_sum"] += opp_acc or 0
                trend.append({"t": r["end_time"], "acc": acc, "outcome": outcome})
            key = f"{r['opening'] or 'Unknown'} ({me})"
            o = openings.setdefault(key, {"name": key, "games": 0, "win": 0, "draw": 0, "loss": 0, "acc_sum": 0.0})
            o["games"] += 1
            o[outcome] += 1
            o["acc_sum"] += acc or 0
            t = by_tc.setdefault(r["time_class"] or "?", {"games": 0, "acc_sum": 0.0})
            t["games"] += 1
            t["acc_sum"] += acc or 0

        n = tot["acc_n"] or 1
        ops = sorted(openings.values(), key=lambda o: -o["games"])[:15]
        for o in ops:
            o["acc"] = round(o.pop("acc_sum") / o["games"], 1)
        return {
            "games": tot["games"],
            "avg_accuracy": round(tot["acc_sum"] / n, 1) if tot["acc_n"] else None,
            "avg_opp_accuracy": round(tot["opp_acc_sum"] / n, 1) if tot["acc_n"] else None,
            "per_game": {k: round(v / max(1, tot["games"]), 2) for k, v in classes.items()},
            "classes": classes,
            "trend": trend[-200:],
            "openings": ops,
            "by_time_class": {k: {"games": v["games"], "acc": round(v["acc_sum"] / v["games"], 1)} for k, v in by_tc.items()},
        }
