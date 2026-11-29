/**
 * Owns the single ACP connection to the active agent, shared by the chat
 * view and inline commands so they operate on the same session instead of
 * each spawning their own agent process. Call `connect()` once (from
 * `main.ts`'s `onload`) and `disconnect()` on unload; views only need
 * `ensureSession`, `prompt`, `cancel`, `onUpdate`.
 */
import type * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { AgentProcessConfig } from "@obsidian-agent/shared";
import { connectToAgent, type AcpConnectionHandle, type AgentUpdateEvent, type AgentUpdateListener } from "./client.js";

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
  private sessionId: string | null = null;
  private readonly listeners = new Set<AgentUpdateListener>();

  /** True while a connection to an agent process is live. */
  get isConnected(): boolean {
    return this.handle !== null;
  }

  onUpdate(listener: AgentUpdateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private broadcast(event: AgentUpdateEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async connect(config: AgentProcessConfig, vaultPath: string): Promise<void> {
    // C2 (ADR 0002): comparing only `id` meant editing the active agent's
    // command/args/env/cwd in Settings and saving had NO effect — the old
    // child process kept running with its original configuration, silently,
    // with no error shown to the user. Compare the whole config instead so
    // any field change forces a reconnect.
    if (this.handle && this.config && configsEqual(this.config, config)) return;
    if (this.handle) await this.disconnect();

    this.config = config;
    this.handle = await connectToAgent({
      config,
      vaultPath,
      onUpdate: (event) => this.broadcast(event),
      onExit: () => {
        this.handle = null;
        this.sessionId = null;
      },
    });
  }

  async disconnect(): Promise<void> {
    if (this.handle) await this.handle.close();
    this.handle = null;
    this.config = null;
    this.sessionId = null;
  }

  /** Returns the existing session id, or creates one rooted at `cwd`. */
  async ensureSession(cwd: string): Promise<string> {
    if (!this.handle) throw new Error("No agent connected. Configure one in Settings.");
    if (this.sessionId) return this.sessionId;
    const response = await this.handle.newSession(cwd);
    this.sessionId = response.sessionId;
    return response.sessionId;
  }

  async prompt(sessionId: string, blocks: acp.ContentBlock[]): Promise<acp.PromptResponse> {
    if (!this.handle) throw new Error("No agent connected.");
    return this.handle.prompt(sessionId, blocks);
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.handle) return;
    await this.handle.cancel(sessionId);
  }
}
