/**
 * Capture/scenario extension: gate file-mutating tools behind a dialog.
 *
 * Pi does not ask for approval before a tool call on its own (docs/security.md:
 * "it does not ask for approval before every tool call"). The permission
 * channel exists for extensions, and the adapter's `session/request_permission`
 * bridge has nothing to bridge unless something asks a dialog. This extension
 * is the smallest thing that asks: it turns every `write`/`edit` tool call into
 * `ctx.ui.select(...)`, which RPC mode forwards to the client as
 * `extension_ui_request` and blocks on (docs/rpc-extension-ui.md).
 *
 * Not part of the shipped plugin or adapter — it is scenario scaffolding for
 * `npm run capture:fixtures` and the replay conformance run.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return undefined;

    // `hasUI` is true in RPC mode because the dialog methods work through the
    // extension_ui_request sub-protocol (docs/rpc-extension-ui.md).
    if (!ctx.hasUI) return { block: true, reason: "permission-gate: no UI" };

    const target = typeof event.input.path === "string" ? event.input.path : "(unknown path)";
    const choice = await ctx.ui.select(`Allow ${event.toolName} of ${target}?`, ["Allow", "Block"]);
    if (choice !== "Allow") return { block: true, reason: "Blocked by user" };
    return undefined;
  });
}
