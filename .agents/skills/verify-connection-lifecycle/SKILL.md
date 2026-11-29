---
name: verify-connection-lifecycle
description: "Order-dependent bugs in the plugin's agent-connection lifecycle: exhausting every schedule of connect/disconnect/ensureSession/prompt, with each spawned agent process's handshake and exit callback at every point they can arrive, against the real packages/plugin/src/acp/connection-manager.ts. Use after changing connection-manager.ts, the spawn/exit wiring in acp/client.ts, or the reconnect path in settings-tab.ts/main.ts saveSettings(); also use when the chat view says 'No agent connected. Configure one in Settings.' while an agent process is running, or when a settings edit to the agent command seems to have no effect."
---

# Verify: agent-connection lifecycle

## The property

**In one sentence:** the connection manager's visible state always describes the agent the plugin is actually connected to — an agent process that has already been replaced (killed by a reconnect, or by `disconnect()`) can never change what `isConnected`, `ensureSession()`, or `prompt()` do.

**The harm in one sentence:** when an old agent process's exit callback lands after a newer one has connected, the plugin believes it has no agent — the chat view reports `No agent connected. Configure one in Settings.` over a perfectly healthy agent process, the session is thrown away, and the next `connect()` spawns yet another process without killing the live one.

This is not a hypothetical: `settings-tab.ts` calls `plugin.saveSettings()` on **every keystroke** in the agent Command and Args fields, and `saveSettings()` → `connectActiveAgent()` → `manager.connect()`. Each keystroke kills one agent process and spawns another; each killed process's `exit` event arrives later, on the event loop, with no idea it has been superseded.

## Run it

```sh
npm run verify:connection-lifecycle        # or: node test/formal/connection-lifecycle/verify.mjs
```

Takes ~2 s (≈1.5 s of it is compiling the module under test), replays 78,199 schedules, exits 0 only on a pass. Flags: `--max-depth N` (default 6), `--show-all` (print every finding, not just the two most reachable), `--verbose`, `--refresh-coverage`.

It is green on the current code and still deliberately **not** part of
`npm test`: it needs ~2 s and a compiler, and `npm test` is the live end-to-end
smoke. Run it explicitly when touching the lifecycle.

## Does my change touch the verified code?

| | |
|---|---|
| Subject | `packages/plugin/src/acp/connection-manager.ts` — copied byte-for-byte on every run, then compiled |
| Hash at last confirmation | recorded in `test/formal/connection-lifecycle/coverage.json` (the run prints it and warns if it changed) |
| Recorded in | `test/formal/connection-lifecycle/coverage.json` |
| Sync commit | recorded in the same file; refresh it with `--refresh-coverage` after confirming the schedules still describe the code |
| Replacement seam | `test/formal/connection-lifecycle/seam-client.ts` stands in for `./client.js` |

If the run prints `WARNING the subject changed`, the hash no longer matches and you must decide whether the schedules still describe the code before trusting anything it says. The covered surface, by name:

- `AgentConnectionManager.connect()` — including the `configsEqual` early-return and the `onExit` callback it installs
- `AgentConnectionManager.disconnect()`
- `AgentConnectionManager.ensureSession()` — session creation, the in-flight
  `sessionPromise`, and the cached `sessionId`
- `AgentConnectionManager.prompt()` — which handle a prompt is forwarded to
- the `isConnected` getter
- `vaultPath` as part of connection identity: `connect(sameConfig, otherVault)`
  is an action, and a settled schedule must leave the live process spawned for
  the last requested vault (`connected-to-wrong-vault`, ADR 0003 M8)
- the `onUpdate` / `onPermissionRequest` / listener plumbing is *not* exercised
  (nothing calls `broadcast` in these schedules, and a permission question never
  spawns or replaces a process)

## Reading a failing schedule

Each numbered line is one thing that really happens in the plugin: a call the plugin makes, or one process event arriving. Read them in order, in the code's words — nothing is a modelling artefact.

The headline failure this check was built on (historical, fixed by the attempt
counter below), five steps:

```
1. connect(command=/opt/obsidian-agent-pi-adapter) → child #0 spawned, handshake in flight
2. child #0 handshake completes → connect() installs its handle
3. connect(command=/opt/obsidian-agent-pi-adapter-next) → child #1 spawned, handshake in flight
4. child #1 handshake completes → connect() installs its handle
5. child #0 "exit" callback fires
```

In `connection-manager.ts` terms: step 3 is the user typing one character into the Command field. `connect()` sees a config change, calls `disconnect()` (which kills child #0 asynchronously), and installs child #1's handle. Step 5 is child #0's SIGTERM finally landing — and the `onExit` closure installed in step 1 does `this.handle = null; this.sessionId = null` without asking *which* child exited, so it clears the state belonging to child #1. `isConnected` is now false with a live agent, and the next `connect()` will spawn a third process, because with `handle === null` it no longer takes the `configsEqual` early-return.

## What this run used to fail, and why it is green now

All five historical findings came from one missing idea: **`connect()` had no
notion of "am I still the newest attempt"**. `onExit`, the `configsEqual`
early-return, and the handle assignment all assumed the only connect ever in
flight was the current one.

| Rule the schedule broke | Shortest schedule (before the fix) |
|---|---|
| `superseded-exit-changes-state` | 5 steps: connect A, install #0, connect A2, install #1, #0 exits |
| `isConnected-disagrees-with-reality` | 6 steps: three overlapping connects leave a live child unowned |
| `connected-to-wrong-agent-config` | 4 steps: ADR 0002's C2 bug class |
| `disconnect-leaves-process-alive` | 3 steps: connect, disconnect, handshake lands |
| `two-agent-processes-alive` | 4 steps: two overlapping connects, nothing kills the loser |

The fix is an attempt counter: every `connect()` that will spawn and every
`disconnect()` increments it; `onExit`, handle installation, update forwarding and
session creation all check their captured attempt before touching state; a
handshake that loses the race closes its own process instead of leaking it.

**These rules are still the check.** Do not weaken an invariant to keep the run
green; when a new field or method joins the manager, extend the action alphabet
first (the table above is what happens otherwise).

## Scope and assumptions — what a pass would cover

A pass means: over every schedule of up to 6 operations drawn from `connect(cfg A)`, `connect(cfg A2)`, `connect(cfg A, identical)`, `connect(cfg A, identical, other vault)`, `disconnect()`, `ensureSession()`, `prompt(cachedSession)`, with each spawned child's handshake completion and each child's exit callback placed at **every** point where that event can occur, the manager's observable state matched the live agent process. 193,457 schedules, ~1–3 s. Depth 7 (1,848,909 schedules, ~32 s) finds nothing further; deeper schedules were not searched.

Assumptions the seam encodes, each copied from a line of `packages/plugin/src/acp/client.ts`:

- a child exists from `connect()` time, but the manager holds its handle only after the ACP handshake finishes;
- `handle.close()` kills the child, and the child's `exit` event lands afterwards, never before;
- a child that exits before its handshake completes makes `connectToAgent()` reject (the `initialize` request would never be answered).

Not covered, and not claimed:

- `cancel()` / the `session/cancel` notification path;
- `onUpdate` and listener broadcast;
- real ACP handshake semantics or real exit timing (the seam decides both);
- `configsEqual`'s `cwd`/`env` comparison (only `command`/`args` are varied by the three configs);
- `chat-view.ts`'s own cached `this.sessionId` after a reconnect — it now re-asks
  the manager before every prompt and announces a new session, but the manager
  still forwards whatever session id it is given;
- anything in `packages/pi-adapter` (see "Second target" below).

## Tool choice

No model checker: TLA+/TLC and its neighbours need a JVM, which this repo and the machines that build it do not have, and a hand-written TLA+ model of `connection-manager.ts` could drift from the code while looking authoritative. The state space here is tiny and its only nondeterminism is the two event timings, so the check enumerates those timings exhaustively over the **real** module instead. That is the whole design: source copied verbatim, compiled, one collaborator replaced at the `spawn()` boundary.

## Proof that the check can fail, and can pass

Both directions were exercised before this skill was handed over:

1. **Can fail on the real defect** — today's code, above: 5 findings.
2. **Can pass on a correct implementation** — the attempt counter described above
   is now the shipped implementation, and the run prints `PASS` on all 193,457
   schedules. The vault-path rule was proved live by deleting the vault
   comparison from `connect()`: exactly one finding, `connected-to-wrong-vault`,
   then restored.
3. **Catches a break from a passing baseline** — on top of the attempt counter,
   restoring the pre-C2 `configsEqual` (comparing `id`+`name` instead of
   `command`/`args`/`cwd`/`env`) produced exactly one finding,
   `connected-to-wrong-agent-config`, at 3 steps.

If you ever need to redo this: apply the change, run, revert, then confirm the hash is back to the value in `coverage.json`.

## Keeping this verification true

- **The manager gained a method, a field, or a new early return.** Extend the action alphabet in `verify.mjs` (`BASE_ACTIONS`, and `replay()`'s switch) *before* trusting a pass; today's schedules say nothing about a method they never call.
- **A new way to change agent config appeared** (e.g. per-vault agents). Add the config to `CONFIGS` and a matching `connect:<key>` action (or a `vault:` field, as the vault-path case does), so the `configsEqual` path is still covered.
- **After confirming that the schedules still describe the new code**, re-record:
  ```sh
  node test/formal/connection-lifecycle/verify.mjs --refresh-coverage
  ```
  That rewrites `coverage.json` with the new hash, git commit, depth, and current finding count. Never refresh without re-reading the covered-surface list above.
- **Bring the verification back in line** after a change that did not recheck it: `/skill:pstack-maintain-formal-verification-skill`.

## Second target, if you want another

`packages/pi-adapter/src/session.ts` makes a stronger promise than this one: *every streamed delta is delivered under the message id of the generation that produced it*. Its comment history (H2, H-1) is the same defect class — `cancel()` then re-prompt, with residual `message_update` events from the cancelled generation — but it is not cheaply exhaustible on the real code, because the events arrive through a spawned `pi` child rather than an injectable seam. It needs either a TLA+ model (which needs a JVM) or a refactor that makes the RPC event stream injectable.
