/**
 * Sidebar chat panel for one ACP v2 session. Renders streamed
 * `agent_message_chunk` / `user_message_chunk` text, a plain-text input box,
 * and a minimal state indicator. Tool-call/plan/terminal rendering,
 * permission-request dialogs, and markdown rendering are deliberately
 * stubbed (see TODOs) — this view's job in the skeleton is to prove the
 * send/receive loop end-to-end through `AgentConnectionManager`.
 */
import { ItemView, type WorkspaceLeaf } from "obsidian";
import type * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { AgentConnectionManager } from "../acp/connection-manager.js";

export const CHAT_VIEW_TYPE = "obsidian-agent-chat-view";

interface RenderedMessage {
  role: "user" | "agent";
  messageId: string;
  text: string;
}

export class AgentChatView extends ItemView {
  private sessionId: string | null = null;
  private readonly messages: RenderedMessage[] = [];
  private messagesEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private statusEl!: HTMLElement;
  private stopButton!: HTMLButtonElement;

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

    // L3 (ADR 0003): cancel() was fully wired end to end through
    // AgentConnectionManager and the adapter's session/cancel handling, but
    // had no UI entry point — this stop button is that entry point. It
    // also incidentally gives the user a way to end a running prompt
    // before sending a new one, rather than hitting the H2 guard's
    // rejection by trying to send while "running".
    this.stopButton = inputRow.createEl("button", { text: "Stop", cls: "obsidian-agent-chat-stop" });
    this.stopButton.style.display = "none";
    this.stopButton.addEventListener("click", () => void this.handleStop());

    this.manager.onUpdate((event) => this.handleUpdate(event));
    await this.ensureSession();
  }

  private async ensureSession(): Promise<void> {
    if (this.sessionId) return;
    this.statusEl.setText("Connecting…");
    try {
      const vaultPath = (this.app.vault.adapter as { basePath?: string }).basePath ?? "";
      this.sessionId = await this.manager.ensureSession(vaultPath);
      this.statusEl.setText("Idle");
    } catch (error) {
      this.statusEl.setText(`Connection failed: ${String(error)}`);
    }
  }

  private async handleSubmit(): Promise<void> {
    const text = this.inputEl.value.trim();
    if (!text || !this.sessionId) return;
    this.inputEl.value = "";

    this.appendMessage({ role: "user", messageId: crypto.randomUUID(), text });

    const blocks: acp.ContentBlock[] = [{ type: "text", text } as acp.ContentBlock];
    try {
      await this.manager.prompt(this.sessionId, blocks);
    } catch (error) {
      this.statusEl.setText(`Prompt failed: ${String(error)}`);
    }
  }

  private handleUpdate(event: { sessionId: string; update: acp.SessionUpdate }): void {
    if (event.sessionId !== this.sessionId) return;
    const update = event.update as { sessionUpdate: string; [key: string]: unknown };

    // TODO: handle tool_call_update, plan_update, terminal_update, notice,
    // usage_update — see ADR 0001 open follow-ups. Only streamed agent text
    // and idle/running state are rendered in this skeleton.
    if (update.sessionUpdate === "agent_message_chunk") {
      const messageId = update["messageId"] as string;
      const content = update["content"] as { type?: string; text?: string };
      if (content?.type === "text" && typeof content.text === "string") {
        this.appendOrExtendAgentChunk(messageId, content.text);
      }
    } else if (update.sessionUpdate === "state_update") {
      const state = update["state"] as string;
      this.statusEl.setText(state === "running" ? "Working…" : "Idle");
      this.stopButton.style.display = state === "running" ? "" : "none";
    }
  }

  private async handleStop(): Promise<void> {
    if (!this.sessionId) return;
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
    const el = this.messagesEl.createDiv({ cls: `obsidian-agent-chat-message obsidian-agent-chat-message-${message.role}` });
    el.setText(message.text);
  }

  private rerenderLastMessage(): void {
    const last = this.messages[this.messages.length - 1];
    const el = this.messagesEl.lastElementChild as HTMLElement | null;
    if (last && el) el.setText(last.text);
  }

  override async onClose(): Promise<void> {
    // Connection lifecycle is owned by AgentConnectionManager, shared across
    // views (chat + inline) — this view does not close it.
  }
}
