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

const require = createRequire(import.meta.url);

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

/** Every known-variant guard the SDK generates for `SessionUpdate`. */
function sessionUpdateGuards(guards) {
  return Object.entries(guards.SessionUpdate)
    .filter(([name, value]) => name.startsWith("is") && typeof value === "function")
    .map(([name, fn]) => [name, fn]);
}

/**
 * Reads JSONL off the adapter's stdout, validates it, and passes every byte on
 * unchanged so the real ACP client still receives it.
 */
export function createAcpTap({ zod, guards, onRecord }) {
  const updateGuards = sessionUpdateGuards(guards);
  const violations = [];
  const records = [];
  let buffer = "";
  let pending = "";

  const fail = (kind, detail, raw) => {
    violations.push({ kind, detail, raw });
  };

  const validateLine = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      fail("unparseable-line", String(error), line);
      return null;
    }
    if (message?.jsonrpc !== "2.0") {
      fail("missing-jsonrpc-envelope", "expected jsonrpc:'2.0'", line);
    }

    const isResponse = message.method === undefined;
    if (isResponse) {
      if (message.error) {
        fail("adapter-error-response", JSON.stringify(message.error), line);
      }
      records.push({ direction: "response", message });
      onRecord?.({ direction: "response", message });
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
    } else if (message.method === "session/request_permission") {
      const parsed = zod.zRequestPermissionRequest.safeParse(message.params);
      if (!parsed.success) fail("zod-rejected-permission-request", formatIssues(parsed.error), line);
      if (message.id === undefined) fail("permission-request-without-id", "", line);
    } else {
      fail("unexpected-adapter-method", String(message.method), line);
    }

    records.push({ direction: "inbound", message });
    onRecord?.({ direction: "inbound", message });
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
