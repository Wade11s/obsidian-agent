#!/usr/bin/env node
/**
 * Entry point for the Pi ACP adapter.
 *
 * The Obsidian plugin spawns THIS process as if it were an ACP v2 agent
 * talking ACP over stdio. Internally, each ACP session spawns its own
 * `pi --mode rpc --no-session` child and translates between the two protocols
 * (see session.ts, translate.ts, pi-rpc-client.ts).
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

  app.onRequest(acp.methods.agent.initialize, async () => {
    return {
      protocolVersion: 2,
      info: { name: "obsidian-agent-pi-adapter", title: "Pi (via obsidian-agent)", version: "0.0.1" },
      capabilities: {
        session: {
          // Text prompts are the only prompt content this adapter forwards to
          // pi (`promptBlocksToPiMessage`); no image/audio/resource capability
          // is advertised because none is translated.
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
        void connection.client
          .notify(acp.methods.client.session.update, {
            sessionId: session.sessionId,
            update,
          })
          .catch((error: unknown) => {
            process.stderr.write(`[pi-adapter] failed to send session/update: ${String(error)}\n`);
          });
      },
      requestPermission: (request) =>
        // `connection.client` is the connection-level AgentContext (bindings.d.ts
        // "AgentConnection.client: Context for calling client-side ACP methods").
        // A per-request ctx would be scoped to whichever request happened to be
        // in flight when pi opened a dialog.
        connection.client.request(acp.methods.client.session.requestPermission, request),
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
    // Resolves when pi accepted the prompt; the turn's end is reported as an
    // idle `state_update` (ACP's PromptResponse only carries the inserted
    // user-message id — see types.gen.d.ts PromptResponse).
    const messageId = await session.prompt(params);
    return { messageId } satisfies acp.PromptResponse;
  });

  app.onRequest(acp.methods.agent.session.close, async (ctx) => {
    const params = ctx.params as acp.CloseSessionRequest;
    const session = sessions.get(params.sessionId);
    if (!session) {
      // ACP asks agents to treat an unknown session as success for close
      // (bindings.d.ts ClientContext.request: closing is idempotent).
      return {} satisfies acp.CloseSessionResponse;
    }
    sessions.delete(params.sessionId);
    await session.close();
    return {} satisfies acp.CloseSessionResponse;
  });

  // `session/cancel` is a NOTIFICATION, not a request (see
  // AgentNotificationHandlersByMethod in the SDK's bindings.d.ts) — the
  // client does not wait for a response, and the agent reports the actual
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
  const connection = app.connect(stream);

  // The plugin went away (or unloaded). Nothing can ever arrive for these
  // sessions again, so stop each pi child; leaving them behind is the leak this
  // adapter exists to avoid.
  void connection.closed.then(() => stopAll("connection closed"));

  let stopping = false;
  const stopAll = async (why: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    process.stderr.write(`[pi-adapter] ${why}: stopping ${sessions.size} session(s)\n`);
    await Promise.all([...sessions.values()].map((session) => session.close().catch(() => undefined)));
    sessions.clear();
    process.exit(0);
  };

  process.on("SIGTERM", () => void stopAll("SIGTERM"));
  process.on("SIGINT", () => void stopAll("SIGINT"));
}

main().catch((error: unknown) => {
  process.stderr.write(`[pi-adapter] fatal: ${String(error)}\n`);
  process.exit(1);
});
