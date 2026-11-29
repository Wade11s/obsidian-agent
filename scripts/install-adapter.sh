#!/usr/bin/env bash
# Installs the built pi-adapter into a directory Obsidian can actually read.
#
# Why this exists: on macOS, a process Obsidian spawns inherits Obsidian's TCC
# file-access grant. This repository lives under ~/Desktop, which TCC protects,
# so the adapter's own module load blocks in open(2) until someone answers the
# "Obsidian would like to access files in your Desktop folder" prompt. Measured
# on 2026-11-29: the adapter process existed, sat in uv_fs_open, and never ran
# a line of its own code, while the same command from a shell answered
# `initialize` immediately. Installing the adapter outside the protected
# folders is the fix that does not require granting Obsidian access to the
# owner's Desktop.
#
# This is a deployment step for dogfooding, not community-plugin packaging
# (DECISIONS.md 2026-11-29 #7 defers that).
#
# Usage: scripts/install-adapter.sh [target-dir]
#   default target: ~/.local/lib/obsidian-agent-adapter
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="${1:-$HOME/.local/lib/obsidian-agent-adapter}"
SDK="$REPO/node_modules/@agentclientprotocol/sdk"
ZOD="$REPO/node_modules/zod"

[ -f "$REPO/packages/pi-adapter/dist/index.js" ] || { echo "run: npm run build" >&2; exit 1; }

rm -rf "$TARGET"
mkdir -p "$TARGET/node_modules/@agentclientprotocol"
cp -R "$REPO/packages/pi-adapter/dist" "$TARGET/dist"
cp -R "$SDK" "$TARGET/node_modules/@agentclientprotocol/sdk"
cp -R "$ZOD" "$TARGET/node_modules/zod"
cat > "$TARGET/package.json" <<JSON
{"name":"obsidian-agent-adapter-install","private":true,"type":"module","main":"dist/index.js"}
JSON
chmod +x "$TARGET/dist/index.js"

# Smoke-test the installed copy, independent of the repo's node_modules.
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":2,"info":{"name":"install-check","version":"0"}}}' \
  | node "$TARGET/dist/index.js" 2>/dev/null | head -1 | grep -q '"result"' \
  || { echo "installed adapter did not answer initialize" >&2; exit 1; }

echo "$TARGET/dist/index.js"
