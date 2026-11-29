/**
 * Plugin entry point: wires settings, the shared ACP connection and the sidebar
 * chat view together.
 *
 * Inline editor interaction is deliberately absent, not stubbed: DECISIONS.md
 * 2026-11-29 #6 scoped this milestone to the sidebar and deleted the command
 * that used to log "not implemented". See ADR 0001 for why the same connection
 * manager is the right thing for inline commands to reuse later.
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
    if (!config) {
      // No active agent is not "keep the old one": deleting the active agent or
      // clearing the selection must leave nothing running, or the plugin keeps
      // a connection whose config it no longer knows about.
      await this.connectionManager.disconnect();
      return;
    }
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
