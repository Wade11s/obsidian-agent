#!/usr/bin/env node
/**
 * Capture live `pi --mode rpc --no-session` ground truth into replayable
 * fixtures.
 *
 * Why a capture step at all: every shape this adapter translates was guessed
 * from a `.d.ts` first and had to be corrected against a real transcript. A
 * fixture is the observation, so the replay conformance run
 * (`npm run verify:acp-conformance`) can be re-run without a model, a provider,
 * or this capture step.
 *
 * What a fixture is: the exact JSONL records the real pi wrote to stdout, with
 * the exact records the driver wrote to pi's stdin interleaved at the point the
 * driver wrote them. Nothing is synthesized; `steps` is the transcript plus the
 * ordering the interleaving implies.
 *
 * Usage:
 *   node test/capture/capture.mjs                # all scenarios
 *   node test/capture/capture.mjs edit-allow     # one scenario
 *
 * Requires: `pi` on PATH, provider auth, network. Writes
 * test/fixtures/<scenario>.json and a scratch vault under the OS temp dir.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../..");
const fixturesDir = join(repoRoot, "test/fixtures");
const gateExtension = join(here, "extensions/permission-gate.ts");
/** Shared by capture and replay so the fixture's absolute paths stay exact. */
export const FIXTURE_VAULT_ROOT = "/tmp/obsidian-agent-fixtures";

/** Pinned so a regenerated fixture differs only where pi's behaviour differs. */
const MODEL = "magpie/mistral/deepseek-v4-1-flash-1017";
const PI_ARGS = [
  "--mode", "rpc",
  "--no-session",
  "--no-extensions",
  "--no-mcp",
  // Keep this machine's personal pi configuration (context files, skills,
  // prompt templates) out of the system prompt: it is not protocol, it is not
  // reproducible, and it would be captured into the fixture.
  "--no-context-files",
  "--no-skills",
  "--no-prompt-templates",
  "-e", gateExtension,
  "--model", MODEL,
  "--thinking", "off",
];

/**
 * `dialog: "allow"` answers every select with its first option, `"deny"` with
 * its second. `abortAfterFirstTextDelta` sends `abort` the moment the first
 * text delta arrives, which is the only mid-generation moment the driver can
 * recognise without guessing at pi's internals.
 */
const SCENARIOS = [
  {
    name: "prompt-settle",
    description: "Plain prompt. Streamed text deltas, then agent_settled (aborted:false).",
    seed: {},
    prompt: "Reply with exactly: PONG",
  },
  {
    name: "write-allow",
    description:
      "Prompt causes a write tool call. Permission select answered Allow; tool_execution_end carries no diff details for write.",
    seed: {},
    prompt:
      "Create the file note.md in the current working directory with exactly the content 'hello from pi'. Use the write tool. Then reply DONE.",
    dialog: "allow",
  },
  {
    name: "edit-allow",
    description:
      "Prompt causes an edit tool call. Permission select answered Allow; tool_execution_end.result.details carries diff and patch.",
    seed: { "notes.md": "alpha\nbeta\n" },
    prompt:
      "Use the edit tool on notes.md: replace the exact text 'beta' with 'gamma'. Then reply DONE.",
    dialog: "allow",
  },
  {
    name: "edit-deny",
    description:
      "Same edit, permission select answered Block. The tool does not execute; tool_execution_end reports the block.",
    seed: { "notes.md": "alpha\nbeta\n" },
    prompt:
      "Use the edit tool on notes.md: replace the exact text 'beta' with 'gamma'. Then reply DONE.",
    dialog: "deny",
  },
  {
    name: "abort-stream",
    description:
      "`abort` sent as soon as the first text delta arrives; captures the abort response, the aborted message_end and agent_settled(aborted:true).",
    seed: {},
    prompt: "Write a 200 word story about a lighthouse keeper.",
    abortAfterFirstTextDelta: true,
  },
];

function log(message) {
  process.stderr.write(`[capture] ${message}\n`);
}

function replaceAll(text, needle, replacement) {
  return needle ? text.split(needle).join(replacement) : text;
}

function normalizeRecord(record, replacements) {
  let line = JSON.stringify(record);
  for (const [from, to] of replacements) line = replaceAll(line, from, to);
  return JSON.parse(line);
}

async function captureScenario(scenario) {
  // A fixed path, not a fresh temp dir: the transcript is replayed into the
  // adapter against a vault with this exact absolute path, so the fixture can
  // stay byte-accurate (a streamed tool-argument delta can split the path
  // across records, which no string replacement can repair).
  const vault = join(FIXTURE_VAULT_ROOT, scenario.name);
  rmSync(vault, { recursive: true, force: true });
  mkdirSync(vault, { recursive: true });
  const vaultReal = realpathSync(vault);
  for (const [rel, content] of Object.entries(scenario.seed ?? {})) {
    const path = join(vault, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }

  const steps = [];
  const child = spawn("pi", PI_ARGS, {
    cwd: vault,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });

  let stderrText = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrText += chunk;
  });

  const write = (record) => {
    steps.push({ kind: "expect", from: "client", record });
    child.stdin.write(`${JSON.stringify(record)}\n`);
  };

  let aborted = false;
  let settled = false;
  // A `prompt` response never arrives for a prompt that never reaches pi.
  // The exit promise is registered before the first write so an immediate
  // crash is observed rather than unhandled.
  let closed = false;
  const finish = (reason) => {
    if (closed) return;
    closed = true;
    log(`${scenario.name}: ${reason}`);
    child.stdin.end();
  };

  const decoder = new StringDecoder("utf8");
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const raw = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (!line) continue;
      const record = JSON.parse(line);
      steps.push({ kind: "out", record });

      if (record.type === "extension_ui_request") {
        if (record.method === "select") {
          const value = scenario.dialog === "deny" ? record.options?.[1] : record.options?.[0];
          write({ type: "extension_ui_response", id: record.id, value });
        } else if (record.method === "confirm") {
          write({ type: "extension_ui_response", id: record.id, confirmed: scenario.dialog !== "deny" });
        } else {
          throw new Error(`${scenario.name}: unhandled dialog method ${String(record.method)}`);
        }
      }

      if (
        scenario.abortAfterFirstTextDelta &&
        !aborted &&
        record.type === "message_update" &&
        record.assistantMessageEvent?.type === "text_delta"
      ) {
        aborted = true;
        write({ type: "abort", id: "abort-1" });
      }

      if (record.type === "agent_settled") {
        settled = true;
        finish(`agent_settled aborted=${String(record.aborted)}`);
      }
    }
  });

  const exit = new Promise((resolve) => child.on("exit", resolve));
  const timeout = setTimeout(() => {
    if (!closed) {
      log(`${scenario.name}: TIMEOUT — killing`);
      child.kill("SIGKILL");
    }
  }, 180_000);

  write({ id: "prompt-1", type: "prompt", message: scenario.prompt });
  await exit;
  clearTimeout(timeout);
  child.stdin.end();

  if (stderrText.trim()) {
    writeFileSync(join(vault, "stderr.log"), stderrText);
    log(`${scenario.name}: pi stderr (${stderrText.length} bytes) saved in the scratch vault`);
  }

  const replacements = [];
  const fixture = {
    name: scenario.name,
    description: scenario.description,
    capturedWith: {
      piVersion: readPiVersion(),
      model: MODEL,
      args: PI_ARGS.map((arg) => replacements.reduce((acc, [from, to]) => replaceAll(acc, from, to), arg)),
      date: new Date().toISOString().slice(0, 10),
    },
    vault: { path: vaultReal, seed: scenario.seed ?? {} },
    dialog: scenario.dialog ?? null,
    steps: steps.map((step) => ({
      ...step,
      record: normalizeRecord(step.record, replacements),
    })),
  };

  if (!settled) throw new Error(`${scenario.name}: never settled; see ${vault}/stderr.log`);
  writeFileSync(join(fixturesDir, `${scenario.name}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
  log(`${scenario.name}: wrote ${steps.length} steps (${vault})`);
  return { fixture, vault };
}

function readPiVersion() {
  try {
    return execFileSync("pi", ["--version"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function main() {
  const only = process.argv.slice(2);
  const selected = only.length > 0 ? SCENARIOS.filter((s) => only.includes(s.name)) : SCENARIOS;
  if (selected.length === 0) throw new Error(`No scenario matches ${only.join(", ")}`);
  mkdirSync(fixturesDir, { recursive: true });

  const summary = [];
  for (const scenario of selected) {
    const { fixture } = await captureScenario(scenario);
    summary.push({
      name: fixture.name,
      steps: fixture.steps.length,
      out: fixture.steps.filter((s) => s.kind === "out").length,
      in: fixture.steps.filter((s) => s.kind === "expect").length,
      recordTypes: [...new Set(fixture.steps.filter((s) => s.kind === "out").map((s) => s.record.type))].sort(),
    });
  }

  for (const row of summary) {
    log(
      `${row.name}: ${row.out} out / ${row.in} in — ${row.recordTypes.join(", ")}`,
    );
  }
}

main().catch((error) => {
  log(`FAILED: ${String(error?.stack ?? error)}`);
  process.exit(1);
});

// Scratch vaults are intentionally left on disk: they hold pi's stderr log when
// a capture fails, which is the only diagnostic that explains why.
