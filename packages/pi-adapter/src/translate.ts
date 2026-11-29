/**
 * Pure translation functions between Pi's RPC records (see pi-rpc-client.ts)
 * and ACP v2 `SessionUpdate` / prompt content.
 *
 * VERIFICATION STATUS (checked field-by-field against the installed
 * `@agentclientprotocol/sdk`'s dist/v2/schema/types.gen.d.ts on 2026-11-29):
 *  - `ContentChunk`, `ToolCallContentChunk`, `SessionUpdate` discriminated
 *    union: confirmed.
 *  - `TextContent`: confirmed (`{ text, annotations?, _meta? }`).
 *  - `RunningStateUpdate`: confirmed — only `{ background?, _meta? }`. No
 *    progress/percentage field exists in ACP v2; "running" carries no
 *    payload beyond background work.
 *  - `IdleStateUpdate`: confirmed. `stopReason` is NOT a free-form string —
 *    it is a closed set: "end_turn" | "max_tokens" | "max_turn_requests" |
 *    "refusal" | "cancelled" | ("error" with an `error` field) | a custom
 *    "_"-prefixed value | omitted/null. Passing an arbitrary string (e.g.
 *    "cancelled" is fine, but anything else is not) would violate the
 *    schema. `idleStateUpdate()` below is typed accordingly.
 *  - `AgentMessage`/`UserMessage`/`AgentThought`: confirmed — all three are
 *    `{ messageId, content?: ContentBlock[] | null, _meta? }` with patch
 *    semantics (whole-array replace). Not yet used in this skeleton; Pi's
 *    RPC mode only gives us streamed deltas today, so only the `*_chunk`
 *    update variants are produced.
 *  - `ToolCallContent`: confirmed as `Content | Diff | Terminal |
 *    SessionReference`, where `Content = { content: ContentBlock, _meta? }`
 *    (i.e. it wraps a ContentBlock, it does not equal one directly).
 *
 * Pi's own RPC event semantics (docs/json.md, docs/rpc.md), for the mapping
 * below:
 *  - `agent_end` closes one LOW-LEVEL run. Retries, compaction recovery,
 *    steering, and follow-up work can still continue afterwards — it does
 *    NOT mean the ACP session is idle.
 *  - `agent_settled` means Pi has no remaining automatic work for the
 *    session-level run. This is the correct trigger for ACP `idle`.
 *  - `message_update` carries `assistantMessageEvent.type` values
 *    including `text_delta` (`contentIndex`, `delta`) and, for tool calls,
 *    `toolcall_start`/`toolcall_delta`/`toolcall_end`. Only `text_delta` is
 *    translated today; tool-call mapping is a follow-up (see below).
 */
import type * as acp from "@agentclientprotocol/sdk/experimental/v2";

/** The closed set of ACP v2 stop reasons that need no extra payload. */
type SimpleStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

/** One chunk of streamed text, matching ACP's `agent_message_chunk`. */
export function agentMessageChunk(
  messageId: string,
  text: string,
): acp.SessionUpdate {
  // M2 (ADR 0003): `satisfies` instead of `as` — a typo'd discriminant
  // (e.g. "agent_message_chunk" misspelled, or a field name drifting from
  // the schema) now fails at compile time instead of being silently
  // accepted and discarded or erroring only at runtime on the ACP client.
  return {
    sessionUpdate: "agent_message_chunk",
    messageId,
    content: { type: "text", text },
  } satisfies acp.SessionUpdate;
}

/**
 * `state_update` reporting the session is actively working. Confirmed
 * against `RunningStateUpdate`: carries no fields beyond optional
 * `background` work, which this adapter does not yet report (Pi's RPC mode
 * exposes no concept of work independent of the current prompt).
 */
export function runningStateUpdate(): acp.SessionUpdate {
  return {
    sessionUpdate: "state_update",
    state: "running",
  } satisfies acp.SessionUpdate;
}

/**
 * `state_update` reporting the session went idle. `stopReason` must be one
 * of ACP's closed set (see `SimpleStopReason`) or omitted — Pi's RPC mode
 * does not report a stop reason on `agent_settled` itself (only `aborted:
 * boolean`), so callers pass `"cancelled"` after an explicit `abort` and
 * omit it otherwise, which is honest about what Pi actually tells us.
 */
export function idleStateUpdate(stopReason?: SimpleStopReason): acp.SessionUpdate {
  // M2 (ADR 0003) note: `satisfies` works for the other functions in this
  // file because they build a literal object inline. Here `stopReason` is
  // a union-typed PARAMETER, not a literal, so TypeScript cannot narrow it
  // to the specific discriminated-union member `satisfies` needs — it
  // only ever sees the general `SimpleStopReason` union, which isn't
  // structurally assignable to any single member of ACP's `SessionUpdate`
  // union. `as` remains necessary for this one function specifically; the
  // `SimpleStopReason` type (checked at the `idleStateUpdate()` call
  // sites) is still what keeps a typo'd/invalid stop reason from compiling.
  return {
    sessionUpdate: "state_update",
    state: "idle",
    ...(stopReason ? { stopReason } : {}),
  } as acp.SessionUpdate;
}

/**
 * `state_update` reporting the session went idle because the underlying
 * work failed — the `"error"` member of `IdleStateUpdate`'s `stopReason`
 * union, which carries an `error` field per `ErrorStopReason` (a JSON-RPC
 * error object). Used when the Pi child process itself exits unexpectedly
 * (H4, ADR 0002): there is no real JSON-RPC error from Pi to report, so a
 * minimal synthetic one carries the human-readable reason.
 */
export function errorStateUpdate(message: string): acp.SessionUpdate {
  return {
    sessionUpdate: "state_update",
    state: "idle",
    stopReason: "error",
    error: { code: -32603, message },
  } satisfies acp.SessionUpdate;
}

/**
 * Converts one Pi RPC session event into zero or one ACP `SessionUpdate`.
 * Returns `undefined` for events this adapter does not yet translate —
 * callers should ignore those rather than fail the session.
 */
export function translatePiEvent(
  record: Record<string, unknown>,
  activeMessageId: string | null,
): acp.SessionUpdate | undefined {
  const type = record["type"];

  if (type === "message_update" && activeMessageId) {
    const update = record["assistantMessageEvent"] as
      | { type?: string; delta?: string }
      | undefined;
    if (update?.type === "text_delta" && typeof update.delta === "string") {
      return agentMessageChunk(activeMessageId, update.delta);
    }
    // TODO: toolcall_start / toolcall_delta / toolcall_end -> tool_call_update
    // / tool_call_content_chunk. Needs a toolCallId scheme: Pi's `id` field
    // on toolcall_start is per-message-content-block, which should map 1:1
    // to ACP's toolCallId as long as Pi's ids are unique within the
    // session (unconfirmed — verify against a live run before relying on
    // it for anything beyond a skeleton).
    return undefined;
  }

  // Deliberately NOT mapped to idle: `agent_end` only closes one low-level
  // run and retries/compaction/steering can still follow. Only
  // `agent_settled` (Pi's "no more automatic work") maps to ACP `idle`.
  if (type === "agent_settled") {
    return idleStateUpdate();
  }

  // TODO: bash_execution_update -> terminal_update / terminal_output_chunk.

  return undefined;
}

/**
 * Flattens an ACP `PromptRequest.prompt` content-block array into the plain
 * text Pi's RPC `prompt` command expects. Pi's RPC mode does not understand
 * ACP content blocks, so anything beyond `text` is currently dropped with a
 * marker — revisit once Pi's RPC `images` field is wired through here.
 */
export function promptBlocksToPiMessage(blocks: ReadonlyArray<acp.ContentBlock>): string {
  const parts: string[] = [];
  for (const block of blocks) {
    const b = block as { type?: string; text?: string };
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    } else {
      parts.push(`[unsupported content block: ${String(b.type)}]`);
    }
  }
  return parts.join("\n\n");
}
