# obsidian-agent

An Obsidian plugin that drives an AI coding agent from inside the vault, over the
[Agent Client Protocol](https://agentclientprotocol.com) v2 (preview). Pi is the
first backend; any ACP v2 agent should work without changing the plugin.

## Layout

| Path | What it is |
|---|---|
| `packages/plugin` | The Obsidian plugin. An ACP v2 **client** that spawns a configured command over stdio. Knows nothing about Pi. |
| `packages/pi-adapter` | A standalone process that is "just another ACP v2 agent" from the plugin's point of view. Internally spawns one `pi --mode rpc` child per ACP session and translates between the two protocols. |
| `packages/shared` | Types both processes agree on outside the ACP wire protocol (agent process config, settings shape). |
| `docs/adr` | Why the system is shaped this way, and what the Phase 1 reviews found. Start with `0001-architecture.md`. |
| `test/` | Node harnesses that drive the built bundle without a real Obsidian window. |
| `test/formal/connection-lifecycle` | Exhaustive schedule verification of the connection lifecycle. See below. |

## Running

```sh
npm install
npm run build          # shared -> pi-adapter -> plugin (esbuild)
npm test               # smoke + fake-Obsidian harness; needs `pi` on PATH
npm run typecheck
```

The plugin itself is loaded by copying `packages/plugin/dist/main.js`,
`manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/obsidian-agent/`.

## Status

Skeleton. Text streaming and cancellation round-trip through the plugin, the
adapter and a real `pi` process. Not implemented yet:

- permission requests — the plugin wires no handler, so it fails closed and a
  tool call that needs approval cannot be approved;
- tool-call, diff, plan and terminal rendering (the adapter currently drops those
  pi events);
- `session/close` in the adapter, so a closed ACP session leaves its `pi` child
  running and its session entry in memory;
- inline editor interaction.

## Verification

```sh
npm run verify:connection-lifecycle
```

Copies `packages/plugin/src/acp/connection-manager.ts` verbatim, compiles it, and
replays every schedule of up to 6 operations over `connect` / `disconnect` /
`ensureSession` / `prompt`, with each spawned agent process's handshake completion
and `exit` callback placed at every point they can occur. It exits non-zero: the
current code has 5 findings, all one root cause (`connect()` has no notion of
whether it is still the newest attempt, so a superseded process's exit callback
clears the live connection). `.agents/skills/verify-connection-lifecycle/SKILL.md`
states the property, its scope, and how to read a failing schedule.

## Agent tooling

`.agents/skills/` is not committed except for the one skill authored here; every
third-party skill is pinned in `skills-lock.json` by source repo, commit, path and
sha256.
