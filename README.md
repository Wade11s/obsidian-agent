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
| `docs/adr` | Why the system is shaped this way, and what was observed while building it. Start with `0001-architecture.md`; `0005-mvp-runtime-findings.md` is what real Obsidian showed. |
| `test/fixtures` | Captured `pi --mode rpc` transcripts (prompt, file edit, approved and denied permission dialogs, abort mid-stream). |
| `test/conformance` | Replays those fixtures into the built adapter and validates every emitted ACP record against the SDK's own generated schema and guards. |
| `test/capture` | Regenerates the fixtures from a real pi (`npm run capture:fixtures`). |
| `test/formal/connection-lifecycle` | Exhaustive schedule verification of the plugin's connection lifecycle. |

## Running

```sh
npm install
npm run build              # shared -> pi-adapter -> plugin (esbuild)
npm run typecheck
```

Verification, in order of how much it proves:

```sh
npm run verify:acp-conformance      # no model, no network: fixtures -> adapter -> SDK schema
npm run verify:plugin-replay        # no adapter, no model: recorded ACP -> the plugin bundle
npm run verify:connection-lifecycle # exhaustive schedules of connect/disconnect/session/prompt
npm test                            # live smoke + fake-Obsidian harness (needs pi and auth)
```

`npm run capture:fixtures` re-records `test/fixtures` from a live `pi`. It needs
provider auth and network; the recorded transcripts are committed so nothing else
does. `npm run record:acp` re-records the adapter↔plugin half
(`test/fixtures/acp/`) while replaying those transcripts.

Both stdio boundaries can be recorded and replayed: adapter↔pi by
`capture:fixtures` + `test/conformance/fake-pi.mjs`, adapter↔plugin by
`record:acp` + `test/conformance/fake-acp-agent.mjs` driving the built plugin.

## Using it

1. Install the adapter somewhere Obsidian can read:

   ```sh
   scripts/install-adapter.sh        # -> ~/.local/lib/obsidian-agent-adapter
   ```

   Do not install it under `~/Desktop`, `~/Documents` or `~/Downloads`. macOS
   protects those folders, and an adapter spawned by Obsidian blocks in `open(2)`
   on the TCC prompt before it runs any code (ADR 0005 §3). The script refuses
   nothing, but `scripts/dogfood-vault.sh` refuses those paths.

2. Copy `packages/plugin/dist/main.js`, `manifest.json` and `styles.css` into
   `<vault>/.obsidian/plugins/obsidian-agent/`, and enable “Obsidian Agent” in
   Settings → Community plugins.

3. In the plugin's settings, configure the agent command. For Pi:

   - Command: `node` (or an absolute path to node)
   - Args: `~/.local/lib/obsidian-agent-adapter/dist/index.js -- --model <provider/model> --thinking off`

   Then open the chat from the ribbon icon or the “Open agent chat” command.

4. **For approval prompts, the agent needs something that asks.** pi does not ask
   before a tool call ([docs/security.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md));
   the permission channel belongs to extensions. Add a gate extension, e.g. the
   one this repo uses for tests, to the agent args:

   ```
   -e <vault>/permission-gate.ts
   ```

   Without it, tool calls run unattended and the plugin's approve/deny modal is
   never used.

## Status

The MVP slice works, in real Obsidian on a scratch vault:

- a prompt streams agent text into the sidebar;
- a file-editing tool call renders a card with the operation and path, and, for
  `edit`, pi's unified diff (`-`/`+` lines);
- `session/request_permission` opens a modal; Allow reaches pi and the tool runs,
  Block leaves the file untouched and the card reads `denied`;
- Stop cancels mid-stream: the text stops and the state returns to Idle;
- closing the session, unloading the plugin, or quitting Obsidian stops the pi
  child (verified with `ps` and in the conformance run).

Deliberately out of this milestone (recorded in `DECISIONS.md`):

- `session/resume` and session persistence — a reconnect starts a new session and
  the chat view says so;
- terminal/bash output rendering, plans, usage, notices — diffs only;
- inline editor commands — the sidebar is the only surface;
- community-plugin packaging — `scripts/install-adapter.sh` plus a copied bundle
  is the current install path;
- `write` renders as an affected file with **no** diff body: pi's write result
  carries no patch, and the decision was not to synthesize one.

Known limitation: ACP `session/close` is sent by the plugin before it kills the
adapter, and the adapter stops each pi child on stdin EOF; if Obsidian is
force-killed while the adapter is stuck before its event loop (see ADR 0005 §3),
nothing can clean up. Normal quit, unload and reconnect leave no process behind.

## Verification

`npm run verify:acp-conformance` is the acceptance oracle. For each fixture it
spawns the built adapter with a fake `pi` that replays the recorded stdout and
blocks exactly where the client wrote to stdin, drives real ACP from the SDK's
client, answers permission requests the way the recording shows, then checks:

- every emitted record against the SDK's generated zod schema **and** its
  generated known-variant guards (zod alone accepts unknown variants by design);
- an emission contract: the adapter may emit only the variants, statuses, kinds
  and stop reasons listed in `test/conformance/tap.mjs`;
- that every pi record type in the fixtures is classified on purpose, and that an
  unknown type fails the run;
- fixture-specific outcomes: streamed text, the diff and its path, approve/deny
  reaching pi, `stopReason: "cancelled"`, and no surviving pi process after
  `session/close`.

A self-test first feeds the validator records it must reject, so a blind checker
cannot pass.

`npm run verify:connection-lifecycle` copies `connection-manager.ts` verbatim,
compiles it, and replays every schedule of up to 6 operations over `connect` /
`disconnect` / `ensureSession` / `prompt`, with each spawned process's handshake
and exit callback at every point they can occur (193,457 schedules; depth 7 adds
none). It is green, and its action alphabet was extended for a vault-path change
rather than trimmed. `.agents/skills/verify-connection-lifecycle/SKILL.md` states
the property and its scope.

## Agent tooling

`.agents/skills/` is not committed except for the one skill authored here; every
third-party skill is pinned in `skills-lock.json` by source repo, commit, path and
sha256.
