/**
 * Settings tab: configure one or more ACP v2 agents (name, command, args) and
 * pick which one is active. Nothing is seeded: the user adds an agent and
 * points its command at an adapter (README "Using it"). `cwd` and `env` exist in
 * the shared config type but are not exposed here — DECISIONS.md 2026-11-29 #10
 * kept this milestone's settings surface to the fields the slice needs.
 *
 * Any ACP v2-speaking command can go here, not just the Pi adapter (ADR 0001).
 */
import { App, PluginSettingTab, Setting } from "obsidian";
import type { AgentProcessConfig } from "@obsidian-agent/shared";
import type ObsidianAgentPlugin from "./main.js";

export class AgentSettingsTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: ObsidianAgentPlugin) {
    super(app, plugin);
  }

  override display(): void {
    this.render();
  }

  render(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Obsidian Agent" });
    containerEl.createEl("p", {
      text:
        "Configure ACP v2 (Agent Client Protocol, Preview) agents to drive from this vault. " +
        "Each agent is spawned as a local subprocess over stdio.",
    });

    new Setting(containerEl)
      .setName("Active agent")
      .setDesc("Which configured agent the chat panel and inline commands use.")
      .addDropdown((dropdown) => {
        for (const agent of this.plugin.settings.agents) {
          dropdown.addOption(agent.id, agent.name);
        }
        dropdown.setValue(this.plugin.settings.activeAgentId ?? "");
        dropdown.onChange(async (value) => {
          this.plugin.settings.activeAgentId = value || null;
          await this.plugin.saveSettings();
        });
      });

    containerEl.createEl("h3", { text: "Agents" });
    if (this.plugin.settings.agents.length === 0) {
      containerEl.createEl("p", {
        text: "No agent configured. Add one below: set the command to run an ACP v2 agent (for Pi, see the README's install steps).",
      });
    }

    for (const agent of this.plugin.settings.agents) {
      this.renderAgentRow(containerEl, agent);
    }

    new Setting(containerEl).addButton((button) =>
      button
        .setButtonText("Add agent")
        .setCta()
        .onClick(async () => {
          this.plugin.settings.agents.push({
            id: crypto.randomUUID(),
            name: "New agent",
            command: "",
            args: [],
          });
          await this.plugin.saveSettings();
          this.render();
        }),
    );
  }

  private renderAgentRow(containerEl: HTMLElement, agent: AgentProcessConfig): void {
    const section = containerEl.createDiv({ cls: "obsidian-agent-settings-row" });

    new Setting(section)
      .setName(agent.name || "(unnamed agent)")
      .addText((text) =>
        text
          .setPlaceholder("Display name")
          .setValue(agent.name)
          .onChange(async (value) => {
            agent.name = value;
            await this.plugin.saveSettings();
          }),
      )
      .addText((text) =>
        text
          .setPlaceholder("Command (e.g. /path/to/obsidian-agent-pi-adapter)")
          .setValue(agent.command)
          .onChange(async (value) => {
            agent.command = value;
            await this.plugin.saveSettings();
          }),
      )
      .addText((text) =>
        text
          .setPlaceholder("Args, space-separated")
          .setValue(agent.args.join(" "))
          .onChange(async (value) => {
            agent.args = value.split(/\s+/).filter(Boolean);
            await this.plugin.saveSettings();
          }),
      )
      .addButton((button) =>
        button
          .setIcon("trash")
          .setTooltip("Remove")
          .onClick(async () => {
            this.plugin.settings.agents = this.plugin.settings.agents.filter(
              (a: AgentProcessConfig) => a.id !== agent.id,
            );
            if (this.plugin.settings.activeAgentId === agent.id) {
              this.plugin.settings.activeAgentId = null;
            }
            await this.plugin.saveSettings();
            this.render();
          }),
      );
  }
}
