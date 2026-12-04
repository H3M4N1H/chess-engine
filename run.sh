#!/usr/bin/env bash
# Start ChessLens on http://localhost:8000
set -euo pipefail
cd "$(dirname "$0")"
[ -x bin/stockfish ] || command -v stockfish >/dev/null || [ -n "${STOCKFISH_PATH:-}" ] || ./scripts/get-stockfish.sh
exec uv run uvicorn chesslens.server:app --host "${HOST:-127.0.0.1}" --port "${PORT:-8000}"
