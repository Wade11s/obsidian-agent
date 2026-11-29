/**
 * Spawn-boundary seam for the connection-lifecycle verification.
 *
 * `connection-manager.ts` never spawns anything itself: it hands an
 * `AgentProcessConfig` to `connectToAgent()` (packages/plugin/src/acp/client.ts)
 * and installs whatever handle that promise resolves with. This file stands in
 * for that ONE collaborator (`./client.js`) so the verifier can choose,
 * deterministically, WHEN each spawned child's `exit` callback fires and WHEN
 * its ACP handshake finishes. Those two timings are the whole subject of the
 * check — in the real plugin they are racy (see `spawn()`/`child.on("exit")`/
 * `await connection.initialized` in client.ts).
 *
 * Deliberately NOT modelled here: anything belonging to the module under test.
 * `verify.mjs` copies `packages/plugin/src/acp/connection-manager.ts` verbatim
 * next to this file, so the lifecycle logic being checked is the real source,
 * not a hand-written model of it. Nothing in this file inspects or asserts on
 * the manager's internals; it only records what the manager asked for.
 *
 * Faithfulness notes (each mirrors a line of the real client.ts):
 * - `connectToAgent()` spawns the child immediately but resolves later, after
 *   the ACP `initialize` round-trip. Until `installSpawn(child)` is called, the
 *   spawn is "parked" — the same window in which the real handshake runs.
 * - `handle.close()` (real: `connection.close(); child.kill()`) marks the child
 *   closed. It does NOT fire `exit`, because in the real client the `exit`
 *   event arrives later, on the event loop, after `close()` has returned.
 * - A child that exits before its handshake completes can never resolve its
 *   `connectToAgent()` promise (real: the `initialize` request would never get
 *   a response), so this seam rejects that promise instead.
 */
import type { AgentProcessConfig } from "@obsidian-agent/shared";

export interface AgentUpdateEvent {
  sessionId: string;
  update: unknown;
}

export type AgentUpdateListener = (event: AgentUpdateEvent) => void;

/**
 * Structural stand-in for client.ts's `PermissionRequestHandler`.
 *
 * Mirrored so the real connection-manager.ts compiles against this seam, but
 * deliberately inert: the lifecycle property is about which process the manager
 * owns, and a permission question never spawns, keeps, or replaces one. The
 * verifier's schedule alphabet therefore does not include it (see the skill's
 * covered-surface list).
 */
export type PermissionRequestHandler = (request: unknown) => Promise<unknown>;

/** Structural stand-in for the handles `client.ts` returns. */
export interface AcpConnectionHandle {
  newSession(cwd: string): Promise<{ sessionId: string }>;
  prompt(sessionId: string, blocks: unknown[]): Promise<{ messageId: string }>;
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

/** One spawned agent process, as seen from the seam. */
export interface SpawnedChild {
  readonly index: number;
  readonly config: AgentProcessConfig;
  /** The vault path passed to `connectToAgent` (real: cwd fallback when config.cwd is unset). */
  readonly vaultPath: string;
  /** `connectToAgent()` has resolved: the handle is (about to be) installed. */
  installed: boolean;
  /** The manager called `handle.close()` (real: the child was killed). */
  closed: boolean;
  /** The child's `exit` event has fired (its kill has landed / it crashed). */
  exitFired: boolean;
  /** Sessions created through this child's handle. */
  readonly sessions: string[];
  /** Prompts forwarded to this child's handle, with the session they used. */
  readonly prompts: { sessionId: string; text: string }[];
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export const children: SpawnedChild[] = [];
const parkedInstalls = new Map<number, () => void>();

/** True while a connect() is waiting for its child's handshake to complete. */
export function isParked(index: number): boolean {
  return parkedInstalls.has(index);
}

export function connectToAgent(options: ConnectOptions): Promise<AcpConnectionHandle> {
  const index = children.length;
  const child: SpawnedChild = {
    index,
    config: options.config,
    vaultPath: options.vaultPath,
    installed: false,
    closed: false,
    exitFired: false,
    sessions: [],
    prompts: [],
    onExit: options.onExit,
  };
  children.push(child);

  return new Promise<AcpConnectionHandle>((resolve, reject) => {
    parkedInstalls.set(index, () => {
      parkedInstalls.delete(index);
      child.installed = true;
      resolve(makeHandle(child));
    });
    // The rejection path is wired by exitChild() below.
    rejections.set(index, () => {
      parkedInstalls.delete(index);
      reject(new Error(`agent process for "${child.config.command}" exited before its handshake completed`));
    });
  });
}

const rejections = new Map<number, () => void>();

function makeHandle(child: SpawnedChild): AcpConnectionHandle {
  const index = child.index;
  return {
    async newSession() {
      const sessionId = `session-${index}-${child.sessions.length + 1}`;
      child.sessions.push(sessionId);
      return { sessionId };
    },
    async prompt(sessionId, blocks) {
      child.prompts.push({ sessionId, text: JSON.stringify(blocks) });
      return { messageId: `message-${index}-${child.prompts.length}` };
    },
    async cancel() {},
    async close() {
      child.closed = true;
    },
  };
}

/** Completes the handshake of a parked child. Returns false if it was not parked. */
export function installSpawn(index: number): boolean {
  const install = parkedInstalls.get(index);
  if (!install) return false;
  install();
  return true;
}

/**
 * Fires the `exit` callback the manager installed for this child — the one
 * event the check is about. Returns false if the child does not exist or has
 * already exited.
 */
export function exitChild(index: number): boolean {
  const child = children[index];
  if (!child || child.exitFired) return false;
  child.exitFired = true;
  const reject = rejections.get(index);
  if (reject && !child.installed) {
    reject();
  } else {
    child.onExit?.(null, "SIGTERM");
  }
  return true;
}

/** Fresh seam state for one replay of a schedule. */
export function resetSeam(): void {
  children.length = 0;
  parkedInstalls.clear();
  rejections.clear();
}
