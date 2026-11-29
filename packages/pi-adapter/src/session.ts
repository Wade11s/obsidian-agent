/**
 * One ACP session, backed by one spawned `pi --mode rpc --no-session`
 * process. Pi's RPC mode has no concept of multiple concurrent sessions
 * inside one process, so the mapping is 1:1 — `session/new` spawns a fresh
 * Pi process, `session/close` (or the connection closing) kills it.
 */
import { randomUUID } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { PiRpcClient } from "./pi-rpc-client.js";
import { errorStateUpdate, idleStateUpdate, promptBlocksToPiMessage, runningStateUpdate, translatePiEvent } from "./translate.js";

/** Timeout for the `abort` RPC command; see H3 in the Phase 1 review (ADR 0002). */
const CANCEL_RPC_TIMEOUT_MS = 3000;

/**
 * Grace period after `cancel()` during which `activeMessageId`/`promptInFlight`
 * are kept as-is instead of being cleared immediately, to absorb residual
 * `message_update` events Pi may still emit for the cancelled generation.
 * See H-1 in the Phase 1 second review (ADR 0003 follow-up).
 */
const CANCEL_GRACE_MS = 5000;

export interface PiSessionOptions {
  piBin: string;
  piArgs?: string[];
  cwd: string;
  env?: Record<string, string>;
  /** Called with every ACP update this session produces, for the adapter to forward via `session/update`. */
  onUpdate: (update: acp.SessionUpdate) => void;
}

export class PiSession {
  readonly sessionId: string;
  private readonly rpc: PiRpcClient;
  /** Current in-flight assistant message, if a prompt is streaming. */
  private activeMessageId: string | null = null;
  /** `idempotencyKey` -> `messageId` already inserted, per ACP's retry rule. */
  private readonly seenIdempotencyKeys = new Map<string, string>();
  /**
   * True while a prompt is in flight (between `prompt()` being called and
   * the matching `agent_settled`). Pi's RPC mode has no concept of
   * concurrent prompts within one process, and without this guard a second
   * `prompt()` call would silently reassign `activeMessageId`, causing the
   * FIRST message's remaining streamed deltas to be misattributed to the
   * SECOND message (data corruption in the chat transcript, not just a UI
   * glitch — see H2 in the Phase 1 review, ADR 0002).
   */
  private promptInFlight = false;
  /** True once the underlying Pi process has exited; blocks further use. */
  private dead = false;
  /**
   * Set by `cancel()` as a safety valve (H-1, Phase 1 second review): Pi's
   * `abort` does not guarantee the generation currently streaming actually
   * stops, so residual `message_update` events for it can keep arriving
   * after `cancel()` returns. Rather than clearing `activeMessageId` right
   * away — which would let those residual deltas get misattributed to
   * whatever prompt the user sends next (the same class of transcript
   * corruption H2 fixed for the "two overlapping prompt() calls" case,
   * just reached via cancel()+reprompt instead) — `promptInFlight` stays
   * true until the real `agent_settled` for the cancelled generation
   * arrives, so any residual deltas keep landing on the now-finished
   * (cancelled) message instead of a new one. This timer is the fallback
   * if `agent_settled` never comes.
   */
  private cancelGraceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: PiSessionOptions) {
    this.sessionId = randomUUID();
    this.rpc = new PiRpcClient({
      piBin: options.piBin,
      extraArgs: options.piArgs,
      cwd: options.cwd,
      env: options.env,
    });
    this.rpc.on("event", (record: Record<string, unknown>) => this.onPiEvent(record));
    this.rpc.on("stderr", (chunk: string) => {
      // TODO: surface this somewhere other than the adapter's own stderr
      // once there's a logging/notice channel back to the client.
      process.stderr.write(`[pi-adapter:${this.sessionId}] ${chunk}`);
    });
    // H4 (ADR 0002): without this, a Pi process that crashes or is killed
    // mid-stream never produces `agent_settled`, so the ACP session would
    // stay stuck reporting "running" forever with no way for the client to
    // know the underlying work died. Report it as an error-stopped idle
    // state instead, and mark the session dead so further prompt()/cancel()
    // calls fail fast rather than writing to a closed child process.
    this.rpc.on("exit", ({ code, signal }: { code: number | null; signal: NodeJS.Signals | null }) => {
      if (this.dead) return;
      this.dead = true;
      this.promptInFlight = false;
      this.activeMessageId = null;
      this.clearCancelGraceTimer();
      this.options.onUpdate(
        errorStateUpdate(`Pi process exited unexpectedly (code=${code}, signal=${signal})`),
      );
    });
  }

  private onPiEvent(record: Record<string, unknown>): void {
    const update = translatePiEvent(record, this.activeMessageId);
    if (update) this.options.onUpdate(update);
    if (record["type"] === "agent_settled") {
      this.activeMessageId = null;
      this.promptInFlight = false;
      this.clearCancelGraceTimer();
    }
  }

  private clearCancelGraceTimer(): void {
    if (this.cancelGraceTimer) {
      clearTimeout(this.cancelGraceTimer);
      this.cancelGraceTimer = null;
    }
  }

  /**
   * Sends one ACP prompt to Pi. Returns the `messageId` to echo back in the
   * `PromptResponse` — generated here since Pi's RPC `prompt` command does
   * not hand one back; Pi's own `idempotencyKey` is not used because Pi has
   * no concept of it, so retries are de-duplicated at this layer instead.
   */
  async prompt(request: acp.PromptRequest): Promise<string> {
    if (this.dead) throw new Error("Pi process for this session has exited; cannot accept a new prompt");

    if (request.idempotencyKey) {
      const existing = this.seenIdempotencyKeys.get(request.idempotencyKey);
      if (existing) return existing;
    }

    // H2 (ADR 0002): refuse a second prompt while one is still streaming,
    // rather than silently reassigning `activeMessageId` underneath it. The
    // caller (pi-adapter's `session/prompt` handler) surfaces this as an
    // ACP error; the ACP v2 UI layer is expected to disable sending while
    // `state_update` reports "running" so this should be rare in practice.
    if (this.promptInFlight) {
      throw new Error("A prompt is already in flight for this session; wait for it to finish or cancel it first");
    }

    const messageId = randomUUID();
    this.activeMessageId = messageId;
    this.promptInFlight = true;
    if (request.idempotencyKey) this.seenIdempotencyKeys.set(request.idempotencyKey, messageId);

    this.options.onUpdate(runningStateUpdate());
    const text = promptBlocksToPiMessage(request.prompt);
    try {
      await this.rpc.send({ type: "prompt", message: text });
    } catch (error) {
      // The `prompt` command itself failed to reach Pi (e.g. process already
      // dead) — don't leave the session stuck thinking a prompt is in flight.
      this.promptInFlight = false;
      this.activeMessageId = null;
      throw error;
    }
    return messageId;
  }

  async cancel(): Promise<void> {
    // L-2 (Phase 1 second review): the process is already gone and its exit
    // handler already reported a (more informative) error state — sending
    // `abort` to a dead child and re-announcing idle here would just be
    // redundant noise.
    if (this.dead) return;

    // H3 (ADR 0002): whether Pi's RPC `abort` command is request/response or
    // fire-and-forget is unconfirmed (no accessible docs/rpc.md to verify
    // against in this adapter package). A bounded timeout means a missing
    // response can't hang ACP's own cancellation contract, which expects a
    // prompt idle update regardless of what Pi's RPC layer does under the
    // hood.
    try {
      await this.rpc.send({ type: "abort" }, CANCEL_RPC_TIMEOUT_MS);
    } catch (error) {
      process.stderr.write(
        `[pi-adapter:${this.sessionId}] abort command did not complete cleanly: ${String(error)}\n`,
      );
    }

    // H-1 (Phase 1 second review): Pi's `abort` does NOT guarantee the
    // generation currently streaming actually stops — residual
    // `message_update` events for the cancelled generation can still
    // arrive after this point. Previously this method cleared
    // `activeMessageId`/`promptInFlight` immediately, which meant: if the
    // user used the chat view's new Stop button and immediately sent a new
    // prompt (its intended use), any residual deltas from the cancelled
    // generation would land on the NEW message instead of being dropped —
    // the same transcript-corruption class H2 fixed for overlapping
    // `prompt()` calls, reached through a different door.
    //
    // Fix: keep `activeMessageId`/`promptInFlight` as they were through a
    // short grace period. Any residual deltas during that window still
    // land on the cancelled message (which the client already treated as
    // finished — ACP's idempotent-snapshot rule makes extra, unseen
    // content on an already-"idle" message harmless) rather than a new
    // one, and a second `prompt()` during the window is correctly rejected
    // by the existing H2 guard instead of corrupting a new message. The
    // grace period ends as soon as the real `agent_settled` arrives
    // (clearing the timer early in `onPiEvent`), or after
    // `CANCEL_GRACE_MS` if Pi never settles at all.
    this.clearCancelGraceTimer();
    this.cancelGraceTimer = setTimeout(() => {
      this.cancelGraceTimer = null;
      this.promptInFlight = false;
      this.activeMessageId = null;
    }, CANCEL_GRACE_MS);

    // ACP's own cancellation contract expects an idle update promptly
    // regardless of what Pi's RPC layer does under the hood; the later real
    // `agent_settled` will emit a second idle update with no stop reason,
    // which is a safe no-op patch per ACP's idempotent-snapshot rule.
    this.options.onUpdate(idleStateUpdate("cancelled"));
  }

  async close(): Promise<void> {
    this.clearCancelGraceTimer();
    if (this.dead) return;
    await this.rpc.requestShutdown();
  }

  kill(): void {
    this.clearCancelGraceTimer();
    this.rpc.kill();
  }
}
