# ADR 0004: Protocol questions settled from primary sources

## Status
Accepted (facts). Retires two assumptions that ADR 0002 and ADR 0003 record as
unconfirmed, and one structural gap nobody had flagged.

## Context
This repository carries several comments that say a protocol detail is
"unconfirmed", "inferred by symmetry", or not verifiable because the Pi docs
"are not accessible from this package". They were written when
`@earendil-works/pi-coding-agent` was not resolvable from the repo.

Both primary sources are on this machine and were read to write this ADR:

- Pi's docs, installed with the binary:
  `/Users/hwj/.pi/agent/install/releases/1.6.1/node_modules/@earendil-works/pi-coding-agent/docs/`
  (`rpc.md`, `rpc-commands.md`, `json.md`, `rpc-extension-ui.md`, `extensions.md`)
- the ACP SDK's generated method table:
  `node_modules/@agentclientprotocol/sdk/dist/v2/methods.d.ts`

Every claim below cites one of them. Nothing here is inferred, and nothing here
was decided by experiment yet — these are questions reading could answer, and
they are listed first precisely because they cost nothing to settle.

## Findings

### 1. `abort` is request/response, and it waits for idle — ADR 0002's H3 is closed

`rpc-commands.md` §abort:

> Abort the current operation and wait for the session to become idle before
> responding.
> `{"type": "abort"}` → `{"type": "response", "command": "abort", "success": true}`

Consequences, each of which contradicts something in the current code:

- `packages/pi-adapter/src/session.ts` says "whether Pi's RPC `abort` command is
  request/response or fire-and-forget is unconfirmed (no accessible docs/rpc.md
  to verify against in this adapter package)". Wrong on both counts: it is
  request/response, and the doc exists.
- The **premise of the H-1 grace window** — "Pi's `abort` does NOT guarantee the
  generation currently streaming actually stops" — is contradicted by the same
  sentence: the response only arrives once the session is idle. Residual
  `message_update` events after a *successful* abort response are not a
  documented behaviour, so the 5 s `CANCEL_GRACE_MS` window is protecting
  against the timeout path, not the normal one. Its comment must say that.
- `CANCEL_RPC_TIMEOUT_MS = 3000` now reads differently: it is not a guess about
  whether a response comes at all, it is a cap on a documented wait. A generation
  that takes longer than 3 s to abort currently ends the wait silently while pi
  is still working. That is a behaviour decision to revisit, not a comment fix.

### 2. ACP v2 has `session/close` and `session/resume`; the adapter implements neither

`methods.d.ts` lines 33–34: `readonly close: "session/close"`,
`readonly resume: "session/resume"`.

`packages/pi-adapter/src/index.ts` handles `initialize`, `session/new`,
`session/prompt` and the `session/cancel` notification. Consequences:

- `session/close` never arrives, so `PiSession.close()` and `PiSession.kill()`
  are dead code and the adapter's `Map<string, PiSession>` never shrinks. Every
  ACP session keeps its `pi` child process alive until the adapter is SIGTERMed.
- `session/resume` is unimplemented. Whether the MVP needs it is a product
  question, not a protocol one — out of scope here.

### 3. Pi's permission channel is the extension-UI sub-protocol, which the adapter does not read

`rpc-extension-ui.md` §Requests from Pi: dialog methods `select`, `confirm`,
`input`, `editor` are emitted as `extension_ui_request` records **on stdout** and
block until the client sends `extension_ui_response` on stdin with the matching
`id`. A dialog may carry `timeout`, and the agent auto-resolves it — the client
does not track timeouts.

This is the missing half of the MVP: it is exactly what ACP's
`session/requestPermission` round trip needs. Today the flow stops at both ends:

- the plugin wires no `onPermissionRequest`, so `client.ts` fails closed and
  answers every ACP permission request with `cancelled`;
- the adapter reads only `response` and session-event records from pi, so an
  `extension_ui_request` is not even seen. A pi that asks a question blocks
  until its own timeout.

### 4. Pi emits both message-level tool calls and execution-level tool events

`json.md` names `toolcall_start`, `toolcall_delta`, `toolcall_end`,
`tool_call`, `tool_execution_start`, `tool_execution_update`,
`tool_execution_end`, `bash_execution_update`. `extensions.md` lines 363–369 give
the ordering, including that a blocked or aborted call still gets
`tool_execution_end`.

`packages/pi-adapter/src/translate.ts` drops all of these. The TODO there is
correct that the exact ACP shapes are unverified; what this ADR settles is the
*set* of pi records that must map to ACP `tool_call` / `tool_call_update`, and
that `tool_execution_end` — not `toolcall_end` — is the record that observes every
finalized call.

## Not settled here

- The field-level shapes of those tool records, and therefore the exact ACP
  update they translate to. Needs a captured transcript, not a doc.
- Whether `ctx.params` / `ctx.client` are the correct handler-context accessors
  in `pi-adapter/src/index.ts`. Needs one live run.
- Whether the ACP SDK surfaces a thrown `Error`'s `.code` as the JSON-RPC code
  (ADR 0003, M1). Needs reading the SDK's dispatch source or one failing request.

## Consequences

- Four comments in `session.ts`, `translate.ts` and `index.ts` are now known to be
  wrong and must be rewritten with these citations as their behaviour changes
  land — not before, so each correction travels with the code it describes.
- `session/close` becomes an MVP requirement (process leak), and the
  permission sub-protocol becomes the critical path for "pi can edit a file at
  all".
- The 3 s abort timeout and the 5 s grace window are re-classified from
  "unconfirmed-protocol workaround" to "explicit behaviour choices", which means
  they can be argued about on their merits.
