# ADR 0002: Phase 1 findings — ACP wiring bugs found and fixed, verification harnesses

## Status
Accepted. Phase 1 complete and verified.

## Context
Phase 1 scope was: harden the already-built pi-adapter ↔ Pi translation
link with two durable, re-runnable verifications — a standalone ACP smoke
test (`test/manual-acp-smoke.mjs`) spawning the built pi-adapter directly,
and a "fake Obsidian" wiring harness (`test/fake-obsidian-harness.mjs`,
`test/fake-obsidian.mjs`) that loads the actual built plugin bundle under
plain Node with a stubbed `obsidian` module, exercising
`onload()` → settings load → agent connect → `ensureSession()` →
`prompt()` → `onunload()` through the plugin's real code.

## Real bugs found and fixed during Phase 1

1. **ACP v2's `ClientApp` does not send `initialize` automatically.**
   `connection.initialized` only resolves once the client has itself sent
   an `initialize` request and received a successful response — confirmed
   against the SDK's `bindings.d.ts` (`initialize` is dispatched through
   the same `AgentRequestHandlersByMethod` as any other agent request;
   nothing in `ClientApp.connect(...)` sends it for the caller). The
   plugin's `connectToAgent()` in `packages/plugin/src/acp/client.ts` only
   awaited `connection.initialized` without ever requesting it — a bug
   that would hang every real connection attempt forever. Fixed by sending
   an explicit `initialize` request (with `protocolVersion: 2` and
   `info: { name, version }`) before awaiting `connection.initialized`.
   The same bug was caught and fixed in the smoke test script itself
   during its first draft.

2. **`IdleStateUpdate.stopReason` is a closed literal set, not a free
   string.** Confirmed against `dist/v2/schema/types.gen.d.ts`: it is
   `"end_turn" | "max_tokens" | "max_turn_requests" | "refusal" |
   "cancelled" | ("error" with an `error` field) | a custom "_"-prefixed
   value | omitted/null`. `translate.ts`'s `idleStateUpdate()` signature
   was tightened from `stopReason?: string` to a `SimpleStopReason` union
   to match.

3. **esbuild's CJS output needs an explicit `dist/package.json` override.**
   `packages/plugin/package.json` sets `"type": "module"` (needed for the
   ESM `esbuild.config.mjs` itself), and Node resolves an extension-less
   `.js` file's module system from the nearest `package.json` up the
   directory tree. Without an override, `require()`-ing the built
   `dist/main.js` throws `ReferenceError: module is not defined` because
   Node loads it as ESM. Obsidian's own plugin loader tolerates this in
   practice, but `test/fake-obsidian-harness.mjs` (and any other
   Node-based harness that `require()`s the bundle directly) does not.
   Fixed by having `esbuild.config.mjs` write
   `packages/plugin/dist/package.json` with `{"type": "commonjs"}` on
   every build, so the two module-system declarations never drift apart
   regardless of build order.

## Secondary finding: ACP SDK notification handler registration

Empirically confirmed (not found in the SDK's docstrings): calling
`clientApp.onNotification(method, handler)` a second time for the SAME
method does NOT replace the first handler. The second registration is
silently ignored; only the first handler keeps running for the
connection's lifetime. This surfaced as a bug in the smoke test script
itself (a second `session/cancel` scenario's assertions never fired)
rather than in the plugin or adapter code, but it's worth recording here
because the same pitfall would apply to any future code that tries to
swap a notification handler mid-connection. Workaround used throughout:
register exactly one handler per method for the whole connection's
lifetime, and dispatch to the current logic through a reassignable
closure variable instead of re-registering.

## Environment note: a long debugging detour that was NOT a code bug

During Phase 1 verification, `test/fake-obsidian-harness.mjs` initially
appeared to hang waiting for a streamed response. Direct, adapter-bypassing
tests (`echo ... | pi --mode rpc --no-session`) reproduced the same
"no assistant output, ever" symptom across several `--model` values,
including the project's self-deployed `dgx-spark` model (which rules out
upstream provider rate limiting) and with `--model` omitted entirely.
`pi auth check` reported `ready`; `--no-extensions` ruled out an
extension-side block (eliminating an earlier, since-disproven hypothesis
that a spawned `pi` subprocess deadlocks on inherited `PI_SESSION_*` env
vars from the parent session — explicitly tested by stripping those vars,
which did not change the outcome). The host was under heavy memory
pressure at the time (observed via `top`/`vm_stat`: ~15GB used of 15GB
physical, ~68MB free, load average ~3.9, five long-running interactive
`pi` processes already resident) which is the most likely explanation:
new subprocess scheduling and I/O can starve under that pressure in ways
that look like a silent protocol hang rather than an error. Once host
load returned to normal, both verification scripts passed on the first
re-run with no code changes. Recorded here so a future "it just hangs"
report is checked against host resource pressure before chasing the
adapter or Pi's RPC protocol again — and so the disproven env-var
inheritance hypothesis is not re-investigated from scratch.

## Verification evidence (final, passing run)

```
test/manual-acp-smoke.mjs:
  - initialize -> session/new -> session/prompt -> streamed
    agent_message_chunk ("pong") -> idle state_update: PASS
  - session/cancel as a notification (not a request) ->
    idle state_update with stopReason "cancelled": PASS

test/fake-obsidian-harness.mjs:
  - onload() connects to the configured agent: isConnected true
  - chat view type and both commands registered
  - ensureSession() + prompt() through the plugin's own
    AgentConnectionManager receives a streamed agent_message_chunk: true
  - onunload() disconnects cleanly: isConnected false afterward
  - PASS
```

Both scripts pin `--model magpie/mistral/deepseek-v4-1-flash-1017`
(note: hyphenated — `magpie/mistral/deepseek-v4.1-flash` with a dot is
NOT a real listed model id; passing it does not error but silently falls
into pi's "custom model id" fallback path) to keep verification runs fast
and cheap rather than consuming the default large-model budget.

## Open follow-ups
- `StateUpdate`/`ToolCallContent` non-chunk shapes beyond what's now
  confirmed in `translate.ts`'s header comment — tool-call and terminal
  mapping specifically (Phase 2 scope).
- Permission-request UI, plan display, and the vault-scoped MCP
  file-access bridge are still stubbed (Phase 2/3 scope).
- **CORRECTION (see ADR 0003, H1):** this list previously dropped an item
  from ADR 0001 — `ctx.params`/`ctx.client` field names in
  `pi-adapter/src/index.ts` and `plugin/src/acp/client.ts` are still
  inferred by symmetry with the SDK's documented shapes, not confirmed
  against a live connection's actual runtime values. The passing smoke
  tests exercise these code paths successfully, which is evidence the
  inference is correct, but does not constitute the explicit
  `bindings.d.ts` field-by-field check that ADR 0001 called for. Restored
  here after a Phase 1 code review caught the item missing from this list
  with no corresponding code change justifying its removal.
