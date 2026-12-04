#!/bin/bash
# [VERIFIED-GOLDEN: part5-macos-native-host-wrapper | 2026-12-04 | DO NOT MODIFY UNLESS TARGETED]
set -euo pipefail

# Native Messaging Bridge for Duytai on macOS (Chromium/Firefox 4-byte LE framing)
NODE_BIN=""
for candidate in \
  "/opt/homebrew/bin/node" \
  "/usr/local/bin/node" \
  "$HOME/.volta/bin/node" \
  "$HOME/.fnm/current/bin/node" \
  "$(command -v node || true)"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    NODE_BIN="$candidate"
    break
  fi
done

if [ -z "$NODE_BIN" ] && [ -d "$HOME/.nvm/versions/node" ]; then
  LATEST_VER="$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | sed 's/^v//' | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 || true)"
  if [ -n "$LATEST_VER" ] && [ -x "$HOME/.nvm/versions/node/v$LATEST_VER/bin/node" ]; then
    NODE_BIN="$HOME/.nvm/versions/node/v$LATEST_VER/bin/node"
  fi
fi

if [ -z "$NODE_BIN" ]; then
  echo "Duytai Native Host: Node.js not found" >&2
  exit 1
fi

CORE_DIR="/Applications/Duytai.app/Contents/Resources/core"
if [ ! -f "$CORE_DIR/duytai-native-host.js" ]; then
  CORE_DIR="$HOME/Library/Application Support/Duytai/core"
fi

exec "$NODE_BIN" "$CORE_DIR/duytai-native-host.js"
# [/VERIFIED-GOLDEN]
