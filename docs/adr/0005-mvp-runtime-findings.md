# ADR 0005: The MVP slice, and what the real runtime proved

## Status
Accepted. The slice works in real Obsidian; the findings below are observations,
not inferences.

## Context
ADR 0004 settled what the two protocols say. This ADR records what happened when
the adapter and plugin were built against captured transcripts, and then loaded
into Obsidian 1.15.1 on macOS against a scratch vault
(`scripts/dogfood-vault.sh`, DECISIONS.md 2026-11-29 #8).

Evidence for every claim here:

- `test/fixtures/*.json` — five captured `pi --mode rpc --no-session`
  transcripts (prompt-settle, write-allow, edit-allow, edit-deny,
  abort-stream), replayed by `npm run verify:acp-conformance`.
- The conformance run itself, which validates every ACP record against the SDK's
  generated schema and known-variant guards, and fails on any pi record type the
  adapter has not classified.
- The Obsidian run: screenshots of the transcript, `cat` of the edited file, and
  `ps` output, all reproduced in this ADR by description.

## What the runtime proved

### 1. The slice works end to end in Obsidian

A prompt in the sidebar caused pi to call `edit`, the permission modal asked,
Allow reached pi, the tool ran, the chat rendered `-beta` / `+delta` in the diff
block, and `cat notes.md` showed `delta` on disk. Deny on the same prompt left
the file unchanged and the tool card read `denied`. Stop during a 1200-word
generation ended the turn: two screenshots six seconds apart were byte-identical
and the status returned to Idle.

This is the first evidence that the plugin's client half and the adapter's agent
half interoperate over real ACP in Obsidian's Electron renderer. `node:child_process`,
`Readable.toWeb`/`Writable.toWeb`, and the esbuild CJS bundle all work there.

### 2. A live vault needs something to ask, or the permission path is dead code

pi does not ask for approval before a tool call (`docs/security.md`). The
permission channel is an **extension** facility (`docs/rpc-extension-ui.md`), so
a vault whose pi runs without a gate extension never produces an
`extension_ui_request`, and the plugin's modal is unreachable. The scratch vault
therefore ships `test/capture/extensions/permission-gate.ts` and passes it with
`-e`. Consequences:

- The README cannot claim "tool calls can be approved" without saying that the
  agent must be configured with a gate. It now does say so.
- An auto-approve mode would have hidden this: with no gate, approve and deny are
  indistinguishable from "nothing asked". That is why the modal was exercised
  against a real dialog instead of being declared working.

### 3. macOS TCC can stop the adapter before it runs a single line

The first Obsidian run spawned the adapter (`ps` showed the exact command) and it
never answered `initialize`. Instrumentation showed `child.stdout` produced no
data at all, while a `/bin/echo` child and even another `node -e` child did. A
`sample(1)` of the hung process showed the Node main thread parked in
`uv_fs_open` while loading its own module.

Cause: the repository lives under `~/Desktop`, which macOS protects. A process
spawned by Obsidian inherits Obsidian's TCC grant, so `open(2)` blocked on the
"Obsidian.app would like to access files in your Desktop folder" prompt. Nothing
in the adapter or plugin was wrong; the deployment was.

Fix taken: `scripts/install-adapter.sh` installs the adapter under
`~/.local/lib/obsidian-agent-adapter` with its two runtime dependencies
(`@agentclientprotocol/sdk`, `zod`) and smoke-tests the installed copy. The
alternative — granting Obsidian access to Desktop — was rejected as a privacy
decision that belongs to the owner, not to this repository.

This also means the adapter must be documented as needing a readable install
location, not "wherever the repo happens to be".

### 4. A `read` was rendering as a file modification

In the first real Obsidian run the transcript showed `read notes.md` with
"modify /…/notes.md — pi reported no patch text". The translator attached a diff
to any tool call carrying a `path`. Fixed: only `edit` and `write` produce diff
content. The conformance fixtures did not catch it because they exercised a diff
for `edit` and none for `write`; this is the class of bug only a real transcript
surfaces.

### 5. `write` renders as an affected file with no diff body

As decided (DECISIONS.md #2) and observed: the write card shows `add`/`modify`
plus the path and the line "pi reported no patch text for this change." The
rendered-hunk proof therefore uses `edit`, whose `tool_execution_end.result.details.patch`
carries pi's unified diff.

### 6. Cancel is observed, not assumed

pi's `abort` response arrives **after** `agent_settled` (fixtures/abort-stream:
the response is the last record). The adapter therefore reports the idle
`state_update` from `agent_settled(aborted:true)` and no longer emits a synthetic
idle on the cancel path; the 5 s grace window of ADR 0003 was deleted because its
premise (deltas arriving after a successful abort) is not a documented behaviour.

### 7. Shutdown paths, measured

- `session/close` asks the adapter to stop its pi child: stdin EOF, then SIGKILL
  after 5 s. The conformance run asserts the replayed pi process is gone.
- Closing the ACP connection stops every session's pi child, so a plugin that
  dies without closing its session does not orphan pi.
- Quitting Obsidian with a live session left no adapter and no pi process behind.
- Disabling or deleting the active agent, and plugin unload, go through the same
  `handle.close()`, which closes the ACP session before killing the adapter.
  plugin unload was observed only under the fake-Obsidian harness (real Obsidian:
  quit; the settings toggle was not driven to completion by hand).
- A *force-kill* of Obsidian while the adapter is stuck before its event loop
  (the TCC case) does leave the adapter running, because nothing can run in it.
  That is a limitation of the process model, not of the shutdown code.

### 8. The oracle needed two layers

The SDK's generated zod schema accepts unknown `sessionUpdate` variants, custom
tool statuses and custom idle stop reasons by design (`UnknownVariant`,
`preserveCustomPayload`). Validating against zod alone would have passed a
misspelled discriminant. The conformance run therefore also requires each
`session/update` to match exactly one generated `SessionUpdate.isX(...)` guard and
adds an **emission contract** listing what this adapter is allowed to emit. The
self-test feeds the validator records it must reject, so a blind validator cannot
look like a green run.

### 9. Both stdio boundaries replay without a model

- adapter↔pi: `test/capture/capture.mjs` records; `test/conformance/fake-pi.mjs`
  replays into the real adapter.
- adapter↔plugin: `verify:acp-conformance --record-acp` records both directions
  into `test/fixtures/acp/`; `test/conformance/fake-acp-agent.mjs` replays them
  into the built plugin bundle (with `test/fake-obsidian.mjs` for the `obsidian`
  module). The replay asserts the plugin received exactly the recorded updates,
  asked for permission with the recorded title, and left no process behind.

## Consequences

- The README's status section, the Settings prerequisites, and the dogfood script
  all state the gate-extension requirement and the install location.
- `npm run verify:acp-conformance` is the acceptance oracle: no model, no
  network, and it fails on an unclassified pi record or a schema/guard violation.
- `npm run verify:connection-lifecycle` is green over 193,457 schedules
  (1,848,909 at depth 7), with the checker extended — not weakened — to cover a
  vault-path change and to assert the live process belongs to the last requested
  vault.
- The adapter's comments that said a protocol detail was unconfirmed now cite
  `docs/*.md` or a fixture.
- Known limitation to state plainly: ACP `session/resume` and session persistence
  are not implemented (DECISIONS #3), so a reconnect starts a new session and the
  chat view says so in the transcript.
