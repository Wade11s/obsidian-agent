#!/usr/bin/env node
/**
 * Formal verification of the plugin's agent-connection lifecycle.
 *
 * Property under check (the project skill `verify-connection-lifecycle` states
 * it in full, with its scope):
 *
 *   The connection manager's observable state always describes the live agent
 *   connection — an agent process that has already been superseded (killed by
 *   a reconnect, or by disconnect) must never change what the manager reports
 *   or what prompt() / ensureSession() do.
 *
 * Why this is not a unit test: the defect class is ordering. Every individual
 * call is correct; the harm needs a specific interleaving of a reconnect with a
 * superseded child's `exit` callback. A test would have to guess that
 * interleaving. This checker enumerates them instead: every schedule of up to
 * MAX_DEPTH operations over the manager's whole public API, with each child's
 * handshake completion and each child's exit callback placed at every point
 * where that event can occur.
 *
 * What is real code and what is not:
 *   - connection-manager.ts is copied byte-for-byte from
 *     packages/plugin/src/acp/ on every run, and its hash is printed and
 *     compared with coverage.json. No model of the lifecycle logic exists
 *     anywhere.
 *   - seam-client.ts replaces the one thing a test would mock anyway: the
 *     connectToAgent() call that spawns the process. It exists so the two racy
 *     events (handshake completion, process exit) can be scheduled exactly.
 *
 * Why no model checker: TLA+/TLC needs a JVM, which this repo and the machines
 * that build it do not have. The state space here is small and its only
 * nondeterminism is those two event timings, so exhaustive schedule
 * enumeration over the real module answers the same question without a
 * hand-written model that could drift from the code.
 *
 * Usage:
 *   node test/formal/connection-lifecycle/verify.mjs [--max-depth N] [--show-all]
 *
 * Exit code is 0 only on a pass.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const SUBJECT_REL = "packages/plugin/src/acp/connection-manager.ts";
const SUBJECT = path.join(REPO, SUBJECT_REL);
const SEAM = path.join(HERE, "seam-client.ts");
const BUILD = path.join(HERE, "dist");
const COVERAGE = path.join(HERE, "coverage.json");

const argv = process.argv.slice(2);
// 6 covers every finding this repo has: deepening to 7 (605,595 schedules, ~12 s)
// adds no new one. Lower it only to make the check faster than it already is.
const MAX_DEPTH = argv.includes("--max-depth")
  ? Number(argv[argv.indexOf("--max-depth") + 1])
  : 6;
const SHOW_ALL = argv.includes("--show-all");
/** Rewrite coverage.json: an assertion that the verification still describes the code. */
const REFRESH_COVERAGE = argv.includes("--refresh-coverage");

function gitCommit() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null; // repo not committed yet, or no git
  }
}

// ---------------------------------------------------------------- build step

function build() {
  rmSync(BUILD, { recursive: true, force: true });
  mkdirSync(path.join(BUILD, "src"), { recursive: true });

  const subjectSource = readFileSync(SUBJECT, "utf8");
  const copiedTo = path.join(BUILD, "src/connection-manager.ts");
  writeFileSync(copiedTo, subjectSource);
  if (readFileSync(copiedTo, "utf8") !== subjectSource) {
    throw new Error("copy of connection-manager.ts does not match its source");
  }
  writeFileSync(path.join(BUILD, "src/client.ts"), readFileSync(SEAM, "utf8"));

  execFileSync(
    path.join(REPO, "node_modules/.bin/tsc"),
    [
      path.join(BUILD, "src/connection-manager.ts"),
      path.join(BUILD, "src/client.ts"),
      "--module", "esnext",
      "--moduleResolution", "bundler",
      "--target", "es2022",
      "--strict",
      "--skipLibCheck",
      "--types", "node",
      "--outDir", path.join(BUILD, "out"),
    ],
    { cwd: REPO, stdio: "pipe", encoding: "utf8" },
  );

  return subjectSource;
}

// ------------------------------------------------------------- the schedules

/**
 * The three configs a user can produce by editing Settings. A and A2 differ in
 * `command` — exactly what settings-tab.ts mutates on every keystroke before
 * calling saveSettings() → connectActiveAgent() → manager.connect(). SAME is
 * byte-identical to A: connecting to it while connected to A must be a no-op.
 */
const CONFIGS = {
  A: { id: "pi", name: "Pi", command: "/opt/obsidian-agent-pi-adapter", args: ["--pi-bin", "pi"] },
  A2: { id: "pi", name: "Pi", command: "/opt/obsidian-agent-pi-adapter-next", args: ["--pi-bin", "pi"] },
  SAME: { id: "pi", name: "Pi", command: "/opt/obsidian-agent-pi-adapter", args: ["--pi-bin", "pi"] },
};

/** Let every pending microtask run. The module under test never uses timers. */
async function flush() {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

const INAPPLICABLE = { inapplicable: true };

/**
 * Replays one schedule against a fresh manager and returns either
 *   { violation }            — the property broke, with the trace that broke it
 *   { inapplicable: true }   — the schedule asked for something not possible
 *   { children, parked }     — it ran clean; this is the state to extend from
 *
 * Everything the checker believes about the expected connection state comes
 * from the actions it issued plus what the seam recorded — never from the
 * manager's private fields.
 */
async function replay(seam, schedule) {
  seam.resetSeam();
  const manager = new seam.AgentConnectionManager();

  const state = { seq: 0, lastIntent: null, lastIntentKey: null, lastIntentVault: null, cachedSession: null };
  const trace = [];

  /**
   * Agent processes the manager could be owning right now: spawned, handshake
   * finished, not exited, not closed. A child still waiting on its handshake is
   * excluded — the manager holds no handle for it yet.
   *
   * The expectation is derived from this, never from the manager's private
   * fields, so it stays agnostic about HOW a correct manager decides which
   * handle wins. Whatever policy it uses, the process it reports must be the
   * process that is alive.
   */
  const liveChildren = () =>
    seam.children.filter((child) => child.installed && !child.exitFired && !child.closed);

  /**
   * The connection state the manager SHOULD report, or `null` when the schedule
   * has left more than one live process and the state is genuinely ambiguous
   * (that ambiguity is a finding in its own right, checked at the end).
   */
  const expected = () => {
    const live = liveChildren();
    if (live.length > 1) return null;
    if (live.length === 0) return { connected: false, child: null };
    return { connected: true, child: live[0] };
  };

  const violation = (rule, message, why) => ({ violation: { rule, message, why, trace: [...trace] } });

  for (const action of schedule) {
    state.seq += 1;
    const step = state.seq;

    switch (action.kind) {
      case "connect": {
        const childCountBefore = seam.children.length;
        const key = action.key;
        // main.ts wraps connect() in try/catch and only logs; mirror that so a
        // rejected connect is a modelled outcome, not a crashed checker.
        const vault = action.vault ?? "/vault";
        void manager.connect(CONFIGS[key], vault).catch(() => undefined);
        await flush();
        const childIndex = seam.children.length > childCountBefore ? seam.children.length - 1 : -1;
        state.lastIntent = "connect";
        state.lastIntentKey = key;
        state.lastIntentVault = vault;
        const described =
          (key === "SAME" ? "same config as the connected agent" : `command=${CONFIGS[key].command}`) +
          (vault === "/vault" ? "" : `, vault=${vault}`);
        trace.push(
          childIndex >= 0
            ? `connect(${described}) → child #${childIndex} spawned, handshake in flight`
            : `connect(${described}) → no new process (configsEqual said the running agent already matches)`,
        );
        break;
      }

      case "install": {
        if (!seam.installSpawn(action.childIndex)) return INAPPLICABLE;
        await flush();
        trace.push(`child #${action.childIndex} handshake completes → connect() installs its handle`);
        break;
      }

      case "exit": {
        const before = expected();
        if (!seam.exitChild(action.childIndex)) return INAPPLICABLE;
        await flush();
        trace.push(`child #${action.childIndex} "exit" callback fires`);
        const superseded = before?.connected === true && before.child.index !== action.childIndex;
        if (superseded && manager.isConnected !== true) {
          return violation(
            "superseded-exit-changes-state",
            `child #${action.childIndex} had already been replaced by child #${before.child.index}, yet its exit callback flipped isConnected to false`,
            "the killed agent's exit callback rewrote the state belonging to the agent that replaced it",
          );
        }
        break;
      }

      case "disconnect": {
        await manager.disconnect();
        state.lastIntent = "disconnect";
        state.cachedSession = null;
        trace.push("disconnect()");
        break;
      }

      case "ensureSession": {
        let result;
        try {
          const sessionId = await manager.ensureSession("/vault");
          result = { ok: true, sessionId };
          state.cachedSession = sessionId;
        } catch (error) {
          result = { ok: false, message: String(error?.message ?? error) };
        }
        const expect = expected();
        trace.push(`ensureSession() → ${result.ok ? result.sessionId : `threw "${result.message}"`}`);
        if (!expect) break; // ambiguous state; reported at the end of the schedule
        if (expect.connected) {
          if (!result.ok) {
            return violation(
              "live-connection-reported-absent",
              `ensureSession() threw "${result.message}" while child #${expect.child.index} was the only live agent process`,
              "the manager reported no agent while a live agent was connected",
            );
          }
          if (!expect.child.sessions.includes(result.sessionId)) {
            return violation(
              "session-from-superseded-child",
              `ensureSession() returned ${result.sessionId}, a session child #${expect.child.index} never created`,
              "a session id from a killed agent was handed back for the agent that replaced it",
            );
          }
        } else if (result.ok) {
          return violation(
            "dead-connection-reported-live",
            `ensureSession() returned ${result.sessionId} although no live agent process exists`,
            "the manager handed out a session while no agent was connected",
          );
        }
        break;
      }

      case "prompt": {
        if (!state.cachedSession) return INAPPLICABLE;
        const sessionId = state.cachedSession;
        const counts = seam.children.map((child) => child.prompts.length);
        let result;
        try {
          const response = await manager.prompt(sessionId, [{ type: "text", text: "hi" }]);
          result = { ok: true, messageId: response?.messageId };
        } catch (error) {
          result = { ok: false, message: String(error?.message ?? error) };
        }
        const expect = expected();
        trace.push(`prompt(${sessionId}) → ${result.ok ? "accepted" : `threw "${result.message}"`}`);
        if (!expect) break; // ambiguous state; reported at the end of the schedule
        if (!result.ok && expect.connected) {
          return violation(
            "live-connection-rejects-prompt",
            `prompt() threw "${result.message}" while child #${expect.child.index} was the only live agent process`,
            "the chat view would show 'Prompt failed: Error: No agent connected.' with a live agent running",
          );
        }
        if (result.ok) {
          const receiver = seam.children.findIndex((child, i) => child.prompts.length > counts[i]);
          if (!expect.connected || receiver !== expect.child.index) {
            return violation(
              "prompt-routed-to-wrong-child",
              `prompt() reached child #${receiver} while child #${expect.child?.index} was the only live agent process`,
              "a prompt was routed to a process the plugin no longer owns",
            );
          }
        }
        break;
      }

      default:
        throw new Error(`unknown action ${action.kind}`);
    }

    // The ownership-truth invariant, checked after every action.
    const expect = expected();
    if (expect && manager.isConnected !== expect.connected) {
      return violation(
        "isConnected-disagrees-with-reality",
        expect.connected
          ? `isConnected is false while child #${expect.child.index} is the only live agent process`
          : "isConnected is true while no live agent process exists",
        expect.connected
          ? "the chat view would show 'Connection failed: Error: No agent connected.' with a live agent running"
          : "the manager claimed a connection whose process it had already killed or lost",
      );
    }
  }

  // End-of-schedule checks: they need the dust to settle, so they run only once
  // every spawned child's handshake has finished or failed.
  const parked = seam.children.filter((child) => seam.isParked(child.index));
  const live = liveChildren();
  const settled = parked.length === 0;

  if (settled && live.length > 1) {
    return violation(
      "two-agent-processes-alive",
      `${live.length} agent processes are alive at once (children ${live.map((c) => `#${c.index}`).join(", ")}); the plugin can own only one, so at least one is a process nothing will ever kill`,
      "every connect() spawns its own agent process; a spawn that loses the race is orphaned and keeps running after the plugin is done with it",
    );
  }

  if (settled && state.lastIntent === "disconnect" && live.length > 0) {
    return violation(
      "disconnect-leaves-process-alive",
      `disconnect() was the last thing asked of the manager, yet child ${live.map((c) => `#${c.index}`).join(", ")} is still running`,
      "unloading the plugin (or removing the active agent) left an agent process behind that nothing will kill",
    );
  }

  // The C2 regression (ADR 0002): editing the active agent's command rewrote the
  // process config but kept the old child running, so the edit silently had no
  // effect. Once everything has settled, the one live process must be the one
  // the last connect() asked for.
  if (settled && state.lastIntent === "connect" && live.length === 1) {
    const requested = CONFIGS[state.lastIntentKey];
    const owner = live[0];
    if (state.lastIntentVault !== owner.vaultPath) {
      return violation(
        "connected-to-wrong-vault",
        `the last connect() asked for vault=${state.lastIntentVault}, but the connected agent is child #${owner.index} spawned for vault=${owner.vaultPath}`,
        "the vault is the agent's working directory when the config sets no cwd; keeping the old process means the agent still works in the previous vault",
      );
    }
    const matches =
      owner.config.command === requested.command &&
      owner.config.args.join(" ") === requested.args.join(" ");
    if (!matches) {
      return violation(
        "connected-to-wrong-agent-config",
        `the last connect() asked for command=${requested.command}, but the agent that is connected is child #${owner.index} (command=${owner.config.command})`,
        "an edit to the active agent's command/args had no effect: the old agent process kept serving the chat",
      );
    }
  }

  return {
    children: seam.children.map((child) => ({
      index: child.index,
      installed: child.installed,
      exitFired: child.exitFired,
      closed: child.closed,
    })),
    parked: parked.map((child) => child.index),
  };
}

// ------------------------------------------------------------ search driver

const BASE_ACTIONS = [
  { kind: "connect", key: "A" },
  { kind: "connect", key: "A2" },
  { kind: "connect", key: "SAME" },
  // Same config, different vault: connectToAgent() falls back to vaultPath for
  // cwd when config.cwd is unset, so this must reconnect too (ADR 0003, M8).
  { kind: "connect", key: "SAME", vault: "/other-vault" },
  { kind: "disconnect" },
  { kind: "ensureSession" },
  { kind: "prompt" },
];

const label = (action) =>
  action.kind === "connect"
    ? `connect:${action.key}${action.vault ? `@${action.vault}` : ""}`
    : `${action.kind}:${action.childIndex ?? ""}`;

async function search(seam) {
  const findings = new Map(); // rule -> shortest violating trace
  let replays = 0;

  const consider = (trace) => {
    const { rule } = trace;
    const previous = findings.get(rule);
    if (!previous || trace.trace.length < previous.trace.length) findings.set(rule, trace);
  };

  async function visit(schedule) {
    replays += 1;
    const result = await replay(seam, schedule);
    if (result.violation) {
      consider(result.violation);
      return;
    }
    if (result.inapplicable) return;
    if (schedule.length >= MAX_DEPTH) return;

    const last = schedule[schedule.length - 1];
    const next = [...BASE_ACTIONS];
    for (const index of result.parked) next.push({ kind: "install", childIndex: index });
    for (const child of result.children) {
      if (!child.exitFired) next.push({ kind: "exit", childIndex: child.index });
    }

    for (const action of next) {
      if (last) {
        // Repeating a no-op action cannot reach a state the shorter schedule
        // did not already reach.
        if (last.kind === "disconnect" && action.kind === "disconnect") continue;
        if (last.kind === "ensureSession" && action.kind === "ensureSession") continue;
        if (last.kind === "connect" && action.kind === "connect" && last.key === action.key) continue;
      }
      await visit([...schedule, action]);
    }
  }

  for (const action of BASE_ACTIONS) await visit([action]);
  return { findings, replays };
}

// -------------------------------------------------------------------- report

const PROMISE_OF = {
  "superseded-exit-changes-state":
    "An agent process that was already replaced (or killed by disconnect) must never change the manager's state.",
  "isConnected-disagrees-with-reality":
    "isConnected must equal the truth: is the agent the plugin connected to still alive?",
  "live-connection-reported-absent":
    "While an agent is connected, ensureSession() must hand out that agent's session.",
  "live-connection-rejects-prompt": "While an agent is connected, prompt() must reach it.",
  "session-from-superseded-child":
    "A session id must never outlive the agent process that created it.",
  "dead-connection-reported-live": "With nothing connected, no session may be handed out.",
  "prompt-routed-to-wrong-child":
    "A prompt must never be routed to an agent process the manager no longer owns.",
  "two-agent-processes-alive":
    "At most one agent process may be alive: the plugin can only own one, and the rest are leaks.",
  "disconnect-leaves-process-alive":
    "After disconnect(), no agent process the plugin spawned may still be running.",
  "connected-to-wrong-agent-config":
    "The agent the manager is connected to must be the one the last connect() asked for.",
};

// Most-reachable first, so the default two-finding report leads with the
// failures a user actually hits rather than the shortest trace.
const RULE_PRIORITY = [
  "superseded-exit-changes-state",
  "isConnected-disagrees-with-reality",
  "live-connection-rejects-prompt",
  "live-connection-reported-absent",
  "connected-to-wrong-agent-config",
  "session-from-superseded-child",
  "dead-connection-reported-live",
  "prompt-routed-to-wrong-child",
  "disconnect-leaves-process-alive",
  "two-agent-processes-alive",
];

function printFinding(finding) {
  console.log(`  [${finding.rule}]`);
  console.log(`  Promise broken: ${PROMISE_OF[finding.rule] ?? "(see message)"}`);
  console.log(`  What happens:   ${finding.message}`);
  console.log(`  Why it matters: ${finding.why}`);
  console.log(`  Shortest schedule that breaks it (${finding.trace.length} steps):`);
  finding.trace.forEach((line, i) => console.log(`    ${i + 1}. ${line}`));
}

async function main() {
  const subjectSource = build();
  const subjectSha256 = createHash("sha256").update(subjectSource).digest("hex");
  const seam = await import(pathToFileURL(path.join(BUILD, "out/client.js")).href);
  const managerModule = await import(
    pathToFileURL(path.join(BUILD, "out/connection-manager.js")).href
  );

  let recorded = null;
  try {
    recorded = JSON.parse(readFileSync(COVERAGE, "utf8"));
  } catch {
    recorded = null;
  }

  console.log("connection-lifecycle verification");
  console.log(`  subject  ${SUBJECT_REL}`);
  console.log(`  sha256   ${subjectSha256}`);
  if (recorded?.subjectSha256 && recorded.subjectSha256 !== subjectSha256) {
    console.log(
      `  WARNING  the subject changed since this verification was last confirmed\n` +
        `           (recorded ${recorded.subjectSha256}). Re-read\n` +
        `           .agents/skills/verify-connection-lifecycle/SKILL.md before trusting a pass:\n` +
        `           a new field or method on the manager may not be covered by these schedules.`,
    );
  }
  console.log(`  scope    every schedule of up to ${MAX_DEPTH} operations over connect / disconnect /`);
  console.log("           ensureSession / prompt, with each child's handshake completion and each");
  console.log("           child's exit callback placed at every point where that event can occur");
  console.log("");

  const started = Date.now();
  const { findings, replays } = await search({ ...seam, AgentConnectionManager: managerModule.AgentConnectionManager });
  const elapsed = Date.now() - started;

  if (!recorded || REFRESH_COVERAGE) {
    writeFileSync(
      COVERAGE,
      `${JSON.stringify(
        {
          subject: SUBJECT_REL,
          subjectSha256,
          gitCommit: gitCommit(),
          maxDepth: MAX_DEPTH,
          confirmed: new Date().toISOString(),
          findingsAtConfirmation: findings.size,
        },
        null,
        2,
      )}\n`,
    );
  }

  console.log(`  ${replays} schedules replayed in ${elapsed} ms`);
  console.log("");

  if (findings.size === 0) {
    console.log("PASS — no schedule of the searched length breaks the property.");
    return 0;
  }

  const ordered = [...findings.entries()].sort(
    (a, b) => RULE_PRIORITY.indexOf(a[0]) - RULE_PRIORITY.indexOf(b[0]) || a[1].trace.length - b[1].trace.length,
  );
  console.log(`FAIL — ${ordered.length} finding${ordered.length === 1 ? "" : "s"} in the current code.`);
  const shown = SHOW_ALL ? ordered : ordered.slice(0, 2);
  for (const [, finding] of shown) {
    console.log("");
    printFinding(finding);
  }
  if (shown.length < ordered.length) {
    console.log("");
    console.log(`  (${ordered.length - shown.length} more finding(s); --show-all prints every one)`);
  }
  console.log("");
  console.log("Each line of a schedule is one call the plugin makes, or one process event");
  console.log("arriving. The manager module is the real source, unmodified — these are not");
  console.log("modelling artefacts.");
  return 1;
}

process.exit(await main());
