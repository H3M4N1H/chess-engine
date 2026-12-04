# ChessLens

Free, unlimited Stockfish game review for your chess.com games, running on your own machine.

- **Paste a game link** and get a full review: accuracy for both players, every move classified
  (best / excellent / good / inaccuracy / mistake / blunder), an eval bar and graph, the engine line,
  and an arrow showing the better move.
- **Type your username** to download your whole chess.com archive and bulk-analyse it. The dashboard
  shows your average accuracy, blunders/mistakes per game, an accuracy trend, and how you score in
  each opening.

## Run

```bash
./run.sh            # downloads Stockfish on first run, then serves http://localhost:8000
```

Requirements: [uv](https://docs.astral.sh/uv/) and Python 3.11+. If you already have Stockfish
installed (`pacman -S stockfish`, `apt install stockfish`, ...), it's picked up from `PATH`, or set
`STOCKFISH_PATH=/path/to/stockfish`.

## How it works

- **Game links**: chess.com's game endpoint returns the moves in its compact "TCN" encoding plus
  the PGN headers and clocks. ChessLens decodes the moves, so a link is enough. You don't need a
  username or an export.
- **Usernames**: games come from the official [public API](https://www.chess.com/news/view/published-data-api)
  monthly archives. Past months are cached, so a re-sync only downloads the current month.
- **Engine**: native Stockfish via `python-chess`. One single-threaded engine per CPU core (up to
  16) evaluates a game's positions in parallel. That benchmarked 4x faster than a few multi-threaded
  engines. Override with `CHESSLENS_ENGINES` / `CHESSLENS_THREADS`.
- **Scoring** follows [lichess' accuracy formulas](https://lichess.org/page/accuracy). Moves are
  classified by how much win chance they lose: <2% excellent, <5% good, <10% inaccuracy,
  <20% mistake, otherwise blunder. Matching the engine's top move is "best". Numbers land close to
  chess.com's, but chess.com's CAPS formula is proprietary, so they won't be identical.
- **Great (!)**: the engine's top move when it's the only good one. Every alternative loses at
  least 10% win chance and gives up a good position. Obvious recaptures and grabbing hanging
  material don't count.
- **Brilliant (!!)**: a sound sacrifice. A top move that newly gives up at least 2 points of
  material (a knight or more), after which you still stand well. It doesn't count when the
  alternatives were already crushing (about +6 or more), since the sacrifice wasn't needed. The
  second-best move is only searched where one of these is possible, which keeps the extra cost to
  about 1.8× a plain analysis.
- Everything is stored in `data/chesslens.db` (SQLite), so a game is analysed once.

Depth 16 is the default and takes a few seconds per game on a modern CPU. Use 18-20 for more precise
reviews of important games.

## Layout

```
chesslens/chesscom.py   chess.com fetching + TCN move decoding
chesslens/analysis.py   Stockfish pool, win%, accuracy, move classification
chesslens/db.py         SQLite storage + player stats
chesslens/server.py     FastAPI app + background analysis queue
static/                 frontend (vanilla JS, no build step)
```
