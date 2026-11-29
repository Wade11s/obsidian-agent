/**
 * Proves the conformance oracle can fail, and that every pi record type the
 * fixtures contain is classified on purpose rather than dropped.
 *
 * Without this, a validator that silently accepts everything and a translator
 * with a `default: return undefined` would both look like a green run. This
 * file is the attempt to make the oracle's teeth observable: it feeds the
 * validator records it must reject, and compares the translator's
 * classification of every captured record type against two explicit lists.
 *
 * Adding support for a new pi event therefore requires editing a list here.
 * That is the point: an addition that forgets the conformance run cannot pass
 * unnoticed.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createAcpValidator } from "./tap.mjs";

/**
 * Record types that must produce no ACP update, and why they are allowed to.
 * Keyed by pi's record `type` exactly as it appears on the wire.
 */
const MUST_BE_IGNORED = {
  agent_start: /opens a pi run/i,
  agent_end: /docs\/json\.md/,
  turn_start: /assistant-turn/i,
  turn_end: /fixtures/i,
  tool_execution_update: /DECISIONS\.md/,
};

/**
 * Record types whose ACP effect is produced by PiSessionTranslator or the
 * session itself, so `translatePiRecord` must not claim them.
 */
const HANDLED_BY_SESSION = {
  message_start: /PiSessionTranslator/,
  message_end: /PiSessionTranslator/,
  message_update: /PiSessionTranslator/,
  tool_execution_start: /PiSessionTranslator/,
  tool_execution_end: /PiSessionTranslator/,
  agent_settled: /PiSession/,
  extension_ui_request: /permission bridge/,
  response: /PiRpcClient/,
};

export async function runSelfTest({ schema, fixtureNames, fixturesDir, translateEntry }) {
  const failures = [];
  const validator = createAcpValidator({ zod: schema.zod, guards: schema.guards });

  const expectViolation = (label, message, kind) => {
    const before = validator.violations.length;
    validator.validateMessage(message);
    const added = validator.violations.slice(before);
    if (added.length === 0) {
      failures.push(`${label}: the validator accepted a record it must reject`);
      return;
    }
    if (kind && !added.some((violation) => violation.kind === kind)) {
      failures.push(
        `${label}: rejected as ${added.map((violation) => violation.kind).join(",")} instead of ${kind}`,
      );
    }
  };

  const validUpdate = (update) => ({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "session-1", update },
  });

  expectViolation(
    "unknown sessionUpdate variant",
    validUpdate({ sessionUpdate: "definitely_not_a_variant", messageId: "m" }),
    "unknown-session-update-variant",
  );
  // ACP's extensible unions legally accept custom statuses and stop reasons
  // (that is what UnknownVariant exists for), so these are caught by the
  // emission contract — what THIS adapter may emit — not by the schema.
  expectViolation(
    "misspelled tool call status",
    validUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "not_a_status" }),
    "emission-contract",
  );
  expectViolation(
    "unknown idle stopReason",
    validUpdate({ sessionUpdate: "state_update", state: "idle", stopReason: "not_a_stop_reason" }),
    "emission-contract",
  );
  expectViolation(
    "diff without changes",
    validUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t", content: [{ type: "diff" }] }),
    "emission-contract",
  );
  expectViolation(
    "diff path that is not absolute",
    validUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      content: [{ type: "diff", changes: [{ operation: "modify", path: "notes.md" }] }],
    }),
    "emission-contract",
  );
  expectViolation(
    "permission request without options",
    {
      jsonrpc: "2.0",
      id: 9,
      method: "session/request_permission",
      params: { sessionId: "s", title: "Allow?" },
    },
    "zod-rejected-permission-request",
  );
  expectViolation(
    "adapter error response",
    { jsonrpc: "2.0", id: 9, error: { code: -32601, message: "Method not found" } },
    "adapter-error-response",
  );

  // And it must accept a valid record, or every fixture would fail for the
  // wrong reason and the rejections above would prove nothing.
  const before = validator.violations.length;
  validator.validateMessage(
    validUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      kind: "edit",
      status: "completed",
      content: [
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/vault/notes.md" }],
          patch: { format: "git_patch", text: "--- notes.md\n+++ notes.md\n@@ -1 +1 @@\n-a\n+b\n" },
        },
      ],
    }),
  );
  if (validator.violations.length !== before) {
    failures.push(
      `a valid tool_call_update with a diff was rejected: ${JSON.stringify(validator.violations.slice(before))}`,
    );
  }

  // --- pi record coverage -------------------------------------------------
  const translate = await import(pathToFileURL(translateEntry).href);
  const types = new Set();
  for (const name of fixtureNames) {
    const fixture = JSON.parse(readFileSync(join(fixturesDir, `${name}.json`), "utf8"));
    for (const step of fixture.steps) {
      if (step.kind === "out") types.add(step.record.type);
    }
  }

  const ignored = {};
  const handled = {};
  for (const type of [...types].sort()) {
    const translation = translate.translatePiRecord({ type });
    if (translation.kind === "unknown") {
      failures.push(`pi record type "${type}" appears in a fixture but the adapter does not classify it`);
    } else if (translation.kind === "ignored") {
      ignored[type] = translation.reason;
    } else if (translation.kind === "handled-elsewhere") {
      handled[type] = translation.reason;
    } else {
      failures.push(`pi record type "${type}" is classified as producing an update by translatePiRecord alone`);
    }
  }

  for (const [type, pattern] of Object.entries(MUST_BE_IGNORED)) {
    if (!(type in ignored)) {
      const why = types.has(type)
        ? `it is classified as ${JSON.stringify(translationKind(translate, type))}`
        : "no captured fixture contains it";
      failures.push(`expected "${type}" to be classified as ignored, but ${why}`);
    } else if (!pattern.test(ignored[type])) {
      failures.push(`the ignore reason for "${type}" does not cite its justification: ${ignored[type]}`);
    }
  }
  for (const [type, pattern] of Object.entries(HANDLED_BY_SESSION)) {
    if (!(type in handled)) {
      const why = types.has(type)
        ? `it is classified as ${JSON.stringify(translationKind(translate, type))}`
        : "no captured fixture contains it";
      failures.push(`expected "${type}" to be classified as handled by the session, but ${why}`);
    } else if (!pattern.test(handled[type])) {
      failures.push(`the handled-elsewhere reason for "${type}" does not say who handles it: ${handled[type]}`);
    }
  }
  const unexpectedIgnored = Object.keys(ignored).filter((type) => !(type in MUST_BE_IGNORED));
  if (unexpectedIgnored.length > 0) {
    failures.push(
      `these record types are silently ignored without an entry in MUST_BE_IGNORED: ${unexpectedIgnored.join(", ")}`,
    );
  }
  const unexpectedHandled = Object.keys(handled).filter((type) => !(type in HANDLED_BY_SESSION));
  if (unexpectedHandled.length > 0) {
    failures.push(
      `these record types are claimed by the session path without an entry in HANDLED_BY_SESSION: ${unexpectedHandled.join(", ")}`,
    );
  }

  const bogus = translate.translatePiRecord({ type: "a_record_type_pi_has_never_emitted" });
  if (bogus.kind !== "unknown") {
    failures.push(`an unknown pi record type was classified as ${bogus.kind}, so new event types cannot fail a run`);
  }

  return { failures, ignored, handled };
}

function translationKind(translate, type) {
  const translation = translate.translatePiRecord({ type });
  return translation.kind;
}
