# ChessLens

Free, unlimited Stockfish game review for your chess.com games.

- **Paste a game link** and get a full review: accuracy for both players, every move classified
  (brilliant / great / best / excellent / good / inaccuracy / mistake / blunder), an eval bar and
  graph, the engine line, and an arrow showing the better move.
- **Type your username** to download your whole chess.com archive and bulk-analyse it. The dashboard
  shows your average accuracy, brilliant and great moves, blunders/mistakes per game, an accuracy
  trend, and how you score in each opening.

There are two versions that share the same UI and rules:

| | Web version (`web/` + `api/`) | Local version (`chesslens/`) |
|---|---|---|
| Engine | Stockfish 19 lite (WASM), one Web Worker per core, **in the visitor's browser** | Native Stockfish 19, one process per core |
| Hosting | Static site + one tiny function, fits Vercel's free tier | Your own machine (`./run.sh`) |
| Storage | IndexedDB, in each user's browser | SQLite (`data/chesslens.db`) |
| Speed / strength | ~5-10s per game at depth 14 | ~4s per game at depth 16, full-strength network |

## Web version

### Run locally

```bash
npm run dev         # http://localhost:3000, same headers + API function as on Vercel
```

Needs Node 20+. No `npm install`: there are no dependencies.

### Deploy to Vercel (free)

1. Push this repo to GitHub, then **Add New → Project** on vercel.com and import it.
   No settings to change. `vercel.json` sets the output directory to `web/` and disables the build.
2. (Optional, recommended) Add a free [Upstash Redis](https://upstash.com) database and set
   `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in the project's environment variables.
   This makes the rate limit global across all function instances (see below).

Or from the terminal: `npx vercel` (preview) and `npx vercel --prod`.

### What runs where

- **Analysis** runs entirely in the visitor's browser, so hosting costs nothing no matter how many
  games people analyse. Bulk analysis keeps going as long as the tab is open.
- **Username archives** are fetched by the browser straight from the official chess.com
  [public API](https://www.chess.com/news/view/published-data-api), which allows cross-origin
  requests. Each user's requests come from their own IP.
- **Saving**: every analysis is saved in the browser (IndexedDB) and listed on the **Saved** page.
  There are no accounts, so to move analyses to another device use **Export backup** /
  **Import backup** (a JSON file; imports are validated before anything is written). Review links
  are shareable: opening one on a device that doesn't have the game fetches and analyses it there.
- **Game links** go through `api/game.js`, the only server code. Browsers can't call chess.com's
  game endpoint directly, so the function relays it. The moves come back in chess.com's compact
  "TCN" encoding and are decoded in the browser.

### Security

`api/game.js`:
- **No open proxy / SSRF**: the upstream URL is a fixed template. Only a 5-15 digit game id and the
  type `live`/`daily` are accepted; everything else is a 400. Redirects from upstream are refused.
- **Rate limiting**: 20 lookups per minute per IP and 300 per minute per instance (configurable via
  `RATE_LIMIT_PER_MINUTE` / `GLOBAL_LIMIT_PER_MINUTE`). Without Upstash the counters are
  per-instance and in memory, which is best effort. With Upstash they're shared globally.
  Over-limit requests get `429` with `Retry-After`.
- **CDN caching**: finished games never change, so a successful lookup is cached at Vercel's edge
  for a year. Repeat lookups of a game never reach the function or chess.com.
- **Same-origin only**: cross-site browser requests are refused (`Sec-Fetch-Site`/`Origin` checks)
  and no CORS headers are sent, so other websites can't use the endpoint.
- **Minimal data**: only the fields the app needs are returned. Player profile data from chess.com
  (avatars, country, last login, ...) is dropped. Upstream requests time out after 8s and responses
  are capped at 2 MB. Only `GET`/`HEAD` are allowed.

Site-wide headers (`vercel.json`):
- A strict **Content-Security-Policy**: scripts only from the site itself (plus
  `wasm-unsafe-eval` for the engine), no inline scripts, network access only to the site and
  `api.chess.com`, no framing, no plugins.
- `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, HSTS, `Referrer-Policy`,
  `Permissions-Policy` (camera, mic, location etc. off), `Cross-Origin-Opener-Policy` and
  `Cross-Origin-Resource-Policy`.

In the app, everything from chess.com (usernames, opening names, headers) is HTML-escaped before
rendering. There are no accounts, cookies or secrets, and users' games never leave their browser.

For extra protection you can also add a rate-limit rule in the Vercel dashboard's Firewall.

## Local version (full-strength native Stockfish)

```bash
./run.sh            # downloads Stockfish on first run, then serves http://localhost:8000
```

Requirements: [uv](https://docs.astral.sh/uv/) and Python 3.11+. If you already have Stockfish
installed (`pacman -S stockfish`, `apt install stockfish`, ...), it's picked up from `PATH`, or set
`STOCKFISH_PATH=/path/to/stockfish`. One single-threaded engine per CPU core (up to 16) evaluates a
game's positions in parallel, which benchmarked 4x faster than a few multi-threaded engines.
Override with `CHESSLENS_ENGINES` / `CHESSLENS_THREADS`. This server is meant for localhost and has
no rate limiting; don't expose it to the internet.

## Scoring rules (both versions)

- **Accuracy** follows [lichess' accuracy formulas](https://lichess.org/page/accuracy). Numbers land
  close to chess.com's, but chess.com's CAPS formula is proprietary, so they won't be identical. The
  web version's lite engine and lower default depth shift them a few points.
- **Move classes** by how much win chance a move loses: <2% excellent, <5% good, <10% inaccuracy,
  <20% mistake, otherwise blunder. Matching the engine's top move is "best".
- **Great (!)**: the engine's top move when it's the only good one. Every alternative loses at
  least 10% win chance and gives up a good position. Obvious recaptures and grabbing hanging
  material don't count.
- **Brilliant (!!)**: a sound sacrifice. A top move that newly gives up at least 2 points of
  material (a knight or more), after which you still stand well. It doesn't count when the
  alternatives were already crushing (about +6 or more), since the sacrifice wasn't needed.
- The second-best move is only searched where a great or brilliant is possible, which keeps the
  extra cost to about 1.8× a plain analysis.

## Layout

```
web/                    static site (deployed)
  js/app.js             UI
  js/backend.js         in-browser job queue, archive sync, stats
  js/review.js          accuracy + move classification (port of chesslens/analysis.py)
  js/engine.js          Stockfish WASM worker pool
  js/chesscom.js        chess.com fetching + TCN decoding
  js/db.js              IndexedDB storage
  vendor/               stockfish.js 19 (GPL-3.0), chess.js 1.4 (BSD-2-Clause)
api/game.js             the one serverless function (chess.com game lookup)
vercel.json             deploy config + security headers
scripts/dev.mjs         local stand-in for Vercel

chesslens/              local Python version (FastAPI + native Stockfish)
static/                 its frontend
```

## Licenses

The bundled engine is [stockfish.js](https://github.com/nmrugg/stockfish.js) (GPL-3.0, license in
`web/vendor/stockfish/COPYING.txt`; source: https://github.com/nmrugg/stockfish.js and
https://github.com/official-stockfish/Stockfish). Move generation in the browser uses
[chess.js](https://github.com/jhlywa/chess.js) (BSD-2-Clause). Piece images are the Cburnett set via
python-chess.
