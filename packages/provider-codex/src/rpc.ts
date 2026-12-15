import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

import { killGroup, TextTail } from "@harness/agent-host";

import type { ClientRequest } from "./generated/ClientRequest.ts";
import type { RequestId } from "./generated/RequestId.ts";
import type { ServerNotification } from "./generated/ServerNotification.ts";
import type { ServerRequest } from "./generated/ServerRequest.ts";

export type ClientMethod = ClientRequest["method"];
export type ParamsOf<M extends ClientMethod> = Extract<ClientRequest, { method: M }>["params"];

/**
 * Notifications as Codex sends them. Newer Codex releases add methods this
 * build doesn't know, so the method is an open string: unknown ones are ignored.
 */
export type Notification = ServerNotification | { readonly method: string; readonly params?: unknown };
export type ServerRequestMessage = ServerRequest | { readonly method: string; readonly id: RequestId; readonly params?: unknown };

export class RpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`${method}: ${message}`);
  }
}

export class RpcClosedError extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

interface Pending {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout | undefined;
}

type RequestHandler = (request: ServerRequestMessage) => Promise<unknown>;

/**
 * JSON-RPC over a child's stdio, as `codex app-server` speaks it: one JSON
 * object per line, without the `jsonrpc` field.
 */
export class RpcConnection {
  readonly #pending = new Map<RequestId, Pending>();
  readonly #notificationListeners = new Set<(notification: Notification) => void>();
  readonly #stderr = new TextTail();
  #requestHandler: RequestHandler | undefined;
  #tap: ((direction: "in" | "out", message: unknown) => void) | undefined;
  #nextId = 1;
  #closed: RpcClosedError | undefined;
  readonly closed: Promise<RpcClosedError>;

  constructor(private readonly child: ChildProcess) {
    let resolveClosed: (error: RpcClosedError) => void = () => {};
    this.closed = new Promise((resolve) => (resolveClosed = resolve));
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    lines.on("line", (line) => this.#receive(line));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => this.#stderr.append(chunk));
    child.once("error", (error) => this.#close(`Codex could not start: ${error.message}`, resolveClosed));
    child.once("exit", (code, signal) =>
      this.#close(
        signal ? `Codex exited after ${signal}.` : `Codex exited with code ${code ?? "unknown"}.`,
        resolveClosed,
      ),
    );
  }

  /** The tail of Codex's stderr, for logs. May hold private text: never show it verbatim. */
  get diagnostics(): string {
    return this.#stderr.text;
  }

  get isClosed(): boolean {
    return this.#closed !== undefined;
  }

  onNotification(listener: (notification: Notification) => void): () => void {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }

  /** Sees every frame in both directions, for recording fixtures. */
  tap(listener: (direction: "in" | "out", message: unknown) => void): void {
    this.#tap = listener;
  }

  /** Handles requests Codex sends to Harness, such as approvals. One handler. */
  onRequest(handler: RequestHandler): void {
    this.#requestHandler = handler;
  }

  request<M extends ClientMethod, R = unknown>(
    method: M,
    params: ParamsOf<M>,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<R> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#nextId++;
    return new Promise<R>((resolve, reject) => {
      const timer =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.#pending.delete(id);
              reject(new RpcError(method, -32000, `no answer after ${options.timeoutMs} ms`));
            }, options.timeoutMs);
      this.#pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
      this.#write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.#write(params === undefined ? { method } : { method, params });
  }

  async close(): Promise<void> {
    if (!this.#closed) await killGroup(this.child);
    await this.closed;
  }

  #write(message: unknown): void {
    if (this.#closed || !this.child.stdin?.writable) return;
    this.#tap?.("out", message);
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #receive(line: string): void {
    if (line.trim() === "") return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // Not protocol output.
    }
    this.#tap?.("in", message);
    const hasId = typeof message.id === "string" || typeof message.id === "number";
    if (hasId && typeof message.method === "string") {
      void this.#answer(message as unknown as ServerRequestMessage);
    } else if (hasId) {
      const pending = this.#pending.get(message.id as RequestId);
      if (!pending) return;
      this.#pending.delete(message.id as RequestId);
      if (pending.timer) clearTimeout(pending.timer);
      if (typeof message.error === "object" && message.error !== null) {
        const error = message.error as { code?: number; message?: string; data?: unknown };
        pending.reject(new RpcError(pending.method, error.code ?? -32000, error.message ?? "request failed", error.data));
      } else {
        pending.resolve(message.result);
      }
    } else if (typeof message.method === "string") {
      for (const listener of this.#notificationListeners) listener(message as unknown as Notification);
    }
  }

  async #answer(request: ServerRequestMessage): Promise<void> {
    if (!this.#requestHandler) {
      this.#write({ id: request.id, error: { code: -32601, message: `Harness does not handle ${request.method}.` } });
      return;
    }
    try {
      const result = await this.#requestHandler(request);
      this.#write({ id: request.id, result });
    } catch (error) {
      this.#write({
        id: request.id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  #close(detail: string, resolveClosed: (error: RpcClosedError) => void): void {
    if (this.#closed) return;
    this.#closed = new RpcClosedError(detail);
    for (const pending of this.#pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(this.#closed);
    }
    this.#pending.clear();
    resolveClosed(this.#closed);
  }
}
