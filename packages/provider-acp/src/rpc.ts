import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

import { killGroup, TextTail } from "@harness/agent-host";

export type JsonRpcId = string | number;

export class AcpRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export class AcpClosedError extends Error {}

interface Pending {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout | undefined;
}

export interface IncomingRequest {
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params: unknown;
}

/**
 * JSON-RPC 2.0 over an agent's stdio, one message per line, as the Agent
 * Client Protocol specifies. Requests go both ways: the agent asks Harness
 * for permission the same way Harness asks it for a turn.
 */
export class AcpConnection {
  readonly #pending = new Map<JsonRpcId, Pending>();
  readonly #notificationListeners = new Set<(method: string, params: unknown) => void>();
  readonly #stderr = new TextTail();
  #requestHandler: ((request: IncomingRequest) => Promise<unknown>) | undefined;
  #nextId = 1;
  #closed: AcpClosedError | undefined;
  readonly closed: Promise<AcpClosedError>;

  constructor(
    private readonly child: ChildProcess,
    private readonly label: string,
  ) {
    let resolveClosed: (error: AcpClosedError) => void = () => {};
    this.closed = new Promise((resolve) => (resolveClosed = resolve));
    createInterface({ input: child.stdout!, crlfDelay: Infinity }).on("line", (line) => this.#receive(line));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => this.#stderr.append(chunk));
    child.once("error", (error) => this.#close(`${label} could not start: ${error.message}`, resolveClosed));
    child.once("exit", (code, signal) =>
      this.#close(signal ? `${label} exited after ${signal}.` : `${label} exited with code ${code ?? "unknown"}.`, resolveClosed),
    );
  }

  /** The tail of the agent's stderr, for logs. May hold private text: never show it verbatim. */
  get diagnostics(): string {
    return this.#stderr.text;
  }

  get isClosed(): boolean {
    return this.#closed !== undefined;
  }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }

  /** Answers requests from the agent. Unhandled methods get "method not found". */
  onRequest(handler: (request: IncomingRequest) => Promise<unknown>): void {
    this.#requestHandler = handler;
  }

  request<R = unknown>(method: string, params: unknown, options: { readonly timeoutMs?: number } = {}): Promise<R> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#nextId++;
    return new Promise<R>((resolve, reject) => {
      const timer =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.#pending.delete(id);
              reject(new AcpRpcError(method, -32000, `${this.label} didn't answer ${method} in ${Math.round(options.timeoutMs! / 1000)} s.`));
            }, options.timeoutMs);
      this.#pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
      this.#write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.#write({ jsonrpc: "2.0", method, params });
  }

  async close(): Promise<void> {
    if (!this.#closed) await killGroup(this.child);
    await this.closed;
  }

  #write(message: unknown): void {
    if (this.#closed || !this.child.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #receive(line: string): void {
    if (line.trim() === "") return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // Agents sometimes log to stdout; that isn't protocol.
    }
    const id = message.id;
    const hasId = typeof id === "string" || typeof id === "number";
    if (hasId && typeof message.method === "string") {
      void this.#answer({ id, method: message.method, params: message.params });
    } else if (hasId) {
      const pending = this.#pending.get(id);
      if (!pending) return;
      this.#pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      const error = message.error as { code?: number; message?: string; data?: unknown } | undefined;
      if (error) pending.reject(new AcpRpcError(pending.method, error.code ?? -32603, error.message ?? "unknown error", error.data));
      else pending.resolve(message.result);
    } else if (typeof message.method === "string") {
      for (const listener of this.#notificationListeners) listener(message.method, message.params);
    }
  }

  async #answer(request: IncomingRequest): Promise<void> {
    if (!this.#requestHandler) {
      this.#write({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `Method not found: ${request.method}` } });
      return;
    }
    try {
      const result = await this.#requestHandler(request);
      this.#write({ jsonrpc: "2.0", id: request.id, result: result ?? null });
    } catch (error) {
      const code = error instanceof AcpRpcError ? error.code : -32603;
      this.#write({ jsonrpc: "2.0", id: request.id, error: { code, message: (error as Error).message } });
    }
  }

  #close(detail: string, resolve: (error: AcpClosedError) => void): void {
    if (this.#closed) return;
    this.#closed = new AcpClosedError(detail);
    for (const pending of this.#pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(this.#closed);
    }
    this.#pending.clear();
    resolve(this.#closed);
  }
}
