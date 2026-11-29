/**
 * One ACP session, backed by one spawned `pi --mode rpc --no-session` process.
 * Pi's RPC mode has no concept of multiple concurrent sessions inside one
 * process, so the mapping is 1:1 — `session/new` spawns a fresh Pi process,
 * `session/close` (or the connection closing) stops it.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { PiRpcClient } from "./pi-rpc-client.js";
import {
  PiSessionTranslator,
  errorStateUpdate,
  idleStateUpdate,
  promptBlocksToPiMessage,
  runningStateUpdate,
  type Translation,
} from "./translate.js";

/**
 * A cap on waiting for pi to confirm `abort`.
 *
 * `docs/rpc-commands.md` §abort: "Abort the current operation and wait for the
 * session to become idle before responding." So the normal path is a wait, not
 * a guess (ADR 0004 §1). If the cap expires, pi is still working; this adapter
 * says so on stderr instead of pretending the turn stopped.
 */
const ABORT_CONFIRM_TIMEOUT_MS = 30_000;

/** How long `close()` waits for pi to exit after stdin EOF before SIGKILL. */
const SHUTDOWN_TIMEOUT_MS = 5_000;

export interface PiSessionOptions {
  piBin: string;
  piArgs?: string[];
  cwd: string;
  env?: Record<string, string>;
  /** Called with every ACP update this session produces, for the adapter to forward via `session/update`. */
  onUpdate: (update: acp.SessionUpdate) => void;
  /**
   * Forwards a pi dialog to the ACP client as `session/request_permission`.
   * Injected by index.ts so this class never touches the ACP connection.
   */
  requestPermission: (request: acp.RequestPermissionRequest) => Promise<acp.RequestPermissionResponse>;
}

export class PiSession {
  readonly sessionId: string;
  private readonly rpc: PiRpcClient;
  private readonly translator: PiSessionTranslator;
  /** `idempotencyKey` -> `messageId` already inserted, per ACP's retry rule. */
  private readonly seenIdempotencyKeys = new Map<string, string>();
  /**
   * Prompts waiting for the current one to settle.
   *
   * ACP's cancellation contract (SDK `acp.d.ts`, `session/cancel`):
   * "A prompt sent after `session/cancel` is not rejected because the
   * cancellation is in progress. The agent inserts it, or holds it until the
   * cancelled work reported `idle`." So a prompt that arrives while pi is busy
   * is queued, never rejected: the user message is inserted immediately and its
   * pi command follows the settle. `session/prompt`'s response only reports the
   * inserted message id (`PromptResponse.messageId`), not the end of the turn.
   */
  private readonly queue: Array<{ message: string; messageId: string }> = [];
  /** True between dispatching a prompt command and pi's matching `agent_settled`. */
  private promptInFlight = false;
  /** True once the underlying Pi process has exited; blocks further use. */
  private dead = false;
  /** True between `close()`/`kill()` and the child's exit: the exit is expected. */
  private closing = false;

  constructor(private readonly options: PiSessionOptions) {
    this.sessionId = randomUUID();
    this.translator = new PiSessionTranslator(
      options.cwd,
      (update) => this.options.onUpdate(update),
      () => randomUUID(),
      (path) => existsSync(path),
    );
    this.rpc = new PiRpcClient({
      piBin: options.piBin,
      extraArgs: options.piArgs,
      cwd: options.cwd,
      env: options.env,
    });
    this.rpc.on("event", (record: Record<string, unknown>) => this.onPiRecord(record));
    this.rpc.on("stderr", (chunk: string) => {
      // TODO: surface this through a client-facing log channel once one exists
      // (ACP has `notice`, which the MVP does not use). stdout is the protocol.
      process.stderr.write(`[pi-adapter:${this.sessionId}] ${chunk}`);
    });
    this.rpc.on("exit", ({ code, signal }: { code: number | null; signal: NodeJS.Signals | null }) => {
      if (this.dead) return;
      this.dead = true;
      this.promptInFlight = false;
      this.queue.length = 0;
      this.translator.reset();
      if (this.closing) return;
      // Without this, a pi that crashes mid-stream never produces
      // `agent_settled`, so the ACP session would report "running" forever.
      this.options.onUpdate(
        errorStateUpdate(`Pi process exited unexpectedly (code=${code}, signal=${signal})`),
      );
    });
  }

  private onPiRecord(record: Record<string, unknown>): void {
    if (record["type"] === "extension_ui_request") {
      void this.onExtensionUiRequest(record).catch((error: unknown) => {
        process.stderr.write(
          `[pi-adapter:${this.sessionId}] permission bridge failed: ${String(error)}\n`,
        );
      });
      return;
    }

    const translation: Translation = this.translator.handle(record);
    if (translation.kind === "update") {
      this.options.onUpdate(translation.update);
    }
    if (translation.kind === "unknown") {
      // Not fatal for the live session — a newer pi may emit records this
      // adapter predates — but loud, and the conformance run fails on it.
      process.stderr.write(
        `[pi-adapter:${this.sessionId}] unknown pi RPC record type: ${String(record["type"])}\n`,
      );
    }

    if (record["type"] === "agent_settled") {
      this.promptInFlight = false;
      this.translator.reset();
      this.options.onUpdate(idleStateUpdate(record["aborted"] === true ? "cancelled" : undefined));
      this.startNextQueuedPrompt();
    }
  }

  /**
   * Bridges one pi dialog to ACP `session/request_permission` and writes the
   * answer back as `extension_ui_response`.
   *
   * pi's dialog methods block until the response arrives
   * (`docs/rpc-extension-ui.md` §Requests from Pi), so the whole permission
   * round trip is: pi tool_call hook → `select` → this method → ACP request →
   * user's modal → response → pi's extension → the tool runs or is blocked.
   */
  private async onExtensionUiRequest(record: Record<string, unknown>): Promise<void> {
    const id = String(record["id"]);
    const method = String(record["method"]);

    if (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor") {
      // Fire-and-forget methods (notify/setStatus/setWidget/setTitle/
      // set_editor_text) never get a response, and the MVP has no channel to
      // show them. Ignoring them is the documented behaviour.
      return;
    }

    if (method === "input" || method === "editor") {
      // ACP models free-text input as elicitation, which this adapter does not
      // implement. Answer cancelled so pi's dialog resolves instead of blocking
      // until its own timeout, and say why.
      process.stderr.write(
        `[pi-adapter:${this.sessionId}] dialog method "${method}" is not supported; answering cancelled\n`,
      );
      this.rpc.writeRaw({ type: "extension_ui_response", id, cancelled: true });
      return;
    }

    const subject = this.translator.permissionSubject();
    const labels = asStringArray(record["options"]);
    const options = method === "confirm" ? confirmOptions() : selectOptions(labels);
    const title =
      typeof record["title"] === "string" && record["title"] ? record["title"] : "Allow this tool call?";
    const description = typeof record["message"] === "string" ? record["message"] : undefined;

    const request: acp.RequestPermissionRequest = {
      sessionId: this.sessionId,
      title,
      ...(description ? { description } : {}),
      ...(subject ? { subject: { type: "tool_call", toolCall: subject } } : {}),
      options,
    };

    const response = await this.options.requestPermission(request);
    const outcome = response.outcome;

    if (outcome.outcome !== "selected") {
      this.rpc.writeRaw({ type: "extension_ui_response", id, cancelled: true });
      this.deny(subject?.toolCallId ?? null);
      return;
    }

    const chosen = options.find((option) => option.optionId === outcome.optionId);
    if (!chosen) {
      // The client sent an optionId this request never offered; ACP says that
      // means "not approved" (SDK acp.d.ts, session/cancel section).
      this.rpc.writeRaw({ type: "extension_ui_response", id, cancelled: true });
      this.deny(subject?.toolCallId ?? null);
      return;
    }

    if (method === "confirm") {
      const confirmed = chosen.kind.startsWith("allow");
      this.rpc.writeRaw({ type: "extension_ui_response", id, confirmed });
      if (!confirmed) this.deny(subject?.toolCallId ?? null);
      else this.approve(subject?.toolCallId ?? null);
      return;
    }

    // pi matches a select answer by value against the options it offered, so
    // answer with that label, recovered from the option id rather than from the
    // name a client could have rewritten for display.
    const index = Number(chosen.optionId.replace("option-", ""));
    const value = labels[index] ?? chosen.name;
    this.rpc.writeRaw({ type: "extension_ui_response", id, value });
    if (chosen.kind.startsWith("reject")) this.deny(subject?.toolCallId ?? null);
    else this.approve(subject?.toolCallId ?? null);
  }

  private approve(toolCallId: string | null): void {
    if (!toolCallId) return;
    this.options.onUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "in_progress",
    } satisfies acp.SessionUpdate);
  }

  private deny(toolCallId: string | null): void {
    const update = this.translator.deny(toolCallId);
    if (update) this.options.onUpdate(update);
  }

  /**
   * Sends one ACP prompt to Pi and returns the `messageId` echoed in the
   * `PromptResponse`. Generated here: pi's RPC `prompt` command hands none
   * back, and ACP's retry rule is de-duplicated at this layer instead.
   */
  async prompt(request: acp.PromptRequest): Promise<string> {
    if (this.dead) throw new Error("Pi process for this session has exited; cannot accept a new prompt");

    if (request.idempotencyKey) {
      const existing = this.seenIdempotencyKeys.get(request.idempotencyKey);
      if (existing) return existing;
    }

    const messageId = randomUUID();
    if (request.idempotencyKey) this.seenIdempotencyKeys.set(request.idempotencyKey, messageId);
    const message = promptBlocksToPiMessage(request.prompt);
    this.translator.userMessage(messageId, message);

    if (this.promptInFlight) {
      this.queue.push({ message, messageId });
      return messageId;
    }

    await this.dispatch(message);
    return messageId;
  }

  private async dispatch(message: string): Promise<void> {
    this.promptInFlight = true;
    this.options.onUpdate(runningStateUpdate());
    try {
      await this.rpc.send({ type: "prompt", message });
    } catch (error) {
      this.promptInFlight = false;
      this.options.onUpdate(errorStateUpdate(`Could not send the prompt to pi: ${String(error)}`));
      throw error;
    }
  }

  private startNextQueuedPrompt(): void {
    const next = this.queue.shift();
    if (!next || this.dead) return;
    void this.dispatch(next.message).catch((error: unknown) => {
      process.stderr.write(
        `[pi-adapter:${this.sessionId}] queued prompt ${next.messageId} failed: ${String(error)}\n`,
      );
    });
  }

  /**
   * Asks pi to abort. The idle update is emitted when pi reports
   * `agent_settled` with `aborted: true`, not here: `abort` answers only once
   * the session is idle (`docs/rpc-commands.md` §abort), so any idle update
   * emitted before that would be a claim about a state we have not observed.
   */
  async cancel(): Promise<void> {
    if (this.dead) return;

    try {
      await this.rpc.send({ type: "abort" }, ABORT_CONFIRM_TIMEOUT_MS);
      if (this.promptInFlight) {
        // pi is idle per the abort response but never sent `agent_settled`:
        // stop reporting "running" rather than leaving the client stuck.
        this.promptInFlight = false;
        this.translator.reset();
        this.options.onUpdate(idleStateUpdate("cancelled"));
        this.startNextQueuedPrompt();
      }
    } catch (error) {
      process.stderr.write(
        `[pi-adapter:${this.sessionId}] abort was not confirmed by pi: ${String(error)}; the turn may still be running\n`,
      );
    }
  }

  /** Stops the session: stdin EOF first, SIGKILL only if pi does not exit. */
  async close(): Promise<void> {
    if (this.dead) return;
    this.closing = true;
    this.queue.length = 0;
    const exited = this.rpc.waitForExit(SHUTDOWN_TIMEOUT_MS);
    await this.rpc.requestShutdown();
    if (!(await exited)) {
      process.stderr.write(
        `[pi-adapter:${this.sessionId}] pi did not exit within ${SHUTDOWN_TIMEOUT_MS}ms of stdin EOF; sending SIGKILL\n`,
      );
      this.rpc.kill("SIGKILL");
    }
  }

  kill(): void {
    this.closing = true;
    this.rpc.kill();
  }
}

/** ACP options for a pi `select` dialog, one per pi option. */
export function selectOptions(labels: string[]): acp.PermissionOption[] {
  return labels.map((label, index) => ({
    optionId: `option-${index}`,
    name: label,
    kind: permissionKind(label),
  }));
}

/** ACP options for a pi `confirm` dialog. */
export function confirmOptions(): acp.PermissionOption[] {
  return [
    { optionId: "confirm", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Deny", kind: "reject_once" },
  ];
}

/**
 * How a pi select label maps to ACP's permission kinds.
 *
 * The kind is what a client uses to colour and order the choice, so it has to
 * describe the label. Labels that announce neither allow nor reject semantics
 * (a select offering arbitrary choices) keep a custom `_`-prefixed kind, which
 * ACP reserves for exactly this: the client shows the label and no client-side
 * meaning is invented.
 */
export function permissionKind(label: string): string {
  if (/^(allow|approve|accept|yes|ok)\b/i.test(label)) return "allow_once";
  if (/^(block|deny|reject|no|cancel)\b/i.test(label)) return "reject_once";
  return "_choice";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
