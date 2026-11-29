/**
 * What each captured transcript must produce on the ACP side.
 *
 * These are assertions about protocol behaviour, not snapshots: the recorded
 * pi transcript is fixed, so the ACP consequences are fixed too, but a test
 * that compared whole JSON blobs would fail on an unrelated field and tell us
 * nothing about whether the user's approve/deny reached pi.
 *
 * Every check returns an array of failure strings; empty means the fixture
 * satisfied its contract.
 */

const path = (vaultPath, relative) => `${vaultPath}/${relative}`;

function toolCallUpdates(updates) {
  return updates.filter((update) => update.sessionUpdate === "tool_call_update");
}

function forTool(updates, toolCallId) {
  return toolCallUpdates(updates).filter((update) => update.toolCallId === toolCallId);
}

function diffContents(updates) {
  const found = [];
  for (const update of toolCallUpdates(updates)) {
    for (const item of update.content ?? []) {
      if (item?.type === "diff") found.push({ toolCallId: update.toolCallId, diff: item });
    }
  }
  return found;
}

function identifiers(updates) {
  // A tool call id is only knowable from the records themselves; pi's ids are
  // the `toolCallId` values in the fixture's tool_execution_* records.
  return [...new Set(toolCallUpdates(updates).map((update) => update.toolCallId))];
}

function fixtureToolCallIds(fixture) {
  const ids = [];
  for (const step of fixture.steps) {
    if (step.kind !== "out") continue;
    const record = step.record;
    if (record.type === "tool_execution_start") ids.push(record.toolCallId);
  }
  return ids;
}

function checkCommon(context) {
  const failures = [];
  const { updates, fixture } = context;

  const echoedUser = updates.filter((update) => update.sessionUpdate === "user_message");
  if (echoedUser.length !== 1) {
    failures.push(`expected exactly 1 user_message echo, got ${echoedUser.length}`);
  } else if (echoedUser[0].messageId !== context.promptMessageId) {
    failures.push(
      `user_message messageId ${String(echoedUser[0].messageId)} does not match the session/prompt response ${String(context.promptMessageId)}`,
    );
  }

  const idle = updates.filter((update) => update.sessionUpdate === "state_update" && update.state === "idle");
  if (idle.length === 0) failures.push("no idle state_update was emitted");

  const toolIds = identifiers(updates);
  const recordedIds = fixtureToolCallIds(fixture);
  for (const id of recordedIds) {
    if (!toolIds.includes(id)) failures.push(`no ACP tool_call_update for pi toolCallId ${id}`);
  }
  return failures;
}

export const EXPECTATIONS = {
  "prompt-settle": (context) => {
    const failures = checkCommon(context);
    const text = context.updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => (update.content?.type === "text" ? update.content.text : ""))
      .join("");
    if (text !== "PONG") failures.push(`streamed text was ${JSON.stringify(text)}, expected "PONG"`);
    if (context.permissionRequests.length !== 0) {
      failures.push(`expected no permission requests, got ${context.permissionRequests.length}`);
    }
    if (identifiers(context.updates).length !== 0) failures.push("unexpected tool_call_update in a text-only turn");
    return failures;
  },

  "write-allow": (context) => {
    const failures = checkCommon(context);
    const { updates, permissionRequests } = context;

    if (permissionRequests.length !== 1) {
      failures.push(`expected exactly 1 permission request, got ${permissionRequests.length}`);
      return failures;
    }
    const request = permissionRequests[0];
    const allow = request.params.options.find((option) => option.kind === "allow_once");
    const reject = request.params.options.find((option) => option.kind === "reject_once");
    if (!allow) failures.push("permission options carry no allow_once option");
    if (!reject) failures.push("permission options carry no reject_once option");
    if (request.response?.outcome?.outcome !== "selected") {
      failures.push(`request was answered ${JSON.stringify(request.response?.outcome)}, expected selected`);
    } else if (request.response.outcome.optionId !== allow?.optionId) {
      failures.push("the approved optionId is not the allow_once option that was offered");
    }

    const toolCallId = fixtureToolCallIds(context.fixture)[0];
    const callUpdates = forTool(updates, toolCallId);
    if (!callUpdates.some((update) => update.status === "pending")) {
      failures.push("tool call never reported status pending");
    }
    const finalStatus = callUpdates.filter((update) => update.status).at(-1)?.status;
    if (finalStatus !== "completed") failures.push(`final tool call status was ${String(finalStatus)}, expected completed`);

    const diffs = diffContents(updates);
    if (diffs.length === 0) {
      failures.push("no diff content was reported for the write tool call");
    } else {
      const diff = diffs[0].diff;
      if (diff.changes?.[0]?.operation !== "add") {
        failures.push(`diff change operation was ${String(diff.changes?.[0]?.operation)}, expected add`);
      }
      if (diff.changes?.[0]?.path !== path(context.vaultPath, "note.md")) {
        failures.push(`diff path was ${String(diff.changes?.[0]?.path)}, expected ${path(context.vaultPath, "note.md")}`);
      }
      // DECISIONS.md 2026-11-29 #2: a write reports changes[] with no patch
      // text, because pi's write result carries no diff. This asserts the
      // decision instead of the absent data, so a future change that starts
      // synthesising a patch has to update the decision too.
      if (diff.patch != null) {
        failures.push(`write reported patch text ${JSON.stringify(diff.patch).slice(0, 120)}, but DECISIONS 2026-11-29 #2 chose changes-only`);
      }
    }
    return failures;
  },

  "edit-allow": (context) => {
    const failures = checkCommon(context);
    const { updates, permissionRequests } = context;

    if (permissionRequests.length !== 1) {
      failures.push(`expected exactly 1 permission request, got ${permissionRequests.length}`);
    } else if (permissionRequests[0].response?.outcome?.outcome !== "selected") {
      failures.push("the approve answer did not reach the adapter as a selected outcome");
    }

    const toolCallId = fixtureToolCallIds(context.fixture).at(-1);
    const callUpdates = forTool(updates, toolCallId);
    const finalStatus = callUpdates.filter((update) => update.status).at(-1)?.status;
    if (finalStatus !== "completed") failures.push(`final tool call status was ${String(finalStatus)}, expected completed`);

    const diffs = diffContents(updates);
    const editDiff = diffs.find((entry) => entry.toolCallId === toolCallId);
    if (!editDiff) {
      failures.push("no diff content was reported for the edit tool call");
      return failures;
    }
    const change = editDiff.diff.changes?.[0];
    if (change?.operation !== "modify") {
      failures.push(`diff change operation was ${String(change?.operation)}, expected modify`);
    }
    if (change?.path !== path(context.vaultPath, "notes.md")) {
      failures.push(`diff path was ${String(change?.path)}, expected ${path(context.vaultPath, "notes.md")}`);
    }
    const patch = editDiff.diff.patch?.text ?? "";
    if (!patch.includes("-beta") || !patch.includes("+gamma")) {
      failures.push(`diff patch text does not carry the edit: ${JSON.stringify(patch).slice(0, 200)}`);
    }
    return failures;
  },

  "edit-deny": (context) => {
    const failures = checkCommon(context);
    const { updates, permissionRequests } = context;

    if (permissionRequests.length !== 1) {
      failures.push(`expected exactly 1 permission request, got ${permissionRequests.length}`);
      return failures;
    }
    const outcome = permissionRequests[0].response?.outcome;
    if (outcome?.outcome !== "selected") {
      failures.push(`deny was answered ${JSON.stringify(outcome)}, expected a selected reject option`);
    } else {
      const offered = permissionRequests[0].params.options.find((option) => option.optionId === outcome.optionId);
      if (offered?.kind !== "reject_once") {
        failures.push(`denied with option kind ${String(offered?.kind)}, expected reject_once`);
      }
    }

    const toolCallId = fixtureToolCallIds(context.fixture).at(-1);
    const callUpdates = forTool(updates, toolCallId);
    const statuses = callUpdates.filter((update) => update.status).map((update) => update.status);
    if (!statuses.includes("cancelled")) {
      failures.push(`tool call statuses were ${JSON.stringify(statuses)}, expected a cancelled status`);
    }
    if (statuses.includes("completed")) failures.push("a denied tool call was reported as completed");
    if (diffContents(updates).some((entry) => entry.toolCallId === toolCallId)) {
      failures.push("a denied tool call reported diff content, which would claim the file changed");
    }
    return failures;
  },

  "abort-stream": (context) => {
    const failures = checkCommon(context);
    const idle = context.updates.filter(
      (update) => update.sessionUpdate === "state_update" && update.state === "idle",
    );
    const cancelled = idle.filter((update) => update.stopReason === "cancelled");
    if (cancelled.length !== 1) {
      failures.push(`expected exactly 1 idle update with stopReason cancelled, got ${cancelled.length}`);
    }
    const text = context.updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => (update.content?.type === "text" ? update.content.text : ""))
      .join("");
    if (text.length === 0) failures.push("no text was streamed before the cancel");
    if (context.permissionRequests.length !== 0) failures.push("cancel fixture sent a permission request");
    return failures;
  },
};
