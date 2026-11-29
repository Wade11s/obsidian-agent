/**
 * Shared types between the Obsidian plugin and any ACP v2 agent adapter
 * (e.g. the Pi adapter). Keeping these in one package stops the two
 * processes from drifting apart on the JSON shapes they agree on outside
 * the ACP wire protocol itself (which already has its own schema).
 */

/** How the plugin spawns one ACP v2 agent as a child process over stdio. */
export interface AgentProcessConfig {
  /** Stable id used in settings and session persistence. Not sent over ACP. */
  id: string;
  /** Display name shown in the UI. */
  name: string;
  /** Executable to spawn (absolute path, or resolvable on PATH). */
  command: string;
  /** Arguments passed to the executable. */
  args: string[];
  /** Working directory for the spawned process. Defaults to the vault root. */
  cwd?: string;
  /** Extra environment variables merged over the inherited environment. */
  env?: Record<string, string>;
}

/** Persisted plugin settings. */
export interface AgentPluginSettings {
  agents: AgentProcessConfig[];
  activeAgentId: string | null;
}

export const DEFAULT_PI_AGENT_ID = "pi";

export function defaultSettings(): AgentPluginSettings {
  return {
    agents: [],
    activeAgentId: null,
  };
}
