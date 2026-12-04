#!/usr/bin/env bash
# Downloads the official Stockfish release binary into ./bin
set -euo pipefail
cd "$(dirname "$0")/.."
if command -v stockfish >/dev/null; then echo "stockfish already on PATH: $(command -v stockfish)"; exit 0; fi
VER="${SF_VERSION:-sf_19}"
case "$(uname -m)" in
  x86_64) ASSET=stockfish-linux-x86-64-universal.tar.gz ;;
  aarch64|arm64) ASSET=stockfish-linux-arm64-universal.tar.gz ;;
  *) echo "Unsupported arch $(uname -m); install stockfish yourself and set STOCKFISH_PATH"; exit 1 ;;
esac
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
echo "Downloading $ASSET ($VER)..."
curl -fL --progress-bar -o "$TMP/sf.tar.gz" "https://github.com/official-stockfish/Stockfish/releases/download/$VER/$ASSET"
tar xzf "$TMP/sf.tar.gz" -C "$TMP"
BIN="$(find "$TMP" -type f -name 'stockfish*' -perm -u+x ! -name '*.tar.gz' | head -1)"
[ -n "$BIN" ] || BIN="$(find "$TMP" -type f -name 'stockfish*' ! -name '*.tar.gz' -size +1M | head -1)"
mkdir -p bin && cp "$BIN" bin/stockfish && chmod +x bin/stockfish
echo "Installed: $(./bin/stockfish quit <<<'' | head -1)"
