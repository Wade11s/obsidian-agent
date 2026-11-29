/**
 * Owns the single ACP connection to the active agent, shared by the chat view
 * and (future) inline commands so they operate on the same session instead of
 * each spawning their own agent process. Call `connect()` once (from
 * `main.ts`'s `onload` and again on settings changes) and `disconnect()` on
 * unload; views only need `ensureSession`, `prompt`, `cancel`, `onUpdate`.
 *
 * The ordering rule this class exists to get right: a spawned agent process
 * that has already been replaced must never change anything here. Settings
 * calls `connect()` on every keystroke, so connects overlap; each one takes an
 * attempt number, and every callback (handle install, exit, session creation)
 * checks that its attempt is still current before touching state. Without that
 * token a superseded process's `exit` landed after its replacement connected and
 * cleared the live handle — see `.agents/skills/verify-connection-lifecycle`.
 */
import type * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { AgentProcessConfig } from "@obsidian-agent/shared";
import {
  connectToAgent,
  type AcpConnectionHandle,
  type AgentUpdateEvent,
  type AgentUpdateListener,
  type PermissionRequestHandler,
} from "./client.js";

/**
 * True when two agent configs would spawn an identical process. Compares
 * every field `connectToAgent()` actually passes to `spawn()` — `command`,
 * `args` (order-sensitive, matching real argv semantics), `cwd`, and `env`
 * — so a reconnect happens whenever any of them changes, not just `id`.
 */
function configsEqual(a: AgentProcessConfig, b: AgentProcessConfig): boolean {
  if (a.id !== b.id) return false;
  if (a.command !== b.command) return false;
  if (a.cwd !== b.cwd) return false;
  if (a.args.length !== b.args.length || a.args.some((v, i) => v !== b.args[i])) return false;
  const aEnv = a.env ?? {};
  const bEnv = b.env ?? {};
  const aKeys = Object.keys(aEnv);
  const bKeys = Object.keys(bEnv);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => aEnv[key] === bEnv[key]);
}

export class AgentConnectionManager {
  private handle: AcpConnectionHandle | null = null;
  private config: AgentProcessConfig | null = null;
  /** Vault path the live connection was spawned for; part of the identity. */
  private vaultPath: string | null = null;
  private sessionId: string | null = null;
  /** In-flight `session/new`, so two prompt submissions cannot create two sessions. */
  private sessionPromise: Promise<string> | null = null;
  private readonly listeners = new Set<AgentUpdateListener>();
  private permissionHandler: PermissionRequestHandler | null = null;
  /**
   * Incremented by every `connect()` that will spawn and by every
   * `disconnect()`. A callback that captured an older number is stale and must
   * not touch state.
   */
  private attempt = 0;

  /** True while a connection to an agent process is live. */
  get isConnected(): boolean {
    return this.handle !== null;
  }

  onUpdate(listener: AgentUpdateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Registers the UI that answers `session/request_permission`.
   *
   * Like `onUpdate`, this is view wiring, not connection lifecycle: the
   * formal lifecycle check does not exercise it. With no handler registered the
   * client fails closed (answers `cancelled`), which is what a permission
   * request arriving while no chat view is open does.
   */
  onPermissionRequest(handler: PermissionRequestHandler): () => void {
    this.permissionHandler = handler;
    return () => {
      if (this.permissionHandler === handler) this.permissionHandler = null;
    };
  }

  private broadcast(event: AgentUpdateEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async connect(config: AgentProcessConfig, vaultPath: string): Promise<void> {
    // C2 (ADR 0002): comparing only `id` meant editing the active agent's
    // command/args/env/cwd in Settings and saving had NO effect. Compare the
    // whole config (and the vault path it falls back to for cwd) instead.
    if (
      this.handle &&
      this.config &&
      this.vaultPath === vaultPath &&
      configsEqual(this.config, config)
    ) {
      return;
    }

    const attempt = ++this.attempt;
    await this.teardownHandle();

    const handle = await connectToAgent({
      config,
      vaultPath,
      onUpdate: (event) => {
        // Updates from a process that has already been replaced are not this
        // manager's business any more.
        if (attempt !== this.attempt) return;
        this.broadcast(event);
      },
      onPermissionRequest: (request) => {
        const handler = this.permissionHandler;
        if (!handler) return Promise.resolve({ outcome: { outcome: "cancelled" } });
        return handler(request);
      },
      onExit: () => {
        // The whole reason this class has an attempt counter: `exit` arrives
        // on the event loop, long after a reconnect may have replaced this
        // process. A stale exit must not clear a live connection.
        if (attempt !== this.attempt) return;
        this.clearLiveState();
      },
    });

    if (attempt !== this.attempt) {
      // A newer connect() (or disconnect()) started while this handshake ran.
      // This process is nobody's now; kill it instead of leaking it.
      await handle.close();
      return;
    }

    this.handle = handle;
    this.config = config;
    this.vaultPath = vaultPath;
    this.sessionId = null;
    this.sessionPromise = null;
  }

  async disconnect(): Promise<void> {
    // The attempt bump makes every callback from the process being closed
    // stale; `teardownHandle` clears the visible state before it awaits the
    // close, so `isConnected` is false as soon as disconnect() is called while
    // the process is still shutting down.
    this.attempt += 1;
    await this.teardownHandle();
  }

  private clearLiveState(): void {
    this.handle = null;
    this.config = null;
    this.vaultPath = null;
    this.sessionId = null;
    this.sessionPromise = null;
  }

  private async teardownHandle(): Promise<void> {
    const handle = this.handle;
    this.clearLiveState();
    if (handle) await handle.close();
  }

  /** Returns the existing session id, or creates one rooted at `cwd`. */
  async ensureSession(cwd: string): Promise<string> {
    const handle = this.handle;
    if (!handle) throw new Error("No agent connected. Configure one in Settings.");
    if (this.sessionId) return this.sessionId;

    if (!this.sessionPromise) {
      const attempt = this.attempt;
      this.sessionPromise = handle
        .newSession(cwd)
        .then((response) => {
          // A session created by a process that has since been replaced must
          // never be handed out for the live one.
          if (attempt !== this.attempt || this.handle !== handle) {
            throw new Error("The agent reconnected while the session was being created.");
          }
          this.sessionId = response.sessionId;
          return response.sessionId;
        })
        .finally(() => {
          this.sessionPromise = null;
        });
    }
    return this.sessionPromise;
  }

  async prompt(sessionId: string, blocks: acp.ContentBlock[]): Promise<acp.PromptResponse> {
    if (!this.handle) throw new Error("No agent connected. Configure one in Settings.");
    return this.handle.prompt(sessionId, blocks);
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.handle) return;
    await this.handle.cancel(sessionId);
  }
}
