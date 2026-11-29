#!/usr/bin/env node
/**
 * Replay conformance run: the adapter, the real ACP SDK client, and every
 * captured `pi --mode rpc` transcript — no model, no provider, no network.
 *
 * For each fixture in test/fixtures/:
 *   - a fake `pi` binary (test/conformance/fake-pi.mjs) replays the recorded
 *     stdout records and blocks wherever the recording says the client wrote
 *     to pi's stdin;
 *   - this harness speaks real ACP to the built adapter and answers
 *     `session/request_permission` the way the recording shows;
 *   - a tap on the adapter's stdout validates every emitted record against the
 *     SDK's generated zod schema AND its generated known-variant guards;
 *   - the fixture's expectations (test/conformance/expectations.mjs) assert the
 *     protocol consequences: text streamed, diff reported, approve/deny
 *     honoured, cancel stopping the turn;
 *   - the session is closed and the fake pi's pid must be gone.
 *
 * Exits non-zero on the first failing run it completes; prints every failure.
 *
 * Usage:
 *   npm run build:pi-adapter && node test/conformance/verify.mjs [fixture...]
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable, Transform, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { createAcpTap, loadAcpSchema, assertResponse } from "./tap.mjs";
import { EXPECTATIONS } from "./expectations.mjs";
import { runSelfTest } from "./selftest.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const fixturesDir = join(repoRoot, "test/fixtures");
const adapterEntry = join(repoRoot, "packages/pi-adapter/dist/index.js");
const fakePi = join(here, "fake-pi.mjs");

const SCENARIO_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 5_000;

const out = (message) => process.stdout.write(`${message}\n`);
const err = (message) => process.stderr.write(`${message}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function fixtureNames(argv) {
  const all = readdirSync(fixturesDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .sort();
  if (argv.length === 0) return all;
  return argv.map((arg) => arg.replace(/\.json$/, ""));
}

function prepareVault(fixture) {
  const vaultPath = fixture.vault.path;
  rmSync(vaultPath, { recursive: true, force: true });
  mkdirSync(vaultPath, { recursive: true });
  for (const [relative, content] of Object.entries(fixture.vault.seed ?? {})) {
    const target = join(vaultPath, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return vaultPath;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate, { timeoutMs, intervalMs = 25, what }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
}

/**
 * Every request must have a deadline: an adapter that never answers
 * `session/close` is exactly the failure this run exists to catch, and it
 * would otherwise hang the harness instead of reporting it.
 */
async function request(agent, method, params, { timeoutMs, label }) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`${label} got no response within ${timeoutMs}ms`)),
    timeoutMs,
  );
  try {
    return await agent.request(method, params, {
      cancellationSignal: controller.signal,
      stopWaitingOnCancel: true,
    });
  } catch (error) {
    throw new Error(`${label}: ${error?.message ?? String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function runFixture(name, schema, recordAcp) {
  const fixture = JSON.parse(readFileSync(join(fixturesDir, `${name}.json`), "utf8"));
  const vaultPath = prepareVault(fixture);
  const runDir = join("/tmp", "obsidian-agent-conformance", name);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const pidFile = join(runDir, "fake-pi.pid");
  const doneFile = join(runDir, "replay-done");
  const traceFile = join(runDir, "replay-received.jsonl");

  const updates = [];
  const permissionRequests = [];
  const responses = [];
  // Both stdio directions of the adapter<->plugin boundary, ordered by when they
  // were observed, so the recording can be replayed as the agent.
  const acpSteps = [];
  let sequence = 0;
  let adapterStderr = "";
  let promptMessageId;
  let cancelSent = false;

  const child = spawn(process.execPath, [adapterEntry, "--pi-bin", fakePi], {
    cwd: repoRoot,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      OA_REPLAY_FIXTURE: join(fixturesDir, `${name}.json`),
      OA_REPLAY_PID_FILE: pidFile,
      OA_REPLAY_DONE_FILE: doneFile,
      OA_REPLAY_TRACE: traceFile,
    },
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    adapterStderr += chunk;
    err(`  [${name} adapter stderr] ${chunk.trimEnd()}`);
  });

  const tap = createAcpTap({
    zod: schema.zod,
    guards: schema.guards,
    onRecord: ({ message }) => acpSteps.push({ kind: "out", line: JSON.stringify(message), seq: sequence++ }),
  });
  const tapped = child.stdout.pipe(tap.transform);

  const stdinTap = new Transform({
    transform(chunk, _encoding, callback) {
      const text = chunk.toString("utf8");
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          JSON.parse(line);
          acpSteps.push({ kind: "expect", line, seq: sequence++ });
        } catch {
          // not a protocol record; let it through untouched
        }
      }
      callback(null, chunk);
    },
  });
  stdinTap.pipe(child.stdin);

  const clientApp = acp.client({});

  clientApp.onNotification(acp.methods.client.session.update, async (ctx) => {
    updates.push(ctx.params.update);
  });

  clientApp.onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
    const params = ctx.params;
    const wantsAllow = fixture.dialog !== "deny";
    const option =
      params.options.find((candidate) =>
        wantsAllow ? candidate.kind === "allow_once" : candidate.kind === "reject_once",
      ) ?? params.options[wantsAllow ? 0 : params.options.length - 1];
    const response = { outcome: { outcome: "selected", optionId: option.optionId } };
    permissionRequests.push({ params, response });
    return response;
  });

  const stream = acp.ndJsonStream(Writable.toWeb(stdinTap), Readable.toWeb(tapped));
  const connection = clientApp.connect(stream);

  const failures = [];
  let replayFinished = false;
  try {
    const initialize = await request(connection.agent, acp.methods.agent.initialize, {
      protocolVersion: 2,
      info: { name: "obsidian-agent-conformance", version: "0.0.1" },
    }, { timeoutMs: 10_000, label: "initialize" });
    responses.push({ method: "initialize", result: initialize });

    const newSession = await request(
      connection.agent,
      acp.methods.agent.session.new,
      { cwd: vaultPath },
      { timeoutMs: 10_000, label: "session/new" },
    );
    responses.push({ method: "session/new", result: newSession });

    const firstCommand = fixture.steps.find((step) => step.kind === "expect");
    const promptText = firstCommand.record.message;
    const promptResponse = await request(
      connection.agent,
      acp.methods.agent.session.prompt,
      { sessionId: newSession.sessionId, prompt: [{ type: "text", text: promptText }] },
      { timeoutMs: 10_000, label: "session/prompt" },
    );
    responses.push({ method: "session/prompt", result: promptResponse });
    promptMessageId = promptResponse.messageId;

    // The recorded transcript contains an `abort` command: send it once the
    // first streamed text arrives, which is where the recording put it. The
    // fake pi is blocked on that stdin line, so this cannot race ahead of it.
    const hasAbort = fixture.steps.some(
      (step) => step.kind === "expect" && step.record.type === "abort",
    );
    if (hasAbort) {
      await waitFor(
        () => updates.some((update) => update.sessionUpdate === "agent_message_chunk"),
        { timeoutMs: 5000, what: "streamed text before the cancel" },
      );
      cancelSent = true;
      await connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: newSession.sessionId });
    }

    try {
      await waitFor(() => existsSync(doneFile), {
        timeoutMs: SCENARIO_TIMEOUT_MS,
        what: `fixture ${name} to finish replaying`,
      });
      replayFinished = true;
    } catch (error) {
      failures.push(String(error?.message ?? error));
    }

    // The transcript ends with agent_settled; every ACP update caused by it
    // has been written by the time the replay is done, but the ACP stream is a
    // separate pipe, so wait for the terminal idle update explicitly.
    try {
      await waitFor(
        () => updates.some((update) => update.sessionUpdate === "state_update" && update.state === "idle"),
        { timeoutMs: 5000, what: "the adapter's idle state_update" },
      );
    } catch (error) {
      failures.push(String(error?.message ?? error));
    }

    // --- session/close: the pi child must not survive it --------------------
    try {
      const closeResponse = await request(
        connection.agent,
        acp.methods.agent.session.close,
        { sessionId: newSession.sessionId },
        { timeoutMs: CLOSE_TIMEOUT_MS, label: "session/close" },
      );
      responses.push({ method: "session/close", result: closeResponse });
    } catch (error) {
      failures.push(`session/close was not answered: ${error?.message ?? String(error)}`);
    }

    if (!existsSync(pidFile)) {
      failures.push("the pi child never wrote its pid file; replay never started");
    } else {
      const pid = Number(readFileSync(pidFile, "utf8"));
      try {
        await waitFor(() => !pidAlive(pid), {
          timeoutMs: CLOSE_TIMEOUT_MS,
          what: `the pi child (pid ${pid}) to exit after session/close`,
        });
      } catch (error) {
        failures.push(`pi child leaked after session close — ${String(error?.message ?? error)}`);
      }
    }
  } finally {
    connection.close();
    child.kill("SIGKILL");
  }

  // --- validation ---------------------------------------------------------
  for (const violation of tap.violations) {
    failures.push(`ACP schema/guard violation [${violation.kind}]: ${violation.detail}\n    ${violation.raw.slice(0, 400)}`);
  }
  const expectedResponseSchemas = {
    initialize: "zInitializeResponse",
    "session/new": "zNewSessionResponse",
    "session/prompt": "zPromptResponse",
    "session/close": "zCloseSessionResponse",
  };
  for (const { method, result } of responses) {
    const check = assertResponse(schema.zod, expectedResponseSchemas[method], result);
    if (!check.ok) failures.push(`${method} response rejected by the SDK schema — ${check.detail}`);
  }
  if (!cancelSent && fixture.steps.some((step) => step.kind === "expect" && step.record.type === "abort")) {
    failures.push("the fixture contains an abort command but no session/cancel was sent");
  }
  if (/unknown pi (RPC )?record type/i.test(adapterStderr)) {
    const line = adapterStderr.split("\n").find((entry) => /unknown pi (RPC )?record type/i.test(entry));
    failures.push(`adapter reported an unclassified pi record: ${line}`);
  }

  if (recordAcp) {
    const acpDir = join(fixturesDir, "acp");
    mkdirSync(acpDir, { recursive: true });
    writeFileSync(
      join(acpDir, `${name}.json`),
      `${JSON.stringify(
        {
          name,
          description: `ACP transcript recorded while replaying test/fixtures/${name}.json into the adapter`,
          vaultPath,
          prompt: fixture.steps.find((step) => step.kind === "expect").record.message,
          dialog: fixture.dialog ?? null,
          steps: acpSteps
            .sort((a, b) => a.seq - b.seq)
            .map(({ kind, line }) => ({ kind, line })),
        },
        null,
        2,
      )}\n`,
    );
  }

  const expectation = EXPECTATIONS[name];
  if (!expectation) {
    failures.push(`no expectations are defined for fixture "${name}"`);
  } else {
    failures.push(
      ...expectation({
        fixture,
        vaultPath,
        updates,
        permissionRequests,
        responses,
        adapterStderr,
        promptMessageId,
      }),
    );
  }

  return { name, failures, updates, permissionRequests, adapterStderr, traceFile };
}

async function main() {
  if (!existsSync(adapterEntry)) {
    err(`missing ${adapterEntry} — run "npm run build:pi-adapter" first`);
    process.exit(1);
  }
  const schema = await loadAcpSchema();
  const recordAcp = process.argv.includes("--record-acp");
  const names = fixtureNames(process.argv.slice(2).filter((arg) => !arg.startsWith("--")));
  const translateEntry = join(repoRoot, "packages/pi-adapter/dist/translate.js");
  if (!existsSync(translateEntry)) {
    err(`missing ${translateEntry} — run "npm run build:pi-adapter" first`);
    process.exit(1);
  }
  out(`ACP conformance replay (${names.length} fixture${names.length === 1 ? "" : "s"})`);
  out(`  adapter ${adapterEntry}`);
  out(`  schema  ${schema.schemaDir}`);

  // First prove the oracle can fail and that every captured pi record type is
  // classified on purpose; a green replay with a blind validator means nothing.
  // Coverage is a property of the whole captured corpus, not of whichever
  // fixtures this invocation replays.
  const selftest = await runSelfTest({
    schema,
    fixtureNames: fixtureNames([]),
    fixturesDir,
    translateEntry,
  });
  if (selftest.failures.length === 0) {
    out(
      `\nPASS oracle self-test — rejects unknown variants, ${Object.keys(selftest.ignored).length} pi record types ignored on purpose, ${Object.keys(selftest.handled).length} handled by the session`,
    );
  } else {
    err("\nFAIL oracle self-test");
    for (const failure of selftest.failures) err(`  - ${failure}`);
    process.exit(1);
  }

  let failed = 0;
  for (const name of names) {
    let result;
    try {
      result = await Promise.race([
        runFixture(name, schema, recordAcp),
        sleep(SCENARIO_TIMEOUT_MS * 2).then(() => {
          throw new Error(
            `fixture did not complete within ${SCENARIO_TIMEOUT_MS * 2}ms — the adapter stopped answering`,
          );
        }),
      ]);
    } catch (error) {
      failed += 1;
      err(`\nFAIL ${name}\n  run error: ${error?.message ?? String(error)}`);
      continue;
    }
    if (result.failures.length === 0) {
      out(`\nPASS ${name} — ${result.updates.length} ACP updates, ${result.permissionRequests.length} permission request(s)`);
    } else {
      failed += 1;
      err(`\nFAIL ${name}`);
      for (const failure of result.failures) err(`  - ${failure}`);
      err(`  (adapter stderr and replay trace kept in /tmp/obsidian-agent-conformance/${name})`);
    }
  }

  out("");
  if (failed > 0) {
    err(`FAIL — ${failed}/${names.length} fixture(s) did not conform`);
    process.exit(1);
  }
  out(`PASS — ${names.length}/${names.length} fixtures conform`);
}

main().catch((error) => {
  err(`conformance run crashed: ${String(error?.stack ?? error)}`);
  process.exit(1);
});
