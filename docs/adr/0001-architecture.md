# ADR 0001: Monorepo with an agent-agnostic plugin and a dedicated Pi adapter

## Status
Accepted (skeleton in progress).

## Context
We are building an Obsidian plugin that drives an AI coding/chat agent from
inside Obsidian, using the Agent Client Protocol v2 (Preview) as the wire
protocol. The explicit goals, confirmed by the user:

1. Compatible with any agent that implements ACP v2, with **Pi** as the
   first integration target.
2. Both a sidebar chat panel and inline editor interaction.
3. The plugin spawns the agent as a local subprocess over stdio.
4. Full feature scope: sessions, streaming messages, plans, tool calls
   (incl. diffs), terminal output, permission requests, cancellation,
   usage/cost — not just a minimal chat loop.

Investigation found that Pi (`@earendil-works/pi-coding-agent`) does **not**
implement ACP. It has its own RPC protocol (`pi --mode rpc --no-session`,
JSONL over stdio: `prompt`/`steer`/`abort`/`get_state`/... commands and
`message_update`/`agent_settled`/... events — see that package's
`docs/rpc.md` and `docs/rpc-commands.md`).

## Decision
Split the system into three packages:

- `packages/plugin` — the Obsidian plugin. Contains an ACP v2 **Client**
  (`@agentclientprotocol/sdk/experimental/v2`, the `client()` builder) that
  spawns a configured command over stdio and speaks only ACP. It has no
  knowledge of Pi or any other backend's internals.
- `packages/pi-adapter` — a standalone process that is, from the plugin's
  point of view, "just another ACP v2 agent" (built with the `agent()`
  builder). Internally it spawns Pi's own RPC subprocess per ACP session
  and translates between the two protocols.
- `packages/shared` — types shared by the above two (settings shapes,
  process-spawn config) that live outside the ACP schema itself.

Adding a second backend that does not natively speak ACP means writing
another adapter package in this same shape. A backend that already speaks
ACP v2 natively needs no adapter at all — the plugin can spawn it directly.

## Consequences
- One extra process hop (plugin → pi-adapter → pi) for the Pi backend
  specifically. Native-ACP backends avoid this hop entirely.
- The adapter is the only place that needs updating when Pi's RPC protocol
  changes; the plugin's ACP client code does not change per backend.
- Protocol version pinning: both packages must use the same SDK entrypoint
  (`@agentclientprotocol/sdk/experimental/v2`, the stable v2 preview
  feature set — not `/unstable`) per the SDK's own compatibility rules.

## Open follow-ups
- Several ACP v2 non-chunk update shapes (`StateUpdate` variants,
  `AgentMessage`/`UserMessage`/`AgentThought`, `ToolCallContent`) still need
  field-level verification against the installed SDK's
  `dist/v2/schema/types.gen.d.ts` — flagged inline in `translate.ts`.
- `AgentHandlerContext`/`ClientHandlerContext` field names used in
  `pi-adapter/src/index.ts` (`ctx.params`, `ctx.client`) are inferred by
  symmetry and not yet confirmed against `bindings.d.ts` lines ~603-670.
- Permission-request UI, tool-call/terminal rendering, plan display, and
  the vault-scoped MCP file-access bridge are stubbed in the plugin and
  need real implementations before "full feature scope" is met.
