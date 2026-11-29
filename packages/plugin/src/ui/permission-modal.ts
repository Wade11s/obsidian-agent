/**
 * The user's answer to one ACP `session/request_permission`.
 *
 * A modal rather than inline buttons: DECISIONS.md 2026-11-29 #4 chose it, on
 * the grounds that a permission decision is a stop-the-world act and the modal
 * cannot be scrolled away from while the agent is blocked on it. Dismissing the
 * modal answers `cancelled`, which the adapter turns into pi's
 * `extension_ui_response { cancelled: true }` — a denial, never a silent allow.
 */
import { App, Modal, Setting } from "obsidian";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";

export class PermissionModal extends Modal {
  private settled = false;

  constructor(
    app: App,
    private readonly request: acp.RequestPermissionRequest,
    private readonly resolve: (response: acp.RequestPermissionResponse) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(this.request.title);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsidian-agent-permission-modal");

    if (this.request.description) {
      contentEl.createEl("p", { text: this.request.description });
    }

    const subject = this.request.subject;
    if (subject && acp.RequestPermissionSubject.isToolCall(subject)) {
      const call = subject.toolCall;
      contentEl.createEl("p", {
        cls: "obsidian-agent-permission-subject",
        text: [call.title ?? call.name ?? "Tool call", call.status].filter(Boolean).join(" · "),
      });
      if (call.rawInput !== undefined && call.rawInput !== null) {
        contentEl.createEl("pre", {
          cls: "obsidian-agent-permission-input",
          text: previewInput(call.rawInput),
        });
      }
    } else if (subject && acp.RequestPermissionSubject.isCommand(subject)) {
      contentEl.createEl("pre", { cls: "obsidian-agent-permission-input", text: subject.command });
    }

    for (const option of this.request.options) {
      new Setting(contentEl).addButton((button) => {
        button.setButtonText(option.name);
        if (option.kind.startsWith("allow")) button.setCta();
        button.onClick(() => this.settle(option));
        return button;
      });
    }

    new Setting(contentEl).addButton((button) =>
      button.setButtonText("Cancel").onClick(() => this.settle(null)),
    );
  }

  private settle(option: acp.PermissionOption | null): void {
    if (this.settled) return;
    this.settled = true;
    this.resolve(
      option
        ? { outcome: { outcome: "selected", optionId: option.optionId } }
        : { outcome: { outcome: "cancelled" } },
    );
    this.close();
  }

  override onClose(): void {
    // Escape, the X, or a click outside the modal: no option was chosen.
    if (!this.settled) {
      this.settled = true;
      this.resolve({ outcome: { outcome: "cancelled" } });
    }
    this.contentEl.empty();
  }
}

/**
 * A short, plain-text preview of the tool arguments being approved.
 *
 * The full arguments can contain an entire file's contents; the modal shows
 * what identifies the action (the path, the command), not a diff — the chat
 * view already renders the diff once the change lands.
 */
function previewInput(rawInput: unknown): string {
  if (typeof rawInput !== "object" || rawInput === null) return String(rawInput);
  const input = rawInput as Record<string, unknown>;
  if (typeof input["command"] === "string") return input["command"];
  if (typeof input["path"] === "string") return input["path"];
  return JSON.stringify(rawInput, null, 2).slice(0, 600);
}
