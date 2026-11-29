/**
 * Settings tab: configure one or more ACP v2 agents (command, args, cwd,
 * env) and pick which one is active. Pi is seeded as a convenience default
 * pointing at the pi-adapter package, but any ACP v2-speaking command can
 * be added here — see ADR 0001.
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
