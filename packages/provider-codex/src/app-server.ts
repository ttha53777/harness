import { spawnGroup } from "@harness/agent-host";

import type { InitializeResponse } from "./generated/InitializeResponse.ts";
import { RpcConnection } from "./rpc.ts";

export interface AppServerOptions {
  /** The user's own `codex`. */
  readonly binaryPath: string;
  readonly env: Record<string, string>;
  readonly cwd?: string;
  readonly clientVersion?: string;
}

export interface AppServer {
  readonly rpc: RpcConnection;
  readonly info: InitializeResponse;
}

/** Starts `codex app-server` in its own process group and completes the handshake. */
export async function startAppServer(options: AppServerOptions): Promise<AppServer> {
  const child = spawnGroup(options.binaryPath, ["app-server"], {
    env: options.env,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  });
  const rpc = new RpcConnection(child);
  try {
    const info = await rpc.request<"initialize", InitializeResponse>(
      "initialize",
      {
        clientInfo: { name: "harness", title: "Harness", version: options.clientVersion ?? "0.0.0" },
        capabilities: null,
      },
      { timeoutMs: 30_000 },
    );
    rpc.notify("initialized");
    return { rpc, info };
  } catch (error) {
    await rpc.close();
    throw error;
  }
}
