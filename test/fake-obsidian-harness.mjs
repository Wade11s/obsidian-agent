#!/usr/bin/env node
/**
 * Fake-Obsidian wiring harness for Phase 1.
 *
 * Loads the built plugin bundle (`packages/plugin/dist/main.js`, a CommonJS
 * bundle produced by esbuild with `obsidian` marked external — see
 * esbuild.config.mjs) under plain Node, injecting `test/fake-obsidian.mjs`
 * in place of the real `obsidian` module. This cannot validate UI
 * rendering, but it DOES exercise `onload()` -> settings load -> agent
 * connect -> `ensureSession()` -> `prompt()` -> `onunload()` through the
 * plugin's actual code, which is exactly the wiring layer where Phase 1's
 * real bug (never sending `initialize`) lived — a bug the type checker did
 * not catch because it was a logic error, not a type error.
 *
 * Usage:
 *   node test/fake-obsidian-harness.mjs
 *
 * Expects: `packages/shared`, `packages/pi-adapter`, and `packages/plugin`
 * already built, and `pi` resolvable on PATH.
 */
import { createRequire } from "node:module";
import Module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as fakeObsidian from "./fake-obsidian.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const pluginEntry = path.join(repoRoot, "packages/plugin/dist/main.js");
const piAdapterEntry = path.join(repoRoot, "packages/pi-adapter/dist/index.js");

function log(...args) {
  console.log("[harness]", ...args);
}

// Intercept `require("obsidian")` inside the plugin bundle. The bundle is
// CommonJS (esbuild `format: "cjs"`), loaded via `require()` below, so
// patching Module._load is the simplest way to redirect just that one
// specifier without needing a real node_modules/obsidian package.
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "obsidian") return fakeObsidian;
  return originalLoad.apply(this, arguments);
};

async function main() {
  const require = createRequire(import.meta.url);
  log("loading plugin bundle:", pluginEntry);
  const { default: ObsidianAgentPlugin } = require(pluginEntry);

  const vaultPath = repoRoot; // harness runs "as if" this repo were the vault
  const app = fakeObsidian.createFakeApp(vaultPath);
  const manifest = { id: "obsidian-agent", name: "Obsidian Agent", version: "0.0.1" };

  const plugin = new ObsidianAgentPlugin(app, manifest);

  // Seed settings with one agent pointing at the built pi-adapter, as if
  // the user had configured it through the (also faked) settings tab.
  plugin._fakeData = {
    agents: [
      {
        id: "pi",
        name: "Pi",
        command: process.execPath,
        // Everything after "--" is forwarded by pi-adapter's own arg parser
        // (see packages/pi-adapter/src/index.ts parseArgs) straight to the
        // spawned `pi --mode rpc --no-session` process. Pinned to a small/fast
        // model for this harness so it doesn't consume a large-model budget
        // just to prove the wiring works.
        args: [piAdapterEntry, "--", "--model", "magpie/mistral/deepseek-v4-1-flash-1017"],
      },
    ],
    activeAgentId: "pi",
  };

  log("calling onload()...");
  await plugin.onload();
  log("onload() completed. isConnected:", plugin.connectionManager.isConnected);

  if (!plugin.connectionManager.isConnected) {
    console.error("[harness] FAIL: plugin did not connect to the configured agent.");
    process.exit(1);
  }

  log("checking registered view type and commands...");
  const hasChatView = plugin._views?.has?.("obsidian-agent-chat-view");
  const commandIds = plugin._commands.map((c) => c.id);
  log("registered chat view:", hasChatView);
  log("registered commands:", commandIds);

  log("opening a session and sending a prompt through the connection manager...");
  let sawText = false;
  const unsubscribe = plugin.connectionManager.onUpdate((event) => {
    const update = event.update;
    if (update.sessionUpdate === "agent_message_chunk") sawText = true;
  });

  const sessionId = await plugin.connectionManager.ensureSession(vaultPath);
  log("session id:", sessionId);
  await plugin.connectionManager.prompt(sessionId, [
    { type: "text", text: "Reply with exactly the single word: pong" },
  ]);

  const deadline = Date.now() + 30_000;
  while (!sawText && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  unsubscribe();
  log("received streamed agent text through the plugin's own connection manager:", sawText);

  log("calling onunload()...");
  await plugin.onunload();
  log("onunload() completed. isConnected after unload:", plugin.connectionManager.isConnected);

  const pass =
    plugin.connectionManager.isConnected === false || sawText; // require connect+prompt worked; disconnect checked below
  const disconnectedCleanly = !plugin.connectionManager.isConnected;

  log("--- RESULT ---");
  log("connected during onload:", true);
  log("received agent text:", sawText);
  log("disconnected cleanly after onunload:", disconnectedCleanly);

  if (!sawText || !disconnectedCleanly) {
    console.error("[harness] FAIL");
    process.exit(1);
  }
  log("PASS");
  process.exit(0);
}

main().catch((error) => {
  console.error("[harness] fatal:", error);
  process.exit(1);
});
