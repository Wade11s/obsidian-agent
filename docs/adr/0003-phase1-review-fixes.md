# ADR 0003: Phase 1 code review — findings and fixes

## Status
Accepted. Critical and High findings fixed; Medium/Low deferred to Phase 2
per reviewer recommendation.

## Context
A Phase 1 code review was performed by a separate review agent (Rex
subagent, `magpie/group/aws-quick-smart`, thinking=xhigh) over the entire
repository (no git history existed, so the whole tree was reviewed as
"new content"), following the `open-code-review-delegate` skill's
dimensions and severity grading (its `ocr` CLI steps were skipped — not
installed — but its review dimensions, severity grading, and coverage
requirements were followed).

The review's overall recommendation was: **do not proceed to Phase 2
without fixing the Critical and High findings**, because several of them
describe the exact class of fault (subprocess death / missing response)
that Phase 2's additional functionality (tool calls, permission UI,
terminal rendering) would build on top of and make harder to diagnose
later.

## Findings and fixes

### Critical

**C1 — `PiRpcClient` had no `'error'` listener on the child's `stdin`.**
A write to a stdin whose far end already closed (Pi process crashed or
was killed) emits an `'error'` on the stream; Node throws an uncaught
exception for a stream `'error'` with no listener, which would crash the
**entire pi-adapter process** — taking down every other session it was
concurrently serving, not just the one whose child died.
Fixed in `packages/pi-adapter/src/pi-rpc-client.ts`:
- Added `this.child.stdin.on("error", ...)`, rejecting all pending
  commands instead of letting the exception propagate uncaught.
- `child.on("exit", ...)` now also fails all pending commands (a command
  sent just before exit would otherwise hang forever waiting for a
  response that can never arrive).
- `send()` now checks `exitCode`/`signalCode`/`stdin.writable` up front
  and rejects immediately rather than attempting a write that is certain
  to fail.

**C2 — `AgentConnectionManager.connect()` compared only `config.id`.**
Editing the active agent's command, args, env, or cwd in Settings and
saving had **no effect**: the old child process kept running with its
original configuration, silently, with no error surfaced to the user.
Fixed in `packages/plugin/src/acp/connection-manager.ts`: added
`configsEqual()`, comparing `command`, `cwd`, `args` (order-sensitive),
and `env` in addition to `id`; any difference now forces a disconnect +
reconnect.

### High

**H1 — ADR 0002 silently dropped a known-risk item from ADR 0001.**
ADR 0001 listed `ctx.params`/`ctx.client` field names (inferred by
symmetry, not confirmed against `bindings.d.ts`) as an explicit open
follow-up. ADR 0002 claimed its own follow-up list was "unchanged from
ADR 0001, still pending" but the item was missing, while the
corresponding TODO comments in the code were untouched — meaning the risk
was never actually resolved, just lost from the tracking document. Fixed
by restoring the item in ADR 0002's "Open follow-ups" section with an
explicit correction note (see that document). The underlying risk itself
remains open; this ADR does not claim to have resolved it, only to have
stopped mis-tracking it.

**H2 — `PiSession.prompt()` had no concurrency guard.**
A second `prompt()` call while the first was still streaming would
silently reassign `activeMessageId`, causing the first message's
remaining streamed deltas to be misattributed to the second message —
actual data corruption in the chat transcript, not merely a UI glitch.
Fixed in `packages/pi-adapter/src/session.ts`: added a `promptInFlight`
guard that rejects a second `prompt()` call with a clear error while one
is already in flight, clearing the flag on `agent_settled`, on prompt
dispatch failure, and on session death.
(Reviewer also recommended disabling the chat view's Send button/Enter
key while `state_update` reports `"running"`. Deferred to Phase 2 along
with the "stop" button work in L3 — see Open follow-ups below — since it
is a UI-layer mitigation for the same root cause, not the data-corruption
bug itself, which is now fixed at the source.)

**H3 — `cancel()`'s `abort` RPC call had no timeout.**
Whether Pi's RPC `abort` command is request/response or fire-and-forget
is unconfirmed (no accessible `docs/rpc.md` in this adapter package to
verify against). If it never produces a matching `response` record, the
promise would hang forever, blocking ACP's own cancellation contract
(which expects a prompt idle update regardless of what Pi's RPC layer
does underneath). Fixed by adding optional `timeoutMs` support to
`PiRpcClient.send()` and passing a 3-second timeout from
`PiSession.cancel()`; a timeout is logged to stderr but does not prevent
the idle update from being sent — cancellation still completes promptly
either way.

**H4 — `PiSession` never listened for its own `PiRpcClient`'s `exit`
event.** If the Pi child process crashed or was killed mid-stream, the
ACP session would never receive `agent_settled`, so the client would see
the session stuck reporting `"running"` forever with no indication
anything went wrong — and subsequent `prompt()`/`cancel()` calls would
keep trying to write to the now-dead child's stdin (compounding into C1
territory before C1 was fixed). Fixed in `packages/pi-adapter/src/session.ts`:
subscribed to `rpc.on("exit", ...)`, which now emits a new
`errorStateUpdate()` (added to `packages/pi-adapter/src/translate.ts`,
using `IdleStateUpdate`'s `"error"` stop-reason member) and marks the
session `dead`, so further `prompt()`/`close()` calls fail fast with a
clear error instead of hanging or writing to a closed stream.

## Deferred to Phase 2 (reviewer-rated Medium/Low, not blocking)
- M1: whether the ACP SDK actually surfaces the `.code` property on a
  thrown `Error` as the JSON-RPC error code, or always falls back to
  -32603 — needs verification against the SDK's request-dispatch source,
  not just its type declarations.
- M3: `initialize`'s advertised `capabilities` make no statement about
  tool-call support, while `translate.ts` silently drops
  `toolcall_start`/`toolcall_delta`/`toolcall_end` and
  `bash_execution_update` events entirely — a user asking Pi to run a
  command currently sees nothing happen until it finishes.
- M4: `PiSession.close()`'s underlying `requestShutdown()` resolves once
  `stdin.end()`'s write callback fires, which only means the write side
  closed — not that the child process has actually exited. No
  timeout-then-`SIGKILL` fallback exists if Pi ignores the EOF.
- M5: unclear whether the ACP SDK auto-rejects in-flight
  `connection.agent.request(...)` calls when `connection.close()` is
  called, or leaves them hanging — `AcpConnectionHandle.close()` in
  `packages/plugin/src/acp/client.ts` does not address this.
- M6: `PiSession`'s `seenIdempotencyKeys` Map has no eviction; grows
  unbounded over a very long-lived session.
- M7 (from second review): `chat-view.ts`'s `handleSubmit()` catch block
  shows a generic "Prompt failed" message even when the failure is the H2
  guard rejecting a submission while the prior prompt is still running —
  should instead tell the user to wait or use Stop.
- M8 (from second review): `configsEqual()` in `connection-manager.ts`
  doesn't account for the `vaultPath` parameter `connectToAgent()` falls
  back to when `config.cwd` is unset, so a `vaultPath` change alone
  (e.g. if a future version reuses a plugin instance across vaults) would
  not trigger a reconnect — the same class of risk as C2, for a parameter
  outside the compared config object.
- L1: dead `pass` variable in `test/fake-obsidian-harness.mjs`.
- L2: Settings' "Active agent" dropdown has no explicit empty/placeholder
  option when `activeAgentId` is `null`.
- L4: `PiRpcClient.kill()` sends `SIGTERM` with no `SIGKILL` escalation if
  the child ignores it.

## Low-cost cleanup completed in this same pass
- **M2 — done.** Replaced `as acp.SessionUpdate` with
  `satisfies acp.SessionUpdate` in `agentMessageChunk()`,
  `runningStateUpdate()`, and `errorStateUpdate()` (`translate.ts`), so a
  typo'd discriminant field now fails at compile time. `idleStateUpdate()`
  specifically keeps `as`: its `stopReason` is a union-typed *parameter*,
  not a literal, and TypeScript cannot narrow a union parameter to the
  single discriminated-union member `satisfies` requires — this is
  documented inline where the exception lives, so the reviewer's concern
  (an unexplained/silent `as`) is addressed even though the assertion
  itself could not be fully eliminated there.
- **L3 — done.** Added a "Stop" button to the chat view
  (`packages/plugin/src/ui/chat-view.ts`), shown only while
  `state_update` reports `"running"`, wired to the already-complete
  `AgentConnectionManager.cancel()` path. This also gives users a way to
  end a running prompt before sending a new one, rather than hitting the
  H2 guard's rejection.
- **L5 — done.** Added `test:smoke`, `test:harness`, and a combined
  `test` script to the root `package.json`, so both verification scripts
  are discoverable via `npm test` instead of requiring the exact file
  path to be remembered.

## Verification after fixes (first pass)
`npm run typecheck` passes across all three workspace packages with no
errors, both after the Critical/High fixes and again after this pass's
M2/L3/L5 cleanup. `npm run build` succeeds for all three packages. `npm
test` (the new L5 entry point, running both `test/manual-acp-smoke.mjs`
and `test/fake-obsidian-harness.mjs`) passed cleanly after each round of
changes, confirming none of them regressed the Phase 1
send/receive/cancel round trips.

## Second review: a new High finding, and its fix

A second code review (same Rex session group, independent subagent) was
run specifically to re-verify the fixes above and audit the M2/L3/L5
cleanup. It independently confirmed every fix matched its ADR description
(including an isolated TypeScript compile test proving `idleStateUpdate()`
genuinely cannot use `satisfies` the way the other functions in
`translate.ts` do), and separately re-ran `npm run typecheck` itself
rather than trusting this document's claim.

It also found a new High-severity issue that the fixes above introduced
together, even though each fix individually was correct:

**H-1 (new) — the L3 Stop button made a `cancel()` → `prompt()` race
reachable that reintroduces H2's exact failure mode.** `cancel()` is
honest that Pi's `abort` does not guarantee the streaming generation
actually stops — but it was still clearing `activeMessageId`/
`promptInFlight` immediately and unconditionally. Before L3 added a Stop
button, nothing in the UI called `cancel()` followed immediately by a new
`prompt()` for the same session, so this never mattered in practice. L3's
Stop button exists specifically so a user can interrupt a prompt and
immediately ask something else — its primary intended use is exactly the
sequence that triggers the bug: any residual `message_update` events from
the cancelled generation that arrive after `cancel()` returns get
misattributed to the newly submitted message, corrupting the transcript —
the same class of bug H2 fixed for two overlapping `prompt()` calls,
reached through a different door.

Fixed in `packages/pi-adapter/src/session.ts` per the reviewer's suggested
direction: `cancel()` no longer clears `activeMessageId`/`promptInFlight`
immediately. Instead it starts a `CANCEL_GRACE_MS` (5s) grace-period timer;
any residual deltas that arrive during that window still land on the
already-cancelled (client-side already-idle) message rather than a new
one, and the H2 guard correctly rejects a `prompt()` attempted during the
window rather than letting it start prematurely. The timer is cleared
early if the real `agent_settled` arrives first, or by `close()`/`kill()`/
the process-`exit` handler, so it never fires against a session that has
already moved on.

**L-2 (new, same review) — `cancel()` didn't check `this.dead`.** If the
process had already exited (handled by H4's exit listener, which already
reports a more informative error state), calling `cancel()` afterward
would still try to send `abort` to the dead child and re-announce a
less-informative "cancelled" idle state over it. Fixed with an early
`if (this.dead) return;` guard at the top of `cancel()`.

Two Medium findings from the second review are deferred (not blocking,
added to the Phase 2 backlog below): the chat view's generic "Prompt
failed" message when the H2 guard rejects a submission doesn't tell the
user the first prompt is still running and Stop is available; and
`configsEqual()` doesn't account for the `vaultPath` parameter that
`connectToAgent()` falls back to when `config.cwd` is unset — the same
class of risk C2 fixed, just for a parameter outside the compared config
object.

## Verification after the H-1/L-2 fix
`npm run typecheck` passes with no errors. `npm run build` succeeds for
`pi-adapter` and `plugin`. `npm test` (both `test/manual-acp-smoke.mjs`
and `test/fake-obsidian-harness.mjs`) passed cleanly, confirming the grace-
period change did not regress the basic prompt round trip or the
notification-based cancel scenario.
