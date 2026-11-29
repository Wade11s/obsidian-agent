/**
 * Plugin entry point: wires settings, the shared ACP connection, the
 * sidebar chat view, and (stubbed) inline commands together. See ADR 0001
 * for the overall architecture and its open follow-ups.
 */
import { Plugin, type WorkspaceLeaf } from "obsidian";
import { defaultSettings, type AgentPluginSettings, type AgentProcessConfig } from "@obsidian-agent/shared";
import { AgentConnectionManager } from "./acp/connection-manager.js";
import { AgentSettingsTab } from "./settings-tab.js";
import { AgentChatView, CHAT_VIEW_TYPE } from "./ui/chat-view.js";

export default class ObsidianAgentPlugin extends Plugin {
  settings: AgentPluginSettings = defaultSettings();
  readonly connectionManager = new AgentConnectionManager();

  override async onload(): Promise<void> {
    await this.loadSettings();

    this.registerView(CHAT_VIEW_TYPE, (leaf: WorkspaceLeaf) => new AgentChatView(leaf, this.connectionManager));

    this.addRibbonIcon("bot", "Open agent chat", () => this.activateChatView());

    this.addCommand({
      id: "open-agent-chat",
      name: "Open agent chat",
      callback: () => this.activateChatView(),
    });

    // TODO: inline editor command(s) — see ADR 0001 open follow-ups. The
    // sidebar chat view proves the ACP send/receive loop first; inline
    // interaction reuses the same AgentConnectionManager once that is
    // settled, rather than opening a second connection.
    this.addCommand({
      id: "agent-inline-placeholder",
      name: "Agent: inline interaction (not yet implemented)",
      callback: () => {
        console.warn("[obsidian-agent] Inline interaction is not implemented yet.");
      },
    });

    this.addSettingTab(new AgentSettingsTab(this.app, this));

    await this.connectActiveAgent();
  }

  override async onunload(): Promise<void> {
    await this.connectionManager.disconnect();
  }

  private async connectActiveAgent(): Promise<void> {
    const config = this.settings.agents.find(
      (agent: AgentProcessConfig) => agent.id === this.settings.activeAgentId,
    );
    if (!config) return;
    const vaultPath = (this.app.vault.adapter as { basePath?: string }).basePath ?? "";
    try {
      await this.connectionManager.connect(config, vaultPath);
    } catch (error) {
      console.error("[obsidian-agent] Failed to connect to agent:", error);
    }
  }

  private async activateChatView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(CHAT_VIEW_TYPE)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (!rightLeaf) return;
      leaf = rightLeaf;
      await leaf.setViewState({ type: CHAT_VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as AgentPluginSettings | null;
    this.settings = { ...defaultSettings(), ...loaded };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    // Re-connect if the active agent changed underneath an existing view.
    await this.connectActiveAgent();
  }
}
