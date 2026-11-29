#!/usr/bin/env node
/**
 * Replays a recorded adapter<->plugin ACP transcript into the built plugin.
 *
 * The other half of "both stdio boundaries can be recorded and replayed":
 * `npm run capture:fixtures` + `fake-pi` cover adapter<->pi, and
 * `verify:acp-conformance --record-acp` writes the adapter<->plugin direction.
 * This runs the plugin's real bundle (with `test/fake-obsidian.mjs` standing in
 * for the `obsidian` module) against `fake-acp-agent.mjs` replaying that
 * transcript, so the client half is exercised with no adapter, no pi, no model.
 *
 * It is NOT evidence about Obsidian's renderer — only real Obsidian is. It is
 * evidence that the plugin's client, permission wiring and update handling work
 * against the exact records the adapter emitted.
 *
 * Usage:
 *   npm run build && node test/conformance/plugin-replay.mjs [fixture...]
 */
import { createRequire } from "node:module";
import Module from "node:module";
import { existsSync, readFileSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as fakeObsidian from "../fake-obsidian.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const pluginEntry = join(repoRoot, "packages/plugin/dist/main.js");
const fakeAgent = join(here, "fake-acp-agent.mjs");
const acpDir = join(repoRoot, "test/fixtures/acp");

const out = (message) => process.stdout.write(`${message}\n`);
const err = (message) => process.stderr.write(`${message}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "obsidian") return fakeObsidian;
  return originalLoad.apply(this, arguments);
};

async function waitFor(predicate, { timeoutMs, what }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(25);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
}

/** Order-insensitive structural equality (JSON key order is not meaningful). */
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a !== "object") return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length || aKeys.some((key, index) => key !== bKeys[index])) return false;
  return aKeys.every((key) => deepEqual(a[key], b[key]));
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The recorded agent->client records this replay must reproduce. */
function recordedUpdates(fixture) {
  return fixture.steps
    .filter((step) => step.kind === "out")
    .map((step) => JSON.parse(step.line))
    .filter((message) => message.method === "session/update")
    .map((message) => message.params.update);
}

function recordedPermission(fixture) {
  const request = fixture.steps
    .filter((step) => step.kind === "out")
    .map((step) => JSON.parse(step.line))
    .find((message) => message.method === "session/request_permission");
  return request?.params;
}

async function runFixture(name) {
  const fixture = JSON.parse(readFileSync(join(acpDir, `${name}.json`), "utf8"));
  rmSync(fixture.vaultPath, { recursive: true, force: true });
  mkdirSync(fixture.vaultPath, { recursive: true });
  const runDir = join("/tmp", "obsidian-agent-plugin-replay", name);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const pidFile = join(runDir, "fake-agent.pid");
  const doneFile = join(runDir, "replay-done");

  const require = createRequire(import.meta.url);
  const { default: ObsidianAgentPlugin } = require(pluginEntry);
  const app = fakeObsidian.createFakeApp(fixture.vaultPath);
  const plugin = new ObsidianAgentPlugin(app, { id: "obsidian-agent", name: "Obsidian Agent", version: "0.0.1" });
  plugin._fakeData = {
    agents: [
      {
        id: "pi",
        name: "Pi",
        command: process.execPath,
        args: [fakeAgent],
        env: {
          OA_ACP_FIXTURE: join(acpDir, `${name}.json`),
          OA_ACP_PID_FILE: pidFile,
          OA_ACP_DONE_FILE: doneFile,
        },
      },
    ],
    activeAgentId: "pi",
  };

  const failures = [];
  const updates = [];
  const permissionRequests = [];
  const offUpdate = plugin.connectionManager.onUpdate((event) => updates.push(event.update));
  plugin.connectionManager.onPermissionRequest(async (request) => {
    permissionRequests.push(request);
    const wantsAllow = fixture.dialog !== "deny";
    const option =
      request.options.find((candidate) => (wantsAllow ? candidate.kind === "allow_once" : candidate.kind === "reject_once")) ??
      request.options[wantsAllow ? 0 : request.options.length - 1];
    return { outcome: { outcome: "selected", optionId: option.optionId } };
  });

  try {
    await plugin.onload();
    if (!plugin.connectionManager.isConnected) failures.push("plugin did not connect to the replaying agent");

    const sessionId = await plugin.connectionManager.ensureSession(fixture.vaultPath);
    await plugin.connectionManager.prompt(sessionId, [{ type: "text", text: fixture.prompt }]);

    // A recording that expects session/cancel was interrupted mid-stream; the
    // replaying driver has to interrupt at the same point, or the fake agent
    // blocks waiting for a notification that never comes.
    const hasCancel = fixture.steps.some((step) => {
      if (step.kind !== "expect") return false;
      try {
        return JSON.parse(step.line).method === "session/cancel";
      } catch {
        return false;
      }
    });
    if (hasCancel) {
      await waitFor(() => updates.some((update) => update.sessionUpdate === "agent_message_chunk"), {
        timeoutMs: 5000,
        what: "streamed text before the cancel",
      });
      await plugin.connectionManager.cancel(sessionId);
    }

    await waitFor(() => updates.some((update) => update.sessionUpdate === "state_update" && update.state === "idle"), {
      timeoutMs: 10_000,
      what: "the agent's idle state_update",
    });
  } finally {
    await plugin.onunload();
    offUpdate();
  }

  await waitFor(() => existsSync(doneFile), { timeoutMs: 10_000, what: "the transcript to finish replaying" });

  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, "utf8"));
    await waitFor(() => !pidAlive(pid), { timeoutMs: 5000, what: "the fake agent to exit after unload" });
  } else {
    failures.push("the fake agent never started");
  }

  // --- the plugin saw exactly what the adapter emitted ---------------------
  const expected = recordedUpdates(fixture);
  if (updates.length !== expected.length) {
    failures.push(`plugin received ${updates.length} updates, the recording has ${expected.length}`);
  }
  for (let i = 0; i < Math.min(updates.length, expected.length); i += 1) {
    if (!deepEqual(updates[i], expected[i])) {
      failures.push(
        `update ${i} differs from the recording\n    expected ${JSON.stringify(expected[i])}\n    actual   ${JSON.stringify(updates[i])}`,
      );
      break;
    }
  }

  const expectedPermission = recordedPermission(fixture);
  if (expectedPermission) {
    if (permissionRequests.length !== 1) {
      failures.push(`plugin was asked for permission ${permissionRequests.length} times, the recording has 1`);
    } else if (permissionRequests[0].title !== expectedPermission.title) {
      failures.push(`permission title differs: ${JSON.stringify(permissionRequests[0].title)} vs ${JSON.stringify(expectedPermission.title)}`);
    }
  } else if (permissionRequests.length !== 0) {
    failures.push(`plugin was asked for permission, but the recording has none`);
  }

  return { name, failures, updates, permissionRequests };
}

async function main() {
  if (!existsSync(pluginEntry)) {
    err(`missing ${pluginEntry} — run "npm run build" first`);
    process.exit(1);
  }
  if (!existsSync(acpDir)) {
    err(`missing ${acpDir} — run "node test/conformance/verify.mjs --record-acp" first`);
    process.exit(1);
  }
  const all = readdirSync(acpDir)
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => entry.slice(0, -".json".length))
    .sort();
  const names = process.argv.slice(2).length > 0 ? process.argv.slice(2) : all;

  out(`ACP stdio replay into the plugin bundle (${names.length} transcript${names.length === 1 ? "" : "s"})`);
  out(`  plugin ${pluginEntry}`);

  let failed = 0;
  for (const name of names) {
    let result;
    try {
      result = await runFixture(name);
    } catch (error) {
      failed += 1;
      err(`\nFAIL ${name}\n  run error: ${error?.message ?? String(error)}`);
      continue;
    }
    if (result.failures.length === 0) {
      out(
        `\nPASS ${name} — ${result.updates.length} updates and ${result.permissionRequests.length} permission request(s) replayed into the plugin, no process left`,
      );
    } else {
      failed += 1;
      err(`\nFAIL ${name}`);
      for (const failure of result.failures) err(`  - ${failure}`);
    }
  }

  out("");
  if (failed > 0) {
    err(`FAIL — ${failed}/${names.length} transcript(s) did not replay cleanly`);
    process.exit(1);
  }
  out(`PASS — ${names.length}/${names.length} transcripts replayed`);
}

main().catch((error) => {
  err(`plugin replay crashed: ${String(error?.stack ?? error)}`);
  process.exit(1);
});
