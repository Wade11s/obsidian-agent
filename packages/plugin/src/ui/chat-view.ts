/**
 * Sidebar chat panel for one ACP v2 session.
 *
 * Renders exactly what the MVP slice produces: the user's prompt, streamed agent
 * text, one card per tool call with its status, and — when the agent reports
 * one — the file diff. Permission requests open `PermissionModal` and block the
 * tool call until answered; the agent's own state decides when Stop is live.
 *
 * Rendering depth is a recorded decision (DECISIONS.md 2026-11-29 #5): diffs
 * only. Bash output, plans, and terminal rendering are not stubbed here — they
 * are absent, and this comment is the only place that says so.
 */
import { ItemView, type WorkspaceLeaf } from "obsidian";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { AgentConnectionManager } from "../acp/connection-manager.js";
import { PermissionModal } from "./permission-modal.js";

export const CHAT_VIEW_TYPE = "obsidian-agent-chat-view";

interface RenderedMessage {
  role: "user" | "agent";
  messageId: string;
  text: string;
}

interface ToolCard {
  el: HTMLElement;
  titleEl: HTMLElement;
  statusEl: HTMLElement;
  contentEl: HTMLElement;
}

const STATUS_LABEL: Record<string, string> = {
  pending: "waiting",
  in_progress: "running",
  completed: "done",
  failed: "failed",
  cancelled: "denied",
};

export class AgentChatView extends ItemView {
  private sessionId: string | null = null;
  private readonly messages: RenderedMessage[] = [];
  private readonly toolCards = new Map<string, ToolCard>();
  private messagesEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private statusEl!: HTMLElement;
  private stopButton!: HTMLButtonElement;
  private disposers: Array<() => void> = [];

  constructor(
    leaf: WorkspaceLeaf,
    private readonly manager: AgentConnectionManager,
  ) {
    super(leaf);
  }

  override getViewType(): string {
    return CHAT_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "Agent chat";
  }

  override getIcon(): string {
    return "bot";
  }

  override async onOpen(): Promise<void> {
    const container = this.contentEl;
    container.empty();
    container.addClass("obsidian-agent-chat-view");

    this.statusEl = container.createDiv({ cls: "obsidian-agent-chat-status", text: "Not connected" });
    this.messagesEl = container.createDiv({ cls: "obsidian-agent-chat-messages" });

    const inputRow = container.createDiv({ cls: "obsidian-agent-chat-input-row" });
    this.inputEl = inputRow.createEl("textarea", {
      cls: "obsidian-agent-chat-input",
      attr: { placeholder: "Ask the agent…" },
    });
    this.inputEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void this.handleSubmit();
      }
    });

    const sendButton = inputRow.createEl("button", { text: "Send", cls: "obsidian-agent-chat-send" });
    sendButton.addEventListener("click", () => void this.handleSubmit());

    this.stopButton = inputRow.createEl("button", { text: "Stop", cls: "obsidian-agent-chat-stop" });
    this.stopButton.style.display = "none";
    this.stopButton.addEventListener("click", () => void this.handleStop());

    this.disposers.push(this.manager.onUpdate((event) => this.handleUpdate(event)));
    this.disposers.push(
      this.manager.onPermissionRequest(
        (request) =>
          new Promise<acp.RequestPermissionResponse>((resolve) => {
            new PermissionModal(this.app, request, resolve).open();
          }),
      ),
    );

    await this.refreshSession();
  }

  override async onClose(): Promise<void> {
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
    // The connection is owned by AgentConnectionManager, shared by views; this
    // view only unregisters its listeners and permission prompt.
  }

  /**
   * Re-reads the session from the manager.
   *
   * A settings edit reconnects the agent, which discards every session it had.
   * The view's cached id would then address a session the live agent has never
   * heard of, so the id is refreshed before every prompt and a reconnect is
   * announced in the transcript instead of failing silently.
   */
  private async refreshSession(): Promise<boolean> {
    if (!this.manager.isConnected) {
      this.statusEl.setText("No agent connected. Configure one in Settings.");
      return false;
    }
    const vaultPath = (this.app.vault.adapter as { basePath?: string }).basePath ?? "";
    try {
      const previous = this.sessionId;
      const sessionId = await this.manager.ensureSession(vaultPath);
      if (previous && previous !== sessionId) {
        this.appendMessage({
          role: "agent",
          messageId: crypto.randomUUID(),
          text: "The agent reconnected; this is a new session.",
        });
      }
      this.sessionId = sessionId;
      this.statusEl.setText("Idle");
      return true;
    } catch (error) {
      this.statusEl.setText(`Connection failed: ${String(error)}`);
      return false;
    }
  }

  private async handleSubmit(): Promise<void> {
    const text = this.inputEl.value.trim();
    if (!text) return;
    if (!(await this.refreshSession()) || !this.sessionId) return;
    this.inputEl.value = "";

    this.appendMessage({ role: "user", messageId: crypto.randomUUID(), text });

    const blocks: acp.ContentBlock[] = [{ type: "text", text }];
    try {
      // Resolves when the agent has inserted the message; the turn ends with an
      // idle `state_update`, which is what drives the status line and Stop.
      await this.manager.prompt(this.sessionId, blocks);
    } catch (error) {
      this.appendMessage({
        role: "agent",
        messageId: crypto.randomUUID(),
        text: `Prompt failed: ${String(error)}`,
      });
    }
  }

  private handleUpdate(event: { sessionId: string; update: acp.SessionUpdate }): void {
    if (event.sessionId !== this.sessionId) return;
    const update = event.update;
    const SessionUpdate = acp.SessionUpdate;

    if (SessionUpdate.isAgentMessageChunk(update)) {
      if (acp.ContentBlock.isText(update.content)) {
        this.appendOrExtendAgentChunk(update.messageId, update.content.text);
      }
      return;
    }

    if (SessionUpdate.isAgentThoughtChunk(update) || SessionUpdate.isUserMessage(update)) {
      // Thinking is not rendered in the diff-only milestone (DECISIONS.md
      // 2026-11-29 #5); a user_message is the agent's echo of a prompt this view
      // already appended when the user submitted it.
      return;
    }

    if (SessionUpdate.isStateUpdate(update)) {
      if (acp.StateUpdate.isRunning(update)) {
        this.statusEl.setText("Working…");
        this.stopButton.style.display = "";
        return;
      }
      if (acp.StateUpdate.isIdle(update)) {
        this.statusEl.setText("Idle");
        this.stopButton.style.display = "none";
        if (acp.IdleStateUpdate.isError(update)) {
          this.appendMessage({
            role: "agent",
            messageId: crypto.randomUUID(),
            text: `The agent stopped with an error: ${update.error?.message ?? "unknown error"}`,
          });
        }
        return;
      }
      if (acp.StateUpdate.isRequiresAction(update)) {
        this.statusEl.setText("Waiting for you…");
        return;
      }
      return;
    }

    if (SessionUpdate.isToolCallUpdate(update)) {
      this.renderToolCall(update);
      return;
    }

    // ACP has many update variants this MVP does not render (plans, terminals,
    // usage, notices, compactions). Ignoring them here is a rendering choice,
    // not a protocol one: the adapter's conformance run fixes the set it emits.
  }

  private async handleStop(): Promise<void> {
    if (!this.sessionId) return;
    this.stopButton.style.display = "none";
    this.statusEl.setText("Stopping…");
    try {
      await this.manager.cancel(this.sessionId);
    } catch (error) {
      this.statusEl.setText(`Cancel failed: ${String(error)}`);
    }
  }

  private appendOrExtendAgentChunk(messageId: string, delta: string): void {
    const last = this.messages[this.messages.length - 1];
    if (last && last.role === "agent" && last.messageId === messageId) {
      last.text += delta;
      this.rerenderLastMessage();
      return;
    }
    this.appendMessage({ role: "agent", messageId, text: delta });
  }

  private appendMessage(message: RenderedMessage): void {
    this.messages.push(message);
    const el = this.messagesEl.createDiv({
      cls: `obsidian-agent-chat-message obsidian-agent-chat-message-${message.role}`,
    });
    el.setText(message.text);
    this.scrollToBottom();
  }

  private rerenderLastMessage(): void {
    const last = this.messages[this.messages.length - 1];
    const el = this.messagesEl.lastElementChild as HTMLElement | null;
    if (last && el) el.setText(last.text);
    this.scrollToBottom();
  }

  private renderToolCall(update: acp.ToolCallUpdate): void {
    let card = this.toolCards.get(update.toolCallId);
    if (!card) {
      const el = this.messagesEl.createDiv({ cls: "obsidian-agent-tool-call" });
      const header = el.createDiv({ cls: "obsidian-agent-tool-call-header" });
      const titleEl = header.createSpan({ cls: "obsidian-agent-tool-call-title" });
      const statusEl = header.createSpan({ cls: "obsidian-agent-tool-call-status" });
      const contentEl = el.createDiv({ cls: "obsidian-agent-tool-call-content" });
      card = { el, titleEl, statusEl, contentEl };
      this.toolCards.set(update.toolCallId, card);
    }

    if (update.name && !update.title) card.titleEl.setText(update.name);
    if (update.title) card.titleEl.setText(update.title);
    if (update.status) card.statusEl.setText(STATUS_LABEL[update.status] ?? update.status);

    if (update.content) {
      card.contentEl.empty();
      for (const item of update.content) {
        if (acp.ToolCallContent.isDiff(item)) this.renderDiff(card.contentEl, item);
        else if (acp.ToolCallContent.isContent(item) && acp.ContentBlock.isText(item.content)) {
          card.contentEl.createEl("pre", { cls: "obsidian-agent-tool-output", text: item.content.text });
        }
      }
    }
    this.scrollToBottom();
  }

  private renderDiff(container: HTMLElement, diff: acp.Diff): void {
    const affected = diff.changes
      .map((change) => {
        if (acp.DiffChange.isMove(change) || acp.DiffChange.isCopy(change)) {
          return `${change.operation} ${change.oldPath} → ${change.path}`;
        }
        if (acp.DiffChange.isAdd(change) || acp.DiffChange.isDelete(change) || acp.DiffChange.isModify(change)) {
          return `${change.operation} ${change.path}`;
        }
        return "changed file";
      })
      .join("\n");
    container.createDiv({ cls: "obsidian-agent-diff-path", text: affected });

    if (!diff.patch?.text) {
      // A write's affected files arrive without patch text, because pi's write
      // tool result carries no diff (DECISIONS.md 2026-11-29 #2).
      container.createDiv({
        cls: "obsidian-agent-diff-empty",
        text: "pi reported no patch text for this change.",
      });
      return;
    }

    const pre = container.createEl("pre", { cls: "obsidian-agent-diff" });
    for (const line of diff.patch.text.split("\n")) {
      const cls = line.startsWith("+")
        ? "obsidian-agent-diff-add"
        : line.startsWith("-")
          ? "obsidian-agent-diff-del"
          : "obsidian-agent-diff-context";
      pre.createEl("span", { cls, text: `${line}\n` });
    }
  }

  private scrollToBottom(): void {
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }
}
