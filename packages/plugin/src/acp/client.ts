/**
 * ACP v2 Client wrapper used by the plugin. This is the ONLY file in the
 * plugin that talks ACP wire-protocol method names directly — everything
 * else (chat-view.ts, inline.ts, main.ts) goes through the typed methods
 * below, so swapping or upgrading the SDK touches only this file.
 *
 * Agent-agnostic by design: this class knows nothing about Pi. It spawns
 * whatever command `AgentProcessConfig` names and speaks ACP v2 to it over
 * stdio. The Pi-specific translation lives entirely in `packages/pi-adapter`,
 * which is itself just one such spawnable command.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { AgentProcessConfig } from "@obsidian-agent/shared";

export interface AgentUpdateEvent {
  sessionId: string;
  update: acp.SessionUpdate;
}

export type AgentUpdateListener = (event: AgentUpdateEvent) => void;

/**
 * Permission-request handler. Returning a `RequestPermissionOutcome` lets
 * the UI layer (a modal, today unimplemented — see ui/permission-modal.ts
 * TODO) decide how the user answers. The default in `connectToAgent()`
 * rejects everything so an unwired UI fails closed, not open.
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

/**
 * Spawns one ACP v2 agent process and returns a connected handle.
 *
 * TODO: `ctx.params` / `ctx.agent` client-handler-context field names below
 * are inferred by symmetry with the agent-side context shape documented in
 * the SDK's `bindings.d.ts` (`ClientHandlerContext.agent: ClientContext`,
 * `ClientRequestContext<Params>` carrying `params`) — not yet exercised
 * against a live connection. Re-check on first real run against a spawned
 * agent.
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
    // TODO: route to a plugin-level log/notice surface instead of console.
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
    // Fail closed: no UI wired yet means no permission is granted.
    return { outcome: { outcome: "cancelled" } } as acp.RequestPermissionResponse;
  });

  // Child's stdout is OUR readable, child's stdin is OUR writable.
  const stream = acp.ndJsonStream(
    nodeWritableToWeb(child.stdin),
    nodeReadableToWeb(child.stdout),
  );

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

  const sessions = new Map<string, true>();

  return {
    connection,
    child,
    async newSession(cwd: string) {
      const response = await connection.agent.request(acp.methods.agent.session.new, {
        cwd,
      });
      sessions.set(response.sessionId, true);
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
      // response to this call. See pi-adapter/src/index.ts for the
      // matching `onNotification` side.
      await connection.agent.notify(acp.methods.agent.session.cancel, { sessionId });
    },
    async close() {
      connection.close();
      child.kill();
    },
  };
}

// --- Node <-> Web stream adapters -----------------------------------------
// Obsidian's desktop runtime is Node-capable Electron, but the ACP SDK's
// `ndJsonStream` wants WHATWG Web Streams. Node 18+ exposes
// `Writable.toWeb`/`Readable.toWeb` for this; kept as local wrappers so the
// rest of this file reads in terms of "the agent's stdio", not Node stream
// plumbing.
import { Readable, Writable } from "node:stream";

function nodeWritableToWeb(writable: NodeJS.WritableStream): WritableStream<Uint8Array> {
  return Writable.toWeb(writable as import("node:stream").Writable) as WritableStream<Uint8Array>;
}

function nodeReadableToWeb(readable: NodeJS.ReadableStream): ReadableStream<Uint8Array> {
  return Readable.toWeb(readable as import("node:stream").Readable) as ReadableStream<Uint8Array>;
}
