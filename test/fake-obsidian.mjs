/**
 * Minimal, hand-written stand-in for the `obsidian` module's runtime
 * surface, used ONLY by `test/fake-obsidian-harness.mjs` to load and run
 * `packages/plugin/dist/main.js` under plain Node — not inside Obsidian's
 * real Electron renderer.
 *
 * Why this exists: the plugin bundle is built with `obsidian` marked
 * `external` (see esbuild.config.mjs), so at require-time it needs SOME
 * module providing `obsidian`'s named exports. This stub implements just
 * enough of `Plugin`, `ItemView`, `PluginSettingTab`, `Setting`, and a
 * fake `App`/`Workspace`/`Vault` for `onload()`/`onunload()` and the chat
 * view's `onOpen()` to run and exercise the plugin's own wiring
 * (settings load/save, connection manager, view registration, command
 * registration) WITHOUT a real Obsidian desktop window.
 *
 * What this is NOT: a faithful Obsidian API reimplementation. DOM-heavy
 * APIs (`createEl`, `createDiv`, event listeners) are backed by a tiny
 * fake element so view code that calls them does not throw, but nothing
 * is actually rendered or laid out. This harness exists to catch wiring
 * bugs (the kind that caused the real `initialize`-never-sent bug found
 * in Phase 1's manual smoke test) that a type checker alone cannot catch,
 * not to validate UI appearance.
 */

export class FakeElement {
  constructor(tag = "div") {
    this.tag = tag;
    this.children = [];
    this.classes = new Set();
    this.attrs = {};
    this.text = "";
    this.listeners = {};
    this.parent = null;
  }

  createDiv(options = {}) {
    return this._createChild("div", options);
  }

  createEl(tag, options = {}) {
    return this._createChild(tag, options);
  }

  _createChild(tag, options) {
    const el = new FakeElement(tag);
    el.parent = this;
    if (options.cls) {
      (Array.isArray(options.cls) ? options.cls : [options.cls]).forEach((c) => el.classes.add(c));
    }
    if (options.text !== undefined) el.text = options.text;
    if (options.attr) el.attrs = { ...el.attrs, ...options.attr };
    this.children.push(el);
    return el;
  }

  addClass(cls) {
    this.classes.add(cls);
  }

  empty() {
    this.children = [];
  }

  setText(text) {
    this.text = text;
  }

  addEventListener(event, handler) {
    (this.listeners[event] ??= []).push(handler);
  }

  get lastElementChild() {
    return this.children[this.children.length - 1] ?? null;
  }

  // Minimal <textarea>/<input> shape used by chat-view.ts.
  get value() {
    return this._value ?? "";
  }

  set value(v) {
    this._value = v;
  }
}

export class Plugin {
  constructor(app, manifest) {
    this.app = app;
    this.manifest = manifest;
    this._commands = [];
    this._views = new Map();
    this._settingTab = null;
  }

  addRibbonIcon(_icon, _title, _callback) {
    return new FakeElement("div");
  }

  addCommand(command) {
    this._commands.push(command);
  }

  addSettingTab(tab) {
    this._settingTab = tab;
  }

  registerView(type, factory) {
    this._views.set(type, factory);
  }

  async loadData() {
    return this._fakeData ?? null;
  }

  async saveData(data) {
    this._fakeData = data;
  }
}

export class ItemView {
  constructor(leaf) {
    this.leaf = leaf;
    this.contentEl = new FakeElement("div");
    this.app = leaf?.app;
  }
}

export class PluginSettingTab {
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.containerEl = new FakeElement("div");
  }
}

/**
 * Just enough of `Modal` for PermissionModal: title/content elements, open()
 * calling onOpen(), close() calling onClose(). The real Obsidian modal also
 * handles Escape and background clicks; onClose() is the shared path for all of
 * them, which is the behaviour the plugin depends on (dismiss = cancelled).
 */
export class Modal {
  constructor(app) {
    this.app = app;
    this.titleEl = new FakeElement("h2");
    this.contentEl = new FakeElement("div");
    this.isOpen = false;
  }
  open() {
    this.isOpen = true;
    this.onOpen?.();
  }
  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.onClose?.();
  }
}

export class Setting {
  constructor(containerEl) {
    this.containerEl = containerEl;
    containerEl.children.push(this);
  }
  setName() {
    return this;
  }
  setDesc() {
    return this;
  }
  addDropdown(cb) {
    cb({
      addOption() {},
      setValue() {
        return this;
      },
      onChange() {
        return this;
      },
    });
    return this;
  }
  addText(cb) {
    cb({
      setPlaceholder() {
        return this;
      },
      setValue() {
        return this;
      },
      onChange() {
        return this;
      },
    });
    return this;
  }
  addButton(cb) {
    cb({
      setButtonText() {
        return this;
      },
      setCta() {
        return this;
      },
      setIcon() {
        return this;
      },
      setTooltip() {
        return this;
      },
      onClick() {
        return this;
      },
    });
    return this;
  }
}

/** Fake `App`/`Workspace`/`Vault` with just what main.ts/chat-view.ts touch. */
export function createFakeApp(vaultPath) {
  const leaves = [];
  const workspace = {
    getLeavesOfType: (_type) => leaves,
    getRightLeaf: (_split) => {
      const leaf = { app: null, setViewState: async () => {} };
      leaves.push(leaf);
      return leaf;
    },
    revealLeaf: (_leaf) => {},
  };
  const app = {
    vault: { adapter: { basePath: vaultPath } },
    workspace,
  };
  workspace_setApp(workspace, app);
  return app;
}

function workspace_setApp(workspace, app) {
  // getRightLeaf's returned leaf needs `.app` for ItemView's constructor;
  // patch it after `app` exists (closures above capture `workspace`, not `app`).
  const original = workspace.getRightLeaf;
  workspace.getRightLeaf = (split) => {
    const leaf = original(split);
    leaf.app = app;
    return leaf;
  };
}
