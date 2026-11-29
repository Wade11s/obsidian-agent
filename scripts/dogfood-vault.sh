#!/usr/bin/env bash
# Builds the scratch vault the real-Obsidian proof runs against.
#
# DECISIONS.md 2026-11-29 #8 chose a throwaway vault under the OS temp directory
# so nothing of the owner's is touched and every run starts identical. The vault
# is recreated on every invocation; the path is fixed so the documented steps
# stay reproducible.
#
# Usage: scripts/dogfood-vault.sh
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VAULT="/tmp/obsidian-agent-dogfood"
ADAPTER="${OA_ADAPTER:-$HOME/.local/lib/obsidian-agent-adapter/dist/index.js}"
NODE="$(command -v node)"
MODEL="${OA_DOGFOOD_MODEL:-magpie/mistral/deepseek-v4-1-flash-1017}"

for file in "$REPO/packages/plugin/dist/main.js" "$REPO/packages/plugin/manifest.json" "$REPO/packages/plugin/styles.css"; do
  [ -f "$file" ] || { echo "missing $file — run: npm run build" >&2; exit 1; }
done
[ -f "$ADAPTER" ] || { echo "missing $ADAPTER — run: scripts/install-adapter.sh" >&2; exit 1; }
case "$ADAPTER" in
  "$HOME/Desktop"/*|"$HOME/Documents"/*|"$HOME/Downloads"/*)
    echo "adapter under a TCC-protected folder; Obsidian cannot read it (see scripts/install-adapter.sh)" >&2
    exit 1
    ;;
esac

rm -rf "$VAULT"
mkdir -p "$VAULT/.obsidian/plugins/obsidian-agent"
cp "$REPO/packages/plugin/dist/main.js" "$VAULT/.obsidian/plugins/obsidian-agent/main.js"
cp "$REPO/packages/plugin/manifest.json" "$VAULT/.obsidian/plugins/obsidian-agent/manifest.json"
cp "$REPO/packages/plugin/styles.css" "$VAULT/.obsidian/plugins/obsidian-agent/styles.css"

cat > "$VAULT/.obsidian/community-plugins.json" <<JSON
["obsidian-agent"]
JSON

# `app.json` is where Obsidian persists vault appearance/behaviour toggles; the
# restricted-mode flag that gates community plugins lives in Obsidian's own
# per-vault config and is set from the UI on first open if it asks.
cat > "$VAULT/.obsidian/app.json" <<JSON
{"promptDelete": false, "alwaysUpdateLinks": true}
JSON

cat > "$VAULT/notes.md" <<'MD'
# Scratch notes

alpha
beta
gamma
MD

cat > "$VAULT/README.md" <<'MD'
# obsidian-agent dogfood vault

Throwaway vault created by `scripts/dogfood-vault.sh`. Open it in Obsidian and
use the "Open agent chat" ribbon icon.

Try:
- `Use the edit tool to replace the word 'beta' with 'delta' in notes.md. Then reply DONE.`
MD

# Pi does not ask for permission before a tool call on its own
# (docs/security.md). The permission channel exists for extensions, so the
# approve/deny half of this plugin is only reachable when the agent runs with
# something that asks. This is the same gate the captured fixtures used.
cp "$REPO/test/capture/extensions/permission-gate.ts" "$VAULT/permission-gate.ts"

# The plugin's settings: one agent, spawning the built adapter, which spawns pi
# with the same pinned model the captured fixtures used (DECISIONS #9).
node - "$VAULT" "$NODE" "$ADAPTER" "$MODEL" <<'NODE'
const fs = require("node:fs");
const [vault, nodeBin, adapter, model] = process.argv.slice(2);
const data = {
  agents: [
    {
      id: "pi",
      name: "Pi",
      command: nodeBin,
      args: [
        adapter,
        "--",
        "--model", model,
        "--thinking", "off",
        // The gate extension: without it pi never asks, so the modal, the
        // approve/deny round trip, and the adapter's permission bridge would
        // all be untestable in this vault.
        "-e", `${vault}/permission-gate.ts`,
      ],
    },
  ],
  activeAgentId: "pi",
};
fs.writeFileSync(`${vault}/.obsidian/plugins/obsidian-agent/data.json`, JSON.stringify(data, null, 2) + "\n");
NODE

chmod +x "$ADAPTER"
echo "$VAULT"
