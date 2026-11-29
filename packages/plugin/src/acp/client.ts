/**
 * ACP v2 Client wrapper used by the plugin. This is the ONLY file in the
 * plugin that talks ACP wire-protocol method names directly — everything
 * else (chat-view.ts, main.ts) goes through the typed methods below, so
 * swapping or upgrading the SDK touches only this file.
 *
 * Agent-agnostic by design: this class knows nothing about Pi. It spawns
 * whatever command `AgentProcessConfig` names and speaks ACP v2 to it over
 * stdio. The Pi-specific translation lives entirely in `packages/pi-adapter`,
 * which is itself just one such spawnable command.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { AgentProcessConfig } from "@obsidian-agent/shared";

export interface AgentUpdateEvent {
  sessionId: string;
  update: acp.SessionUpdate;
}

export type AgentUpdateListener = (event: AgentUpdateEvent) => void;

/**
 * Permission-request handler. Returning a `RequestPermissionResponse` lets the
 * UI layer (the modal in ui/permission-modal.ts) decide how the user answers.
 * With no handler registered this file answers `cancelled`: an unwired UI must
 * fail closed.
 */
export type PermissionRequestHandler = (
  request: acp.RequestPermissionRequest,
) => Promise<acp.RequestPermissionResponse>;

export interface AcpConnectionHandle {
  readonly connection: acp.ClientConnection;
  readonly child: ChildProcessWithoutNullStreams;
  newSession(cwd: string): Promise<acp.NewSessionResponse>;
  prompt(sessionId: string, blocks: acp.ContentBlock[]): Promise<acp.PromptResponse>;
  cancel(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

export interface ConnectOptions {
  config: AgentProcessConfig;
  vaultPath: string;
  onUpdate: AgentUpdateListener;
  onPermissionRequest?: PermissionRequestHandler;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

/** How long one `session/close` may take before the plugin stops waiting for it. */
const CLOSE_SESSION_TIMEOUT_MS = 5_000;
/** How long the agent process may live after its sessions are closed. */
const ADAPTER_EXIT_TIMEOUT_MS = 3_000;

/**
 * Spawns one ACP v2 agent process and returns a connected handle.
 *
 * The context field names used here (`ctx.params`, `ctx.agent`) are the
 * shape the SDK declares: `ClientHandlerContext` is
 * `{ method, params, signal, agent: ClientContext }` (bindings.d.ts lines
 * 638-657), exercised by the conformance run's real ACP client.
 */
export async function connectToAgent(options: ConnectOptions): Promise<AcpConnectionHandle> {
  const { config, vaultPath, onUpdate, onPermissionRequest, onExit } = options;

  const child = spawn(config.command, config.args, {
    cwd: config.cwd ?? vaultPath,
    env: { ...process.env, ...config.env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    // Obsidian routes console output to the developer console; a plugin-level
    // log surface is not part of the MVP.
    console.warn(`[obsidian-agent:${config.id}] ${chunk}`);
  });

  child.on("exit", (code, signal) => onExit?.(code, signal));

  const clientApp = acp.client({});

  clientApp.onNotification(acp.methods.client.session.update, async (ctx) => {
    const params = ctx.params as { sessionId: string; update: acp.SessionUpdate };
    onUpdate({ sessionId: params.sessionId, update: params.update });
  });

  clientApp.onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
    const params = ctx.params as acp.RequestPermissionRequest;
    if (onPermissionRequest) return onPermissionRequest(params);
    // Fail closed: no UI wired means no permission is granted.
    return { outcome: { outcome: "cancelled" } } satisfies acp.RequestPermissionResponse;
  });

  // Child's stdout is OUR readable, child's stdin is OUR writable.
  const stream = acp.ndJsonStream(nodeWritableToWeb(child.stdin), nodeReadableToWeb(child.stdout));

  const connection = clientApp.connect(stream);
  // ACP v2's Client does NOT send `initialize` automatically — it must be
  // sent explicitly, and `connection.initialized` only resolves once that
  // request gets a successful response. (Confirmed against the SDK's
  // bindings.d.ts: `initialize` is dispatched through the same
  // `AgentRequestHandlersByMethod` as every other agent request; nothing
  // in `ClientApp.connect(...)` sends it for the caller.)
  await connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "obsidian-agent", version: "0.0.1" },
  });
  await connection.initialized;

  const sessions = new Set<string>();

  return {
    connection,
    child,
    async newSession(cwd: string) {
      const response = await connection.agent.request(acp.methods.agent.session.new, { cwd });
      sessions.add(response.sessionId);
      return response;
    },
    async prompt(sessionId: string, blocks: acp.ContentBlock[]) {
      return connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: blocks,
      });
    },
    async cancel(sessionId: string) {
      // `session/cancel` is a notification (fire-and-forget): the agent
      // reports the actual stop via a later `session/update`, not a
      // response to this call.
      await connection.agent.notify(acp.methods.agent.session.cancel, { sessionId });
    },
    async close() {
      // Closing the ACP session is what lets the agent stop its own child
      // process. Killing the agent first would orphan that child: the agent
      // never sees its sessions end.
      await Promise.all(
        [...sessions].map(async (sessionId) => {
          try {
            await withTimeout(
              connection.agent.request(acp.methods.agent.session.close, { sessionId }),
              CLOSE_SESSION_TIMEOUT_MS,
            );
          } catch (error) {
            console.warn(`[obsidian-agent:${config.id}] session/close failed for ${sessionId}:`, error);
          }
        }),
      );
      sessions.clear();

      connection.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        const exited = await waitForExit(child, ADAPTER_EXIT_TIMEOUT_MS);
        // The agent is supposed to stop its pi children itself; if it is not
        // exiting, at least do not leave it running.
        if (!exited) child.kill("SIGKILL");
      }
    },
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

// --- Node <-> Web stream adapters -----------------------------------------
// Obsidian's desktop runtime is Node-capable Electron, but the ACP SDK's
// `ndJsonStream` wants WHATWG Web Streams. Node 18+ exposes
// `Writable.toWeb`/`Readable.toWeb` for this; kept as local wrappers so the
// rest of this file reads in terms of "the agent's stdio", not Node stream
// plumbing.
function nodeWritableToWeb(writable: NodeJS.WritableStream): WritableStream<Uint8Array> {
  return Writable.toWeb(writable as Writable) as WritableStream<Uint8Array>;
}

function nodeReadableToWeb(readable: NodeJS.ReadableStream): ReadableStream<Uint8Array> {
  return Readable.toWeb(readable as Readable) as ReadableStream<Uint8Array>;
}
