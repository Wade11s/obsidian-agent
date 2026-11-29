#!/usr/bin/env node
/**
 * Replays a recorded ACP transcript as if it were the agent, so the plugin's
 * own client can be exercised without a model or a real adapter.
 *
 * The recording is produced by `node test/conformance/verify.mjs --record-acp`,
 * which drives the real adapter with a real ACP client and records both stdio
 * directions in the order they were observed:
 *
 *   { kind: "expect", line: "<client -> agent JSON>" }
 *   { kind: "out",    line: "<agent -> client JSON>" }
 *
 * On replay this process waits for each expected client record, checks it, and
 * writes the agent records back. Response ids are rewritten to the id of the
 * request they answer, because ids belong to the sender: the recording's client
 * was the conformance harness, and the replayer's client is the plugin.
 *
 * Env:
 *   OA_ACP_FIXTURE    path to the ACP recording (required)
 *   OA_ACP_PID_FILE   file to write this process's pid to
 *   OA_ACP_DONE_FILE  file written once every step has been replayed
 */
import { readFileSync, writeFileSync } from "node:fs";

const fixturePath = process.env.OA_ACP_FIXTURE;
if (!fixturePath) {
  process.stderr.write("[fake-acp-agent] OA_ACP_FIXTURE is not set\n");
  process.exit(2);
}
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
if (process.env.OA_ACP_PID_FILE) writeFileSync(process.env.OA_ACP_PID_FILE, String(process.pid));

const LOG = (message) => process.stderr.write(`[fake-acp-agent] ${message}\n`);

let buffer = "";
const waiters = [];
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).replace(/\r$/, "");
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(line);
    else LOG(`unexpected client record with no waiter: ${line}`);
  }
});
const stdinEnded = new Promise((resolve) => process.stdin.on("end", resolve));

function nextLine(timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
      reject(new Error(`timed out after ${timeoutMs}ms waiting for a client record`));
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

/** Ids of client requests, FIFO per method, so responses answer the right one. */
const requestIds = new Map();
function takeRequestId(method) {
  const queue = requestIds.get(method);
  if (!queue || queue.length === 0) return undefined;
  return queue.shift();
}

/**
 * The recording's client ids belong to the conformance harness. Remember which
 * method each recorded id named, so an `out` response can be re-addressed to the
 * replaying client's own id for that method.
 */
const methodByRecordedRequestId = new Map();
for (const step of fixture.steps) {
  if (step.kind !== "expect") continue;
  let record;
  try {
    record = JSON.parse(step.line);
  } catch {
    continue;
  }
  if (record.method && typeof record.id !== "undefined") {
    methodByRecordedRequestId.set(record.id, record.method);
  }
}

function describe(record) {
  const copy = { ...record };
  delete copy.id;
  return JSON.stringify(copy).slice(0, 300);
}

function compare(step, actualLine) {
  const expected = JSON.parse(step.line);
  let actual;
  try {
    actual = JSON.parse(actualLine);
  } catch {
    return `expected ${describe(expected)}, got unparseable ${actualLine}`;
  }
  if (expected.method !== actual.method) {
    return `expected method ${String(expected.method)}, got ${String(actual.method)}`;
  }
  if (expected.method === "session/prompt") {
    const want = JSON.stringify(expected.params?.prompt);
    const got = JSON.stringify(actual.params?.prompt);
    if (want !== got) return `prompt params differ: expected ${want}, got ${got}`;
  }
  if (expected.method === "session/close") {
    if (expected.params?.sessionId !== actual.params?.sessionId) {
      return `session/close sessionId differs: expected ${String(expected.params?.sessionId)}, got ${String(actual.params?.sessionId)}`;
    }
  }
  if (expected.result !== undefined && expected.method === undefined) {
    if (expected.result.outcome?.outcome !== actual.result?.outcome?.outcome) {
      return `permission outcome differs: expected ${JSON.stringify(expected.result)}, got ${JSON.stringify(actual.result)}`;
    }
  }
  return null;
}

async function main() {
  for (const step of fixture.steps) {
    if (step.kind === "expect") {
      const line = await nextLine();
      const mismatch = compare(step, line);
      if (mismatch) {
        LOG(mismatch);
        process.exit(3);
      }
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof record.id !== "undefined") {
        const queue = requestIds.get(record.method) ?? [];
        queue.push(record.id);
        requestIds.set(record.method, queue);
      }
      continue;
    }

    const record = JSON.parse(step.line);
    if (record.method === undefined && typeof record.id !== "undefined") {
      // A response to a client request: answer with that request's own id.
      const method = methodByRecordedRequestId.get(record.id);
      const id = method === undefined ? undefined : takeRequestId(method);
      if (typeof id !== "undefined") record.id = id;
    }
    process.stdout.write(`${JSON.stringify(record)}\n`);
  }

  if (process.env.OA_ACP_DONE_FILE) writeFileSync(process.env.OA_ACP_DONE_FILE, "done");
  await stdinEnded;
  process.exit(0);
}

main().catch((error) => {
  LOG(String(error?.message ?? error));
  process.exit(4);
});
