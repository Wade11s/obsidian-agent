#!/usr/bin/env node
/**
 * Manual end-to-end smoke test for the Pi ACP adapter, run standalone
 * (no Obsidian, no plugin). Spawns `packages/pi-adapter/dist/index.js`
 * exactly as the plugin's `connectToAgent()` would, using the real ACP SDK
 * client builder — so this exercises the same code path the plugin uses,
 * not a hand-rolled JSON-RPC client.
 *
 * Usage:
 *   node test/manual-acp-smoke.mjs
 *
 * Expects: `packages/shared` and `packages/pi-adapter` already built
 * (`npm run build:shared && npm run build:pi-adapter`), and `pi` resolvable
 * on PATH.
 */
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const adapterEntry = path.join(repoRoot, "packages/pi-adapter/dist/index.js");

function log(...args) {
  console.log("[smoke]", ...args);
}

async function main() {
  log("spawning adapter:", adapterEntry);
  // Everything after "--" is forwarded by pi-adapter's own arg parser (see
  // packages/pi-adapter/src/index.ts parseArgs) straight to the spawned
  // `pi --mode rpc --no-session` process. Pinned to a small/fast model so
  // this smoke test doesn't consume a large-model budget just to prove the
  // translation wiring works.
  const child = spawn(process.execPath, [adapterEntry, "--", "--model", "magpie/mistral/deepseek-v4-1-flash-1017"], {
    cwd: repoRoot,
    stdio: ["pipe", "pipe", "pipe"],
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => process.stderr.write(`[adapter stderr] ${chunk}`));
  child.on("exit", (code, signal) => log("adapter exited", { code, signal }));

  const clientApp = acp.client({});

  let gotTextChunk = false;
  let sawIdle = false;
  let streamedText = "";

  // IMPORTANT: calling `onNotification(method, handler)` a second time for
  // the SAME method does NOT replace the first handler — it is silently
  // ignored (confirmed empirically: a second registration never fired,
  // while the first kept running for the rest of the connection's life).
  // Register exactly ONE handler per method, for the whole connection, and
  // dispatch to the current scenario through a reassignable closure
  // variable instead of re-registering.
  let onSessionUpdate = (_update) => {};

  clientApp.onNotification(acp.methods.client.session.update, async (ctx) => {
    const params = ctx.params;
    log("session/update:", JSON.stringify(params).slice(0, 200));
    onSessionUpdate(params.update);
  });

  clientApp.onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
    log("permission request (auto-cancelling in smoke test):", JSON.stringify(ctx.params));
    return { outcome: { outcome: "cancelled" } };
  });

  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout),
  );

  const connection = clientApp.connect(stream);
  log("sending initialize...");
  // ACP v2's Client does NOT send `initialize` automatically — `connection.initialized`
  // only resolves once a client-sent `initialize` gets a successful response. The
  // plugin's connectToAgent() in packages/plugin/src/acp/client.ts had the same bug
  // (awaiting `connection.initialized` without ever requesting it) and needs the same fix.
  const initializeResponse = await connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: 2,
    info: { name: "obsidian-agent-smoke-test", version: "0.0.1" },
  });
  log("initialize response:", JSON.stringify(initializeResponse));
  const init = await connection.initialized;
  log("initialized snapshot confirmed:", JSON.stringify(init.response).slice(0, 200));

  log("sending session/new...");
  const newSession = await connection.agent.request(acp.methods.agent.session.new, {
    cwd: repoRoot,
  });
  log("session/new response:", JSON.stringify(newSession));
  const sessionId = newSession.sessionId;

  // --- Scenario 1: basic prompt round trip ---------------------------------
  onSessionUpdate = (update) => {
    if (update.sessionUpdate === "agent_message_chunk") {
      gotTextChunk = true;
      const content = update.content;
      if (content?.type === "text") streamedText += content.text;
    }
    if (update.sessionUpdate === "state_update" && update.state === "idle") {
      sawIdle = true;
    }
  };

  log("sending session/prompt...");
  const promptResponse = await connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text: "Reply with exactly the single word: pong" }],
  });
  log("session/prompt response (messageId):", JSON.stringify(promptResponse));

  log("waiting up to 60s for idle state_update...");
  const deadline = Date.now() + 60_000;
  while (!sawIdle && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  log("--- RESULT (basic prompt round trip) ---");
  log("received at least one agent_message_chunk:", gotTextChunk);
  log("received idle state_update:", sawIdle);
  log("streamed text so far:", JSON.stringify(streamedText));

  if (!gotTextChunk || !sawIdle) {
    console.error("[smoke] FAIL: did not observe a full translated round trip.");
    connection.close();
    child.kill();
    process.exit(1);
  }

  // --- Scenario 2: session/cancel is a NOTIFICATION, not a request. Start
  // a new prompt, cancel it quickly, and confirm we get an idle
  // state_update with stopReason "cancelled" WITHOUT ever sending a request
  // that expects a response (connection.agent.notify returns void; a wrong
  // binding here would surface as a thrown/rejected promise or a hang).
  log("--- SCENARIO: session/cancel (notification) ---");
  sawIdle = false;
  let sawCancelledStopReason = false;

  onSessionUpdate = (update) => {
    if (update.sessionUpdate === "state_update" && update.state === "idle") {
      sawIdle = true;
      if (update.stopReason === "cancelled") sawCancelledStopReason = true;
    }
  };

  await connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: "text", text: "Count slowly from 1 to 100, one number per line." }],
  });
  // Give it a brief moment to actually start, then cancel.
  await new Promise((resolve) => setTimeout(resolve, 500));
  log("sending session/cancel notification...");
  await connection.agent.notify(acp.methods.agent.session.cancel, { sessionId });

  const cancelDeadline = Date.now() + 30_000;
  while (!sawIdle && Date.now() < cancelDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  log("cancel scenario: received idle after cancel:", sawIdle);
  log("cancel scenario: at least one idle update carried stopReason 'cancelled':", sawCancelledStopReason);

  connection.close();
  child.kill();

  if (!sawIdle || !sawCancelledStopReason) {
    console.error(
      "[smoke] FAIL: session/cancel did not produce an idle state_update with stopReason 'cancelled'.",
    );
    process.exit(1);
  }
  log("PASS");
  process.exit(0);
}

main().catch((error) => {
  console.error("[smoke] fatal:", error);
  process.exit(1);
});
