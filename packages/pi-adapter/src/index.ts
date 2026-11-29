#!/usr/bin/env node
/**
 * Entry point for the Pi ACP adapter.
 *
 * The Obsidian plugin spawns THIS process as if it were an ACP v2 agent
 * talking ACP over stdio. Internally, each ACP session spawns its own
 * `pi --mode rpc --no-session` child and translates between the two
 * protocols (see session.ts, translate.ts, pi-rpc-client.ts).
 *
 * Usage: obsidian-agent-pi-adapter [--pi-bin <path>] [-- <extra pi args>]
 */
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { PiSession } from "./session.js";

function parseArgs(argv: string[]): { piBin: string; piArgs: string[] } {
  let piBin = "pi";
  const piArgs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--pi-bin" && argv[i + 1]) {
      piBin = argv[++i] as string;
    } else if (arg === "--") {
      piArgs.push(...argv.slice(i + 1));
      break;
    }
  }
  return { piBin, piArgs };
}

async function main(): Promise<void> {
  const { piBin, piArgs } = parseArgs(process.argv.slice(2));

  const app = acp.agent({});
  const sessions = new Map<string, PiSession>();

  app.onRequest(acp.methods.agent.initialize, async (ctx) => {
    // TODO: verify `ctx.params` is the right accessor for `InitializeRequest`
    // (assumed by symmetry with the client-side context shape) against
    // dist/v2/stable/bindings.d.ts lines ~603-635 before first real run.
    return {
      protocolVersion: 2,
      info: { name: "obsidian-agent-pi-adapter", title: "Pi (via obsidian-agent)", version: "0.0.1" },
      capabilities: {
        session: {
          prompt: {},
        },
      },
    } satisfies acp.InitializeResponse;
  });

  app.onRequest(acp.methods.agent.session.new, async (ctx) => {
    const params = ctx.params as acp.NewSessionRequest;
    const session = new PiSession({
      piBin,
      piArgs,
      cwd: params.cwd,
      onUpdate: (update) => {
        // TODO: verify `ctx.client` is the AgentContext for notifying back
        // to the client (assumed by symmetry with ClientHandlerContext's
        // `agent: ClientContext` field) against bindings.d.ts lines 603-622.
        void ctx.client
          .notify(acp.methods.client.session.update, {
            sessionId: session.sessionId,
            update,
          })
          .catch((error: unknown) => {
            process.stderr.write(`[pi-adapter] failed to send session/update: ${String(error)}\n`);
          });
      },
    });
    sessions.set(session.sessionId, session);
    return { sessionId: session.sessionId } satisfies acp.NewSessionResponse;
  });

  app.onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const params = ctx.params as acp.PromptRequest;
    const session = sessions.get(params.sessionId);
    if (!session) {
      throw Object.assign(new Error(`Unknown session: ${params.sessionId}`), { code: -32602 });
    }
    const messageId = await session.prompt(params);
    return { messageId } satisfies acp.PromptResponse;
  });

  // `session/cancel` is a NOTIFICATION, not a request (see
  // AgentNotificationHandlersByMethod in the SDK's bindings.d.ts) — the
  // Client does not wait for a response, and the Agent reports the actual
  // cancellation outcome asynchronously via `session/update`.
  app.onNotification(acp.methods.agent.session.cancel, async (ctx) => {
    const params = ctx.params as acp.CancelSessionNotification;
    const session = sessions.get(params.sessionId);
    if (session) await session.cancel();
  });

  // Bridge this process's own stdio into the ACP stream. Pi's RPC child
  // gets its OWN separate stdio per session (see pi-rpc-client.ts) — this
  // stream is only ever the ACP side, talking to the Obsidian plugin.
  const stream = acp.ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  );
  app.connect(stream);

  process.on("SIGTERM", () => {
    for (const session of sessions.values()) session.kill();
    process.exit(0);
  });
}

main().catch((error: unknown) => {
  process.stderr.write(`[pi-adapter] fatal: ${String(error)}\n`);
  process.exit(1);
});
