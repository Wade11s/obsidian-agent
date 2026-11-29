/**
 * Pure translation between Pi's RPC records (see pi-rpc-client.ts) and ACP v2
 * `SessionUpdate` values.
 *
 * Every pi record type this adapter can be handed is classified by
 * `translatePiRecord`: it either produces an ACP update, is deliberately
 * ignored with a stated reason, or is reported as `unknown`. There is no
 * fourth outcome and no silent `return undefined` — the replay conformance run
 * (`npm run verify:acp-conformance`) fails on any record type that is not
 * classified, so adding support for a new pi event is forced to be a decision
 * rather than an omission. Reasons cite the doc or fixture that justifies them.
 *
 * Schema sources, verified against the installed SDK
 * (`node_modules/@agentclientprotocol/sdk/dist/v2/schema/types.gen.d.ts`):
 *  - `agent_message_chunk` / `agent_thought_chunk` are `ContentChunk`
 *    (`{messageId, content: ContentBlock}`).
 *  - `tool_call_update` is an upsert keyed by `toolCallId` with patch semantics:
 *    omitted fields are unchanged, `null` unsets. A first-seen id starts at
 *    status `pending` and kind `other`.
 *  - `state_update` is `running | idle | requires_action | unknown`, and idle's
 *    `stopReason` is a closed set (see `idleStateUpdate`).
 *  - `ToolCallContent`'s diff variant is `{type:"diff", changes, patch?}`;
 *    `changes[].path` is absolute and authoritative, `patch.format` is
 *    `"git_patch" | string`.
 *
 * Pi event sources:
 *  - `docs/json.md` "Message events": `text_delta`/`thinking_delta` are
 *    delta-only on the wire; `text_end`/`thinking_end` carry authoritative
 *    content; `message_end` is the authoritative final message.
 *  - `docs/json.md` "Tool execution events": `tool_execution_start` carries
 *    `toolCallId`, `toolName` and full `args`; `tool_execution_end` carries the
 *    result and `isError`, and is the record that observes every finalized
 *    call — including blocked and aborted ones (`docs/extensions.md` §Tool
 *    Events: "Each of these still gets `tool_execution_end` with an error
 *    result").
 *  - `docs/rpc-extension-ui.md` §Requests from Pi: dialog methods arrive as
 *    `extension_ui_request` and block until the matching
 *    `extension_ui_response`.
 *
 * ADR 0004 settles which pi records matter; the field shapes above come from
 * `test/fixtures/*.json`, which are captured transcripts, not guesses.
 */
import { resolve } from "node:path";
import type * as acp from "@agentclientprotocol/sdk/experimental/v2";

/** The closed set of ACP v2 stop reasons that need no extra payload. */
export type SimpleStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

/** What one pi record turned out to be. */
export type Translation =
  /** Produces this ACP update. */
  | { kind: "update"; update: acp.SessionUpdate }
  /** Deliberately produces nothing, for the stated reason. */
  | { kind: "ignored"; reason: string }
  /** Produces an update, but through PiSessionTranslator's stateful path. */
  | { kind: "handled-elsewhere"; reason: string }
  /** A type this adapter has never seen. Never silent: the session logs it and conformance fails. */
  | { kind: "unknown" };

export function translatePiRecord(record: Record<string, unknown>): Translation {
  const type = record["type"];

  switch (type) {
    case "message_update": {
      const event = record["assistantMessageEvent"] as
        | { type?: string; contentIndex?: number; delta?: string }
        | undefined;
      return { kind: "handled-elsewhere", reason: `message_update/${String(event?.type)} is translated by PiSessionTranslator` };
    }

    case "tool_execution_start":
    case "tool_execution_end":
      return { kind: "handled-elsewhere", reason: `${String(type)} is translated by PiSessionTranslator` };

    case "tool_execution_update":
      return {
        kind: "ignored",
        reason: "partial tool output is not rendered in the diff-only MVP (DECISIONS.md 2026-11-29 #5)",
      };

    case "agent_start":
      return {
        kind: "ignored",
        reason: "agent_start opens a pi run; ACP only needs the running/idle state this adapter emits around prompt()",
      };

    case "agent_end":
      return {
        kind: "ignored",
        reason:
          "agent_end closes one low-level pi run only; retries, compaction and steering can still continue (docs/json.md), so it must not become ACP idle",
      };

    case "turn_start":
      return {
        kind: "ignored",
        reason: "turn_start is pi's assistant-turn boundary; ACP messages are reported from message_start/message_end instead",
      };

    case "turn_end":
      return {
        kind: "ignored",
        reason: "turn_end duplicates the tool results already reported from tool_execution_end (fixtures: edit-allow step 30)",
      };

    case "message_start":
      return { kind: "handled-elsewhere", reason: "message_start opens an ACP message in PiSessionTranslator" };

    case "message_end":
      return { kind: "handled-elsewhere", reason: "message_end closes an ACP message in PiSessionTranslator" };

    case "agent_settled":
      // Handled by the session, which owns the idle state and prompt lifecycle;
      // routing it through here too would emit a second, duplicate idle update.
      return { kind: "handled-elsewhere", reason: "agent_settled is handled by PiSession, which owns running/idle" };

    case "extension_ui_request":
      return { kind: "handled-elsewhere", reason: "extension_ui_request is handled by PiSession's permission bridge" };

    case "response":
      return { kind: "handled-elsewhere", reason: "response records are correlated by PiRpcClient and never reach the translator" };

    case "bash_execution_update":
      return {
        kind: "ignored",
        reason:
          "bash_execution_update streams a direct RPC `bash` command's output (docs/json.md), not a tool call; the MVP renders diffs only",
      };

    case "queue_update":
      return { kind: "ignored", reason: "queue_update is pi's steering/follow-up queue; ACP has no update variant for it" };
    case "entry_appended":
      return { kind: "ignored", reason: "entry_appended is an extension session entry; not part of the ACP slice" };
    case "session_info_changed":
      return { kind: "ignored", reason: "session_info_changed would map to session_info_update; the MVP does not name sessions" };
    case "thinking_level_changed":
      return { kind: "ignored", reason: "thinking_level_changed is pi configuration state; ACP has no update variant for it" };
    case "compaction_start":
    case "compaction_end":
      return {
        kind: "ignored",
        reason: "compaction_* would map to ACP compaction_update; deferred with plan/terminal rendering (DECISIONS.md 2026-11-29 #5)",
      };
    case "auto_retry_start":
    case "auto_retry_end":
    case "summarization_retry_scheduled":
    case "summarization_retry_attempt_start":
    case "summarization_retry_finished":
      return {
        kind: "ignored",
        reason: "retry events are pi-internal progress; ACP stays running until agent_settled",
      };
    case "extension_error":
      return {
        kind: "ignored",
        reason: "extension_error is an extension failure pi reports; the adapter has no ACP variant that carries it",
      };

    default:
      return { kind: "unknown" };
  }
}

/**
 * Stateful half of the translation: everything that needs to remember what pi
 * said earlier (an open assistant message, a tool call's args, whether the user
 * denied it). The session owns one of these per ACP session and feeds it every
 * non-`response` record in order.
 */
export class PiSessionTranslator {
  /** Assistant message currently streaming, opened by message_start. */
  private openMessageId: string | null = null;

  /** Per pi toolCallId state, so a tool_call_update can patch a known call. */
  private readonly toolCalls = new Map<string, ToolCallState>();

  constructor(
    private readonly cwd: string,
    private readonly emit: (update: acp.SessionUpdate) => void,
    private readonly newId: () => string,
    private readonly fileExists: (path: string) => boolean,
  ) {}

  /** Forgets every in-flight call; used when the turn ends or the process dies. */
  reset(): void {
    this.openMessageId = null;
    this.toolCalls.clear();
  }

  /** Emits the ACP user_message echo whose id the prompt response returns. */
  userMessage(messageId: string, text: string): void {
    this.emit({
      sessionUpdate: "user_message",
      messageId,
      content: [{ type: "text", text }],
    } satisfies acp.SessionUpdate);
  }

  /**
   * The tool call a permission dialog is about, as an ACP permission subject.
   *
   * pi's `extension_ui_request` carries no toolCallId, so the link is by order:
   * the dialog for a call arrives right after that call's
   * `tool_execution_start` (fixtures/write-allow steps 15-16). With more than
   * one call unfinished — pi preflights sibling calls sequentially before
   * executing them concurrently (docs/extensions.md §tool_call) — the link is
   * genuinely unknown, so no subject is claimed rather than a guessed one.
   */
  permissionSubject(): acp.ToolCallUpdate | null {
    const unfinished = [...this.toolCalls.entries()].filter(([, call]) => call.status === "pending");
    if (unfinished.length !== 1) return null;
    const [toolCallId, call] = unfinished[0]!;
    return {
      toolCallId,
      name: call.name,
      title: call.title,
      kind: call.kind,
      status: "pending",
      rawInput: call.args,
      ...(call.path ? { locations: [{ path: call.path }] } : {}),
    };
  }

  /**
   * Records the user's denial and returns the ACP update that marks the call
   * cancelled. `tool_execution_end` alone cannot carry this: a blocked call
   * arrives as `isError: true` with `details: {}` (fixtures/edit-deny step 25),
   * indistinguishable from a tool that failed on its own.
   */
  deny(toolCallId: string | null): acp.SessionUpdate | null {
    if (!toolCallId) return null;
    const call = this.toolCalls.get(toolCallId);
    if (!call) return null;
    call.denied = true;
    call.status = "cancelled";
    return {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "cancelled",
    } satisfies acp.SessionUpdate;
  }

  /** Applies one pi record; may emit zero, one, or several ACP updates. */
  handle(record: Record<string, unknown>): Translation {
    const type = record["type"];

    if (type === "message_start") {
      const message = record["message"] as { role?: string } | undefined;
      this.openMessageId = message?.role === "assistant" ? this.newId() : null;
      return { kind: "handled-elsewhere", reason: "message_start opens an ACP message; no update of its own" };
    }

    if (type === "message_end") {
      this.openMessageId = null;
      return { kind: "handled-elsewhere", reason: "message_end closes an ACP message; no update of its own" };
    }

    if (type === "message_update") {
      const event = record["assistantMessageEvent"] as
        | { type?: string; contentIndex?: number; delta?: string }
        | undefined;
      if (!this.openMessageId) {
        return { kind: "ignored", reason: "a delta arrived outside an open assistant message" };
      }
      if (event?.type === "text_delta" && typeof event.delta === "string") {
        this.emit({
          sessionUpdate: "agent_message_chunk",
          messageId: this.openMessageId,
          content: { type: "text", text: event.delta },
        });
        return { kind: "ignored", reason: "text_delta was emitted as an agent_message_chunk" };
      }
      if (event?.type === "thinking_delta" && typeof event.delta === "string") {
        this.emit({
          sessionUpdate: "agent_thought_chunk",
          messageId: this.openMessageId,
          content: { type: "text", text: event.delta },
        });
        return { kind: "ignored", reason: "thinking_delta was emitted as an agent_thought_chunk" };
      }
      // text_start/text_end/thinking_start/thinking_end repeat content the
      // deltas already carried; toolcall_* is the model's request, and the
      // parsed arguments are reported from tool_execution_start instead.
      return { kind: "ignored", reason: `message_update/${String(event?.type)} carries no ACP chunk of its own` };
    }

    if (type === "tool_execution_start") {
      const toolCallId = String(record["toolCallId"]);
      const name = String(record["toolName"]);
      const args = (record["args"] ?? {}) as Record<string, unknown>;
      const rawPath = typeof args["path"] === "string" ? String(args["path"]) : null;
      const path = rawPath ? resolve(this.cwd, rawPath) : null;
      // Stat before the tool runs: ACP's diff `operation` describes the file,
      // and after a write the previous existence is unknowable.
      const existedBefore = path ? this.fileExists(path) : false;
      const kind = toolKindFor(name);
      const title = toolTitle(name, args);
      this.toolCalls.set(toolCallId, {
        name,
        kind,
        title,
        args,
        path,
        existedBefore,
        denied: false,
        status: "pending",
      });
      return {
        kind: "update",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          name,
          title,
          kind,
          status: "pending",
          rawInput: args,
          ...(path ? { locations: [{ path }] } : {}),
        } satisfies acp.SessionUpdate,
      };
    }

    if (type === "tool_execution_end") {
      const toolCallId = String(record["toolCallId"]);
      const known = this.toolCalls.get(toolCallId);
      const isError = record["isError"] === true;
      const status: acp.ToolCallStatus = known?.denied ? "cancelled" : isError ? "failed" : "completed";
      const result = record["result"] as { content?: unknown[]; details?: { patch?: unknown } } | undefined;
      // A diff describes what the file became; a failed or denied call did not
      // change it, so reporting one would claim a write that never happened.
      const content = status === "completed" && known ? diffContent(known, result) : null;
      const update: acp.SessionUpdate = {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status,
        ...(result !== undefined ? { rawOutput: result } : {}),
        ...(content ? { content: [content] } : {}),
      };
      this.toolCalls.delete(toolCallId);
      return { kind: "update", update };
    }

    if (type === "tool_execution_update") {
      return {
        kind: "ignored",
        reason: "partial tool output is not rendered in the diff-only MVP (DECISIONS.md 2026-11-29 #5)",
      };
    }

    return translatePiRecord(record);
  }
}

interface ToolCallState {
  name: string;
  kind: acp.ToolKind;
  title: string;
  args: Record<string, unknown>;
  /** Absolute path, when the tool takes one. */
  path: string | null;
  existedBefore: boolean;
  denied: boolean;
  status: acp.ToolCallStatus;
}

/** ACP `agent_message` classification of pi tool names. */
export function toolKindFor(name: string): acp.ToolKind {
  switch (name) {
    case "edit":
    case "write":
      return "edit";
    case "read":
      return "read";
    case "bash":
    case "powershell":
      return "execute";
    case "grep":
    case "find":
    case "ls":
      return "search";
    case "delete":
      return "delete";
    case "move":
      return "move";
    default:
      return "other";
  }
}

/** Plain-text title for a tool call, shown next to the status in the client. */
export function toolTitle(name: string, args: Record<string, unknown>): string {
  const path = typeof args["path"] === "string" ? args["path"] : null;
  const base = path ? path.split("/").at(-1) ?? path : null;
  if (name === "bash" && typeof args["command"] === "string") {
    const command = args["command"].replace(/\s+/g, " ").trim();
    return command.length > 80 ? `${command.slice(0, 77)}…` : command;
  }
  if (base) return `${name} ${base}`;
  return name;
}

/**
 * The ACP diff content for a finalized edit.
 *
 * Only pi's `edit` tool reports a patch (`result.details.patch`, a standard
 * unified diff; fixtures/edit-allow step 32). `write` reports nothing but
 * "Successfully wrote to …", so it gets `changes[]` with no patch text, which
 * ACP requires clients to tolerate (`Diff.patch` is optional). DECISIONS.md
 * 2026-11-29 #2 chose that over synthesising a whole-file patch.
 */
function diffContent(
  known: ToolCallState,
  result: { details?: { patch?: unknown } } | undefined,
): acp.ToolCallContent | null {
  // Only file-mutating tools produce a diff. A read also carries a `path`, and
  // reporting one as an affected file would claim a change that never happened
  // (observed in real Obsidian 2026-11-29: `read notes.md` rendered as
  // "modify …" with no patch).
  if (known.name !== "edit" && known.name !== "write") return null;
  if (!known.path) return null;
  const patch = result?.details?.patch;
  const changes: acp.DiffChange[] = known.name === "write" && !known.existedBefore
    ? [{ operation: "add", path: known.path }]
    : [{ operation: "modify", path: known.path }];
  const content: acp.ToolCallContent = {
    type: "diff",
    changes,
    ...(typeof patch === "string" && patch.length > 0
      ? { patch: { format: "git_patch", text: patch } }
      : {}),
  };
  return content;
}

/** `state_update` reporting the session is actively working. */
export function runningStateUpdate(): acp.SessionUpdate {
  return { sessionUpdate: "state_update", state: "running" } satisfies acp.SessionUpdate;
}

/**
 * `state_update` reporting the session went idle. `stopReason` is ACP's closed
 * set; pi reports only `agent_settled.aborted`, so callers pass `"cancelled"`
 * when it is true and omit the reason otherwise rather than inventing one.
 */
export function idleStateUpdate(stopReason?: SimpleStopReason): acp.SessionUpdate {
  // `as` is required here and only here: `stopReason` is a union-typed
  // parameter, not a literal, so TypeScript cannot narrow it to the single
  // discriminated-union member `satisfies` needs (ADR 0003, M2).
  return {
    sessionUpdate: "state_update",
    state: "idle",
    ...(stopReason ? { stopReason } : {}),
  } as acp.SessionUpdate;
}

/**
 * `state_update` reporting the session went idle because the underlying work
 * failed — the `"error"` member of ACP's idle stop reasons.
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
 * Flattens an ACP `PromptRequest.prompt` content-block array into the plain
 * text Pi's RPC `prompt` command expects. Pi's RPC mode takes one `message`
 * string; non-text blocks are marked rather than silently dropped.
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
