/**
 * Thin client for Pi's own RPC mode (`pi --mode rpc --no-session`), the
 * protocol Pi actually speaks — see docs/rpc.md and docs/rpc-commands.md in
 * the installed `@earendil-works/pi-coding-agent` package. Pi does not speak
 * ACP; this file is the ONLY place in this package that knows Pi's wire
 * format. Everything above it (session.ts, translate.ts, index.ts) talks to
 * this client's JSON records and the `AnyRecord` events it emits — never to
 * a child process directly.
 *
 * Framing: strict JSONL. One JSON object per line on stdin/stdout, LF
 * terminated. We intentionally split on `\n` only (not a generic line
 * reader), matching the protocol doc's warning about Unicode line
 * separators being valid inside JSON strings.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";

export type AnyRecord = Record<string, unknown>;

export interface PiRpcClientOptions {
  /** Path to the Pi executable, or a name resolvable on PATH. */
  piBin: string;
  /** Extra args appended after the fixed `--mode rpc --no-session`. */
  extraArgs?: string[];
  /** Working directory for the spawned Pi process — one per ACP session. */
  cwd: string;
  /** Extra environment variables merged over the inherited environment. */
  env?: Record<string, string>;
}

interface PendingCommand {
  resolve: (record: AnyRecord) => void;
  reject: (error: Error) => void;
}

/**
 * One spawned `pi --mode rpc --no-session` process.
 *
 * Emits:
 *  - "event"  (record: AnyRecord)   — a session event (message_update, agent_settled, bash_execution_update, ...)
 *  - "response" (record: AnyRecord) — a response with no matching pending command (shouldn't normally happen)
 *  - "stderr" (chunk: string)       — raw stderr text, for diagnostics only; never parsed as protocol data
 *  - "exit"   ({ code, signal })    — the child process exited
 *  - "parse_error" ({ line, error })— a stdout line failed to parse as JSON
 */
export class PiRpcClient extends EventEmitter {
  private readonly child: ChildProcessWithoutNullStreams;
  private stdoutBuffer = "";
  private readonly pending = new Map<string, PendingCommand>();
  private nextId = 1;

  constructor(private readonly options: PiRpcClientOptions) {
    super();
    this.child = spawn(
      options.piBin,
      ["--mode", "rpc", "--no-session", ...(options.extraArgs ?? [])],
      {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onStdoutChunk(chunk));

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => this.emit("stderr", chunk));

    // CRITICAL: without this, a write to a stdin whose far end already
    // closed (e.g. the Pi process crashed or was killed) emits an 'error'
    // on the stream. Node throws an uncaught exception for a stream
    // 'error' with no listener, which would crash this ENTIRE adapter
    // process — taking down every other session it is currently serving,
    // not just the one whose child died. Reject any pending command instead.
    this.child.stdin.on("error", (error: Error) => {
      this.failAllPending(error);
    });

    this.child.on("exit", (code, signal) => {
      this.failAllPending(new Error(`Pi process exited (code=${code}, signal=${signal}) before responding`));
      this.emit("exit", { code, signal });
    });
    this.child.on("error", (error) => {
      this.failAllPending(error);
      this.emit("exit", { code: null, signal: null, error });
    });
  }

  /** Rejects every outstanding `send()` call. Used on stdin error / process exit. */
  private failAllPending(error: Error): void {
    for (const [id, waiter] of this.pending) {
      waiter.reject(error);
      this.pending.delete(id);
    }
  }

  private onStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex: number;
    while ((newlineIndex = this.stdoutBuffer.indexOf("\n")) !== -1) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length > 0) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    let record: AnyRecord;
    try {
      record = JSON.parse(line) as AnyRecord;
    } catch (error) {
      this.emit("parse_error", { line, error });
      return;
    }

    if (record["type"] === "response") {
      const id = record["id"];
      if (typeof id === "string") {
        const waiter = this.pending.get(id);
        if (waiter) {
          this.pending.delete(id);
          if (record["success"]) waiter.resolve(record);
          else waiter.reject(new Error(String(record["error"] ?? "Pi RPC command failed")));
          return;
        }
      }
      this.emit("response", record);
      return;
    }

    // Anything that isn't a "response" is a session event per docs/rpc.md:
    // message_update, agent_settled, bash_execution_update, queue events,
    // compaction events, retry events, etc. translate.ts interprets these.
    this.emit("event", record);
  }

  /**
   * Sends one command and resolves with its correlated response.
   *
   * `timeoutMs`, when given, rejects the returned promise if no matching
   * `response` record arrives in time — needed because not every Pi RPC
   * command is confirmed to be request/response (see `cancel()` in
   * session.ts, which cannot assume `abort` always gets a timely `response`
   * record and uses this to avoid hanging ACP's own cancellation contract).
   */
  send(command: AnyRecord & { type: string; id?: string }, timeoutMs?: number): Promise<AnyRecord> {
    if (this.child.exitCode !== null || this.child.signalCode !== null || !this.child.stdin.writable) {
      return Promise.reject(new Error("Pi process is not running; cannot send command"));
    }

    const id = command.id ?? `pi-${this.nextId++}`;
    const payload = { ...command, id };
    return new Promise<AnyRecord>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearPending = () => {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
      };
      this.pending.set(id, {
        resolve: (record) => {
          clearPending();
          resolve(record);
        },
        reject: (error) => {
          clearPending();
          reject(error);
        },
      });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          const waiter = this.pending.get(id);
          if (waiter) {
            this.pending.delete(id);
            waiter.reject(new Error(`Pi RPC command '${command.type}' timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
      }
      this.child.stdin.write(JSON.stringify(payload) + "\n", (err) => {
        if (err) {
          const waiter = this.pending.get(id);
          if (waiter) {
            if (timer) clearTimeout(timer);
            this.pending.delete(id);
            waiter.reject(err);
          }
        }
      });
    });
  }

  /**
   * Writes one raw record with no correlation id.
   *
   * `extension_ui_response` is the only such record: it answers a dialog by the
   * id pi chose, and pi explicitly does not reply to it with a `response`
   * (docs/rpc.md: "An `extension_ui_response` uses the ID supplied by its
   * `extension_ui_request`. It does not produce a normal command response.").
   * Failures go to stderr: a dialog that cannot be answered must not crash a
   * session that still has other work to report.
   */
  writeRaw(record: AnyRecord): void {
    if (!this.child.stdin.writable) {
      process.stderr.write(
        `[pi-rpc] dropped ${String(record["type"])} for a pi process that is no longer running\n`,
      );
      return;
    }
    this.child.stdin.write(`${JSON.stringify(record)}\n`, (error) => {
      if (error) process.stderr.write(`[pi-rpc] write failed: ${String(error)}\n`);
    });
  }

  /**
   * Resolves `true` when the child exits within `timeoutMs`, `false` otherwise.
   * Used by `PiSession.close()` to decide whether the shutdown needs a SIGKILL
   * escalation; stdin EOF only closes the write side (ADR 0003, M4).
   */
  waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.child.off("exit", onExit);
        resolve(false);
      }, timeoutMs);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.child.once("exit", onExit);
    });
  }

  /** Closes stdin to request an orderly shutdown; does not forcibly kill. */
  async requestShutdown(): Promise<void> {
    await new Promise<void>((resolve) => this.child.stdin.end(() => resolve()));
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.child.kill(signal);
  }
}
