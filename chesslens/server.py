"""ChessLens web server: import chess.com games and review them with Stockfish."""

from __future__ import annotations

import asyncio
import itertools
import threading
import time
import traceback
from contextlib import asynccontextmanager
from pathlib import Path

import chess
import chess.svg
import httpx
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import chesscom
from .analysis import EnginePool, analyse_game
from .db import DB

STATIC = Path(__file__).resolve().parent.parent / "static"
DEFAULT_DEPTH = 16

db = DB()
pool: EnginePool | None = None
http: httpx.AsyncClient | None = None


# --------------------------------------------------------------------------- job queue

class Jobs:
    """Single worker thread; each game is analysed with the whole engine pool."""

    def __init__(self):
        self.jobs: dict[int, dict] = {}
        self.queue: list[tuple[int, str, int, bool]] = []
        self.cv = threading.Condition()
        self.ids = itertools.count(1)
        self.cancelled: set[int] = set()
        threading.Thread(target=self._worker, daemon=True).start()

    def submit(self, game_ids: list[str], depth: int, force: bool, label: str, priority: bool = False) -> dict:
        jid = next(self.ids)
        job = {"id": jid, "label": label, "total": len(game_ids), "done": 0, "failed": 0,
               "current": None, "current_progress": 0.0, "status": "queued", "errors": [],
               "game_ids": game_ids, "started": time.time()}
        with self.cv:
            self.jobs[jid] = job
            items = [(jid, gid, depth, force) for gid in game_ids]
            if priority:  # single-game reviews jump ahead of bulk jobs
                self.queue[0:0] = items
            else:
                self.queue.extend(items)
            if not game_ids:
                job["status"] = "done"
            self.cv.notify()
        return self.public(job)

    def cancel(self, jid: int):
        with self.cv:
            self.cancelled.add(jid)
            self.queue = [q for q in self.queue if q[0] != jid]
            if jid in self.jobs:
                self.jobs[jid]["status"] = "cancelled"

    @staticmethod
    def public(job: dict) -> dict:
        return {k: v for k, v in job.items() if k != "game_ids"}

    def _worker(self):
        while True:
            with self.cv:
                while not self.queue:
                    self.cv.wait()
                jid, gid, depth, force = self.queue.pop(0)
            job = self.jobs[jid]
            if jid in self.cancelled:
                continue
            job["status"] = "running"
            job["current"] = gid
            job["current_progress"] = 0.0
            try:
                if force or not db.has_analysis(gid, depth):
                    game = db.get_game(gid)
                    if game is None:
                        raise RuntimeError("game not imported")
                    res = analyse_game(game, pool, depth,
                                       progress=lambda d, t: job.__setitem__("current_progress", d / t))
                    db.save_analysis(gid, res)
            except Exception as e:  # keep going with the rest of the batch
                traceback.print_exc()
                job["failed"] += 1
                job["errors"].append(f"{gid}: {e}")
            job["done"] += 1
            job["current_progress"] = 1.0
            if job["done"] >= job["total"] and job["status"] != "cancelled":
                job["status"] = "done"
                job["current"] = None


jobs: Jobs | None = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    global pool, http, jobs
    pool = await asyncio.to_thread(EnginePool)
    print(f"[chesslens] {pool.name}: {pool.size} engines x {pool.threads} threads")
    http = httpx.AsyncClient(timeout=30, follow_redirects=True)
    jobs = Jobs()
    yield
    await http.aclose()
    pool.close()


# telemetry off: not needed locally, and fastapi 0.165 + opentelemetry-api 1.46 clash
app = FastAPI(title="ChessLens", lifespan=lifespan, telemetry={"tracing": False, "metrics": False, "logs": False})


@app.middleware("http")
async def no_stale_frontend(request, call_next):
    resp = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"  # always revalidate so updates show up
    return resp


# --------------------------------------------------------------------------- models

class ImportReq(BaseModel):
    url: str


class AnalyzeReq(BaseModel):
    game_ids: list[str]
    depth: int = Field(DEFAULT_DEPTH, ge=8, le=30)
    force: bool = False


class AnalyzeAllReq(BaseModel):
    depth: int = Field(DEFAULT_DEPTH, ge=8, le=30)
    time_class: str | None = None
    limit: int | None = None
    force: bool = False


def _err(e: Exception):
    if isinstance(e, chesscom.ChessComError):
        raise HTTPException(400, str(e))
    if isinstance(e, httpx.HTTPError):
        raise HTTPException(502, f"chess.com request failed: {e}")
    raise e


# --------------------------------------------------------------------------- API

@app.get("/api/status")
def status():
    return {"engine": pool.name, "engines": pool.size, "threads": pool.threads, "default_depth": DEFAULT_DEPTH}


@app.post("/api/import")
async def import_game(req: ImportReq):
    try:
        game = await chesscom.fetch_game_by_url(http, req.url)
    except Exception as e:
        _err(e)
    db.save_game(game)
    return {"id": game.id}


@app.get("/api/games/{gid}")
def get_game(gid: str):
    g = db.get_game(gid)
    if not g:
        raise HTTPException(404, "game not found")
    board = chess.Board(g.start_fen, chess960=g.chess960)
    positions, sans = [{"fen": board.fen()}], []
    for uci in g.moves:
        mv = chess.Move.from_uci(uci)
        sans.append(board.san(mv))
        board.push(mv)
        positions.append({"fen": board.fen()})
    return {"game": {**g.__dict__, "sans": sans}, "positions": positions, "analysis": db.get_analysis(gid)}


@app.post("/api/analyze")
def analyze(req: AnalyzeReq):
    return jobs.submit(req.game_ids, req.depth, req.force, f"{len(req.game_ids)} game(s)", priority=True)


@app.get("/api/jobs/{jid}")
def job_status(jid: int):
    if jid not in jobs.jobs:
        raise HTTPException(404, "no such job")
    return jobs.public(jobs.jobs[jid])


@app.get("/api/jobs")
def job_list():
    return [jobs.public(j) for j in jobs.jobs.values() if j["status"] in ("queued", "running")]


@app.delete("/api/jobs/{jid}")
def job_cancel(jid: int):
    jobs.cancel(jid)
    return {"ok": True}


@app.post("/api/player/{username}/sync")
async def sync_player(username: str):
    """Download every game in the user's chess.com archive (finished months are cached)."""
    try:
        archives = await chesscom.list_archives(http, username)
    except Exception as e:
        _err(e)
    current = time.strftime("%Y/%m", time.gmtime())
    todo = [a for a in archives if a.endswith(current) or a == archives[-1] or not db.archive_fetched(a)]
    sem = asyncio.Semaphore(3)  # be polite to chess.com
    new = 0

    async def one(url):
        nonlocal new
        async with sem:
            try:
                games = await chesscom.fetch_archive(http, url)
            except httpx.HTTPError:
                return
            db.save_games(games)
            new += len(games)
            db.mark_archive(url)

    await asyncio.gather(*(one(u) for u in todo))
    total, _ = db.player_games(username, limit=1)
    return {"months": len(archives), "fetched_months": len(todo), "games": total}


@app.get("/api/player/{username}/games")
def player_games(username: str, time_class: str | None = None, limit: int = 50, offset: int = 0):
    total, rows = db.player_games(username, time_class or None, min(limit, 500), offset)
    return {"total": total, "games": rows}


@app.post("/api/player/{username}/analyze-all")
def analyze_all(username: str, req: AnalyzeAllReq):
    ids = db.player_game_ids(username, req.time_class or None, only_unanalysed=not req.force, limit=req.limit)
    return jobs.submit(ids, req.depth, req.force, f"{username}: {len(ids)} games")


@app.get("/api/player/{username}/stats")
def player_stats(username: str, time_class: str | None = None):
    return db.player_stats(username, time_class or None)


# --------------------------------------------------------------------------- assets

@app.get("/pieces/{name}.svg")
def piece(name: str):
    if len(name) != 2 or name[0] not in "wb" or name[1].lower() not in "pnbrqk":
        raise HTTPException(404)
    p = chess.Piece.from_symbol(name[1].upper() if name[0] == "w" else name[1].lower())
    svg = chess.svg.piece(p, size=90)
    return Response(svg, media_type="image/svg+xml", headers={"Cache-Control": "max-age=86400"})


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")
