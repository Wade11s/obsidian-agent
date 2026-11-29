#!/usr/bin/env node
/**
 * Stands in for `pi` during fixture replay: writes the recorded stdout records
 * back out, and blocks exactly where the recording shows the client wrote to
 * pi's stdin.
 *
 * This is a replay of observed bytes, not a mock of the protocol: every record
 * it writes came from a real `pi --mode rpc --no-session` run
 * (test/fixtures/*.json, produced by test/capture/capture.mjs). What it adds is
 * the ordering constraint — a dialog blocks until the adapter answers, an
 * `abort` cannot be observed before the record that precedes it in reality.
 *
 * If the adapter does not answer a dialog, this process blocks and the harness
 * times out; if it answers with the wrong shape, this process exits non-zero
 * with the mismatch on stderr. Both are failures of the run.
 *
 * Env:
 *   OA_REPLAY_FIXTURE  path to the fixture JSON (required)
 *   OA_REPLAY_PID_FILE file to write this process's pid to (leak check)
 *   OA_REPLAY_TRACE    file to append every stdin line received (diagnostics)
 *   OA_REPLAY_DONE_FILE file written once every step has been replayed
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const fixturePath = process.env.OA_REPLAY_FIXTURE;
if (!fixturePath) {
  process.stderr.write("[fake-pi] OA_REPLAY_FIXTURE is not set\n");
  process.exit(2);
}
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
if (process.env.OA_REPLAY_PID_FILE) writeFileSync(process.env.OA_REPLAY_PID_FILE, String(process.pid));

const LOG = (message) => process.stderr.write(`[fake-pi] ${message}\n`);
const trace = (line) => {
  if (process.env.OA_REPLAY_TRACE) appendFileSync(process.env.OA_REPLAY_TRACE, `${line}\n`);
};

// pi echoes the command's own `id` in its `response` record (docs/rpc.md
// "Correlate commands and responses"), so the recorder's id has to be replaced
// with whatever id this adapter chose. Queue per command type, FIFO, exactly as
// one response answers one command.
const commandIds = new Map();
function takeCommandId(command) {
  const queue = commandIds.get(command);
  if (!queue || queue.length === 0) return undefined;
  return queue.shift();
}

// --- stdin: one JSON record per line, LF-framed (no readline: it splits on U+2028) ---
let stdinBuffer = "";
const waiters = [];
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuffer += chunk;
  let newline;
  while ((newline = stdinBuffer.indexOf("\n")) !== -1) {
    const line = stdinBuffer.slice(0, newline).replace(/\r$/, "");
    stdinBuffer = stdinBuffer.slice(newline + 1);
    if (!line.trim()) continue;
    trace(line);
    try {
      const command = JSON.parse(line);
      if (typeof command.type === "string") {
        const queue = commandIds.get(command.type) ?? [];
        queue.push(command.id);
        commandIds.set(command.type, queue);
      }
    } catch {
      LOG(`unparseable stdin line: ${line}`);
    }
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(line);
    else LOG(`unexpected stdin line with no waiter: ${line}`);
  }
});
const stdinEnded = new Promise((resolve) => process.stdin.on("end", resolve));

function nextLine(timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
      reject(new Error(`timed out after ${timeoutMs}ms waiting for a stdin record`));
    }, timeoutMs);
    const waiter = {
      resolve: (line) => {
        clearTimeout(timer);
        resolve(line);
      },
    };
    waiters.push(waiter);
  });
}

function describe(record) {
  const copy = { ...record };
  delete copy.id;
  return JSON.stringify(copy);
}

function compare(step, actualLine) {
  let actual;
  try {
    actual = JSON.parse(actualLine);
  } catch {
    return `expected ${describe(step.record)}, got unparseable ${actualLine}`;
  }
  const expected = step.record;
  if (expected.type !== actual.type) {
    return `expected type ${expected.type}, got ${actual.type}`;
  }
  if (expected.type === "extension_ui_response") {
    // The dialog id must be echoed exactly: it is the correlation the
    // extension-UI sub-protocol blocks on (docs/rpc-extension-ui.md).
    if (actual.id !== expected.id) {
      return `extension_ui_response id mismatch: expected ${expected.id}, got ${String(actual.id)}`;
    }
    for (const key of ["value", "confirmed", "cancelled"]) {
      if (JSON.stringify(actual[key]) !== JSON.stringify(expected[key])) {
        return `extension_ui_response ${key}: expected ${JSON.stringify(expected[key])}, got ${JSON.stringify(actual[key])}`;
      }
    }
    return null;
  }
  // Command ids are chosen by the sender, so only the payload is compared.
  if (expected.type === "prompt" && actual.message !== expected.message) {
    return `prompt message mismatch: expected ${JSON.stringify(expected.message)}, got ${JSON.stringify(actual.message)}`;
  }
  return null;
}

async function main() {
  const steps = fixture.steps;
  const first = steps[0];
  if (!first || first.kind !== "expect") {
    LOG("fixture does not start with the client's prompt command");
    process.exit(2);
  }

  let index = 0;
  for (; index < steps.length; index += 1) {
    const step = steps[index];
    if (step.kind === "expect") {
      const line = await nextLine();
      const mismatch = compare(step, line);
      if (mismatch) {
        LOG(`step ${index}: ${mismatch}`);
        process.exit(3);
      }
    } else if (step.record.type === "response") {
      const id = takeCommandId(step.record.command);
      process.stdout.write(`${JSON.stringify({ ...step.record, ...(id === undefined ? {} : { id }) })}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(step.record)}\n`);
    }
  }

  if (process.env.OA_REPLAY_DONE_FILE) writeFileSync(process.env.OA_REPLAY_DONE_FILE, "done");

  // Real pi stays alive until its stdin closes (docs/rpc.md "Shutdown").
  await stdinEnded;
  process.exit(0);
}

main().catch((error) => {
  LOG(String(error?.message ?? error));
  process.exit(4);
});
