/**
 * The daemon's process. It owns every agent, worktree and file the app
 * touches, and serves each window over its own MessagePort.
 */
import { DaemonService, UserError, type ClientMessage, type ServerMessage } from "@harness/daemon";
import { ClaudeProvider } from "@harness/provider-claude";
import { acpProviders } from "@harness/provider-acp";
import { CodexProvider } from "@harness/provider-codex";
import type { MessagePortMain } from "electron";

const dataDir = process.env.HARNESS_DATA_DIR;
if (!dataDir) throw new Error("HARNESS_DATA_DIR is not set.");

const service = await DaemonService.start({
  dataDir,
  providers: [new ClaudeProvider(), new CodexProvider(), ...acpProviders()],
});

function attach(port: MessagePortMain): void {
  const send = (message: ServerMessage) => port.postMessage(message);
  const off = service.subscribe((event) => send({ event }));
  port.on("message", ({ data }) => {
    const message = data as ClientMessage;
    if (typeof message?.id !== "number" || typeof message.method !== "string") return;
    service.handle(message.method, message.params).then(
      (result) => send({ id: message.id, result }),
      (error: unknown) => {
        if (!(error instanceof UserError)) console.error(`${message.method} failed:`, error);
        send({
          id: message.id,
          error: {
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof UserError && error.code ? { code: error.code } : {}),
          },
        });
      },
    );
  });
  port.on("close", off);
  port.start();
}

process.parentPort.on("message", (event) => {
  const data = event.data as { type?: string };
  if (data?.type === "connect" && event.ports[0]) attach(event.ports[0]);
  if (data?.type === "shutdown") {
    void service.stop().finally(() => process.exit(0));
  }
});
