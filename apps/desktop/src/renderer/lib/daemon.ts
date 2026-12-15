import type { ClientMessage, DaemonEvent, Method, Params, Result, ServerMessage } from "@harness/daemon";

export class DaemonError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

/**
 * The renderer's only way to do anything: requests and events over a
 * MessagePort straight to the daemon process.
 */
class DaemonClient {
  #port: MessagePort | undefined;
  #next = 1;
  readonly #pending = new Map<number, Pending>();
  readonly #queue: ClientMessage[] = [];
  readonly #listeners = new Set<(event: DaemonEvent) => void>();
  readonly #connectListeners = new Set<() => void>();
  #started = false;

  connect(): void {
    if (this.#started) return;
    this.#started = true;
    window.addEventListener("message", (event) => {
      if (event.source !== window) return;
      if (event.data === "harness:daemon-port" && event.ports[0]) this.#attach(event.ports[0]);
      if (event.data === "harness:daemon-restarted") {
        this.#detach(new DaemonError("Harness restarted its background process. Try again."));
        window.harness.connect();
      }
    });
    window.harness.connect();
  }

  get connected(): boolean {
    return this.#port !== undefined;
  }

  onConnect(listener: () => void): () => void {
    this.#connectListeners.add(listener);
    return () => this.#connectListeners.delete(listener);
  }

  on(listener: (event: DaemonEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  request<M extends Method>(method: M, ...args: Params<M> extends Record<string, never> ? [] : [Params<M>]): Promise<Result<M>> {
    const id = this.#next++;
    const message: ClientMessage = { id, method, params: args[0] ?? {} };
    return new Promise<Result<M>>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      if (this.#port) this.#port.postMessage(message);
      else this.#queue.push(message);
    });
  }

  #attach(port: MessagePort): void {
    this.#port?.close();
    this.#port = port;
    port.onmessage = (event: MessageEvent<ServerMessage>) => this.#receive(event.data);
    port.start();
    for (const message of this.#queue.splice(0)) port.postMessage(message);
    for (const listener of this.#connectListeners) listener();
  }

  #detach(error: Error): void {
    this.#port?.close();
    this.#port = undefined;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }

  #receive(message: ServerMessage): void {
    if ("event" in message) {
      for (const listener of this.#listeners) listener(message.event);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if ("error" in message) pending.reject(new DaemonError(message.error.message, message.error.code));
    else pending.resolve(message.result);
  }
}

export const daemon = new DaemonClient();
