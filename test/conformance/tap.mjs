/**
 * The acceptance oracle's schema layer.
 *
 * Two checks, both from the installed SDK, not from our reading of a `.d.ts`:
 *
 * 1. `schema/zod.gen.js` (the SDK's generated wire schema) must accept the
 *    record. It is deliberately permissive about unions — protocol extensions
 *    and custom `_`-prefixed variants are allowed — so on its own it will
 *    accept a record whose discriminant the SDK does not know.
 * 2. Therefore every `session/update` must also match exactly one of the
 *    SDK's generated `SessionUpdate.isX(...)` guards in `schema/guards.gen.js`.
 *    Those guards AND the payload with a literal discriminant, so an unknown
 *    or misspelled `sessionUpdate`/`state`/`stopReason` tag fails here even
 *    though zod alone tolerates it.
 *
 * A record that fails either check is reported as a violation and the run
 * fails. This file never rewrites or filters records: the validator sees the
 * bytes the adapter actually wrote.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { Transform } from "node:stream";
import { isAbsolute } from "node:path";

const require = createRequire(import.meta.url);

/**
 * What THIS adapter is allowed to emit, which is deliberately narrower than
 * what ACP permits.
 *
 * ACP's extensible unions accept custom tags and custom `string` values for
 * statuses and stop reasons by design (that is what `UnknownVariant` is for), so
 * the generated schema cannot catch a misspelled status — it is a legal custom
 * variant there. The oracle's job for this repository is the smaller claim: the
 * adapter never emits a variant, status, kind, or stop reason outside this set
 * without someone editing this list on purpose.
 */
const EMITTABLE_SESSION_UPDATES = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "user_message",
  "state_update",
  "tool_call_update",
]);
const EMITTABLE_STATES = new Set(["running", "idle"]);
const EMITTABLE_STOP_REASONS = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
  "error",
]);
const EMITTABLE_TOOL_STATUSES = new Set(["pending", "in_progress", "completed", "failed", "cancelled"]);
const EMITTABLE_TOOL_KINDS = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

/** Checks the emission contract above; returns human-readable reasons. */
export function emissionContractViolations(update) {
  const problems = [];
  const tag = update?.sessionUpdate;
  if (!EMITTABLE_SESSION_UPDATES.has(tag)) {
    problems.push(`sessionUpdate ${JSON.stringify(tag)} is not in this adapter's emission set`);
    return problems;
  }

  if (tag === "state_update") {
    if (!EMITTABLE_STATES.has(update.state)) {
      problems.push(`state ${JSON.stringify(update.state)} is not one this adapter emits`);
    }
    if (update.state === "idle" && update.stopReason != null && !EMITTABLE_STOP_REASONS.has(update.stopReason)) {
      problems.push(`stopReason ${JSON.stringify(update.stopReason)} is not one this adapter emits`);
    }
  }

  if (tag === "tool_call_update") {
    if (update.status != null && !EMITTABLE_TOOL_STATUSES.has(update.status)) {
      problems.push(`tool status ${JSON.stringify(update.status)} is not one this adapter emits`);
    }
    if (update.kind != null && !EMITTABLE_TOOL_KINDS.has(update.kind)) {
      problems.push(`tool kind ${JSON.stringify(update.kind)} is not one this adapter emits`);
    }
    for (const item of update.content ?? []) {
      if (item?.type !== "diff") continue;
      const changes = item.changes ?? [];
      if (changes.length === 0) {
        problems.push("a diff content item has no changes[]");
        continue;
      }
      for (const change of changes) {
        if (typeof change?.path !== "string" || !isAbsolute(change.path)) {
          problems.push(`diff change path ${JSON.stringify(change?.path)} is not absolute`);
        }
      }
      if (item.patch != null) {
        if (item.patch.format !== "git_patch") {
          problems.push(`diff patch format ${JSON.stringify(item.patch.format)} is not git_patch`);
        }
        if (typeof item.patch.text !== "string" || item.patch.text.length === 0) {
          problems.push("diff patch text is empty");
        }
      }
    }
  }
  return problems;
}

export async function loadAcpSchema() {
  const entry = require.resolve("@agentclientprotocol/sdk/experimental/v2");
  let dir = dirname(entry);
  let schemaDir = null;
  for (let i = 0; i < 8; i += 1) {
    const candidate = join(dir, "schema");
    if (existsSync(join(candidate, "zod.gen.js"))) {
      schemaDir = candidate;
      break;
    }
    dir = dirname(dir);
  }
  if (!schemaDir) throw new Error("Could not locate @agentclientprotocol/sdk/v2/schema next to " + entry);
  const zod = await import(pathToFileURL(join(schemaDir, "zod.gen.js")).href);
  const guards = await import(pathToFileURL(join(schemaDir, "guards.gen.js")).href);
  return { schemaDir, zod, guards };
}

/**
 * Every known-variant guard the SDK generates for `SessionUpdate`.
 *
 * `isCustom` is excluded on purpose: it is true exactly when the discriminant is
 * *not* a known variant, which is the condition this validator exists to catch.
 */
function sessionUpdateGuards(guards) {
  return Object.entries(guards.SessionUpdate)
    .filter(([name, value]) => name.startsWith("is") && name !== "isCustom" && typeof value === "function")
    .map(([name, fn]) => [name, fn]);
}

/**
 * The validator itself, usable without a stream so the oracle's own teeth can
 * be tested (`test/conformance/selftest.mjs`).
 */
export function createAcpValidator({ zod, guards }) {
  const updateGuards = sessionUpdateGuards(guards);
  const violations = [];

  const fail = (kind, detail, raw) => {
    violations.push({ kind, detail, raw });
  };

  const validateMessage = (message, line = JSON.stringify(message)) => {
    if (message?.jsonrpc !== "2.0") {
      fail("missing-jsonrpc-envelope", "expected jsonrpc:'2.0'", line);
    }

    const isResponse = message.method === undefined;
    if (isResponse) {
      if (message.error) {
        fail("adapter-error-response", JSON.stringify(message.error), line);
      }
      return message;
    }

    if (message.method === "session/update") {
      const parsed = zod.zUpdateSessionNotification.safeParse(message.params);
      if (!parsed.success) {
        fail("zod-rejected-session-update", formatIssues(parsed.error), line);
      }
      const update = message.params?.update;
      const matched = updateGuards.filter(([, fn]) => {
        try {
          return fn(update);
        } catch {
          return false;
        }
      });
      if (matched.length === 0) {
        fail(
          "unknown-session-update-variant",
          `sessionUpdate=${JSON.stringify(update?.sessionUpdate)} matches no generated guard`,
          line,
        );
      } else if (matched.length > 1) {
        fail("ambiguous-session-update-variant", matched.map(([name]) => name).join(","), line);
      }
      for (const problem of emissionContractViolations(update)) {
        fail("emission-contract", problem, line);
      }
    } else if (message.method === "session/request_permission") {
      const parsed = zod.zRequestPermissionRequest.safeParse(message.params);
      if (!parsed.success) fail("zod-rejected-permission-request", formatIssues(parsed.error), line);
      if (message.id === undefined) fail("permission-request-without-id", "", line);
    } else {
      fail("unexpected-adapter-method", String(message.method), line);
    }

    return message;
  };

  return { validateMessage, violations };
}

/**
 * Reads JSONL off the adapter's stdout, validates it, and passes every byte on
 * unchanged so the real ACP client still receives it.
 */
export function createAcpTap({ zod, guards, onRecord }) {
  const validator = createAcpValidator({ zod, guards });
  const violations = validator.violations;
  const records = [];
  let buffer = "";
  let pending = "";

  const validateLine = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      violations.push({ kind: "unparseable-line", detail: String(error), raw: line });
      return null;
    }
    validator.validateMessage(message, line);
    records.push({ direction: message.method === undefined ? "response" : "inbound", message });
    onRecord?.({ direction: message.method === undefined ? "response" : "inbound", message });
    return message;
  };

  const transform = new Transform({
    transform(chunk, _encoding, callback) {
      const text = pending + chunk.toString("utf8");
      let start = 0;
      for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
        const line = text.slice(start, newline);
        start = newline + 1;
        if (line.trim()) validateLine(line.endsWith("\r") ? line.slice(0, -1) : line);
      }
      pending = text.slice(start);
      buffer += chunk.toString("utf8");
      callback(null, chunk);
    },
    flush(callback) {
      if (pending.trim()) validateLine(pending);
      pending = "";
      callback();
    },
  });

  return { transform, violations, records, buffer: () => buffer };
}

/** Validate a response payload against a named generated schema. */
export function assertResponse(zod, schemaName, result) {
  const schema = zod[schemaName];
  if (!schema) return { ok: false, detail: `no generated schema named ${schemaName}` };
  const parsed = schema.safeParse(result);
  return parsed.success
    ? { ok: true }
    : { ok: false, detail: `${schemaName}: ${formatIssues(parsed.error)}` };
}

function formatIssues(error) {
  const issues = error?.issues ?? error?.errors ?? [];
  if (!Array.isArray(issues) || issues.length === 0) return String(error);
  return issues
    .map((issue) => `${(issue.path ?? []).join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}
