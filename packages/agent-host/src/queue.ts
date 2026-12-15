/**
 * A single-consumer async queue. Producers push; one `for await` loop drains.
 * `end()` finishes the stream after buffered items; `fail()` throws after them.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  #waiter: ((result: IteratorResult<T>) => void) | undefined;
  #failWaiter: ((error: unknown) => void) | undefined;
  #ended = false;
  #error: { readonly value: unknown } | undefined;
  #iterating = false;

  get ended(): boolean {
    return this.#ended || this.#error !== undefined;
  }

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.#waiter;
    if (waiter) {
      this.#clearWaiters();
      waiter({ value: item, done: false });
    } else {
      this.#items.push(item);
    }
  }

  end(): void {
    if (this.ended) return;
    this.#ended = true;
    const waiter = this.#waiter;
    if (waiter && this.#items.length === 0) {
      this.#clearWaiters();
      waiter({ value: undefined, done: true });
    }
  }

  fail(error: unknown): void {
    if (this.ended) return;
    this.#error = { value: error };
    const failWaiter = this.#failWaiter;
    if (failWaiter && this.#items.length === 0) {
      this.#clearWaiters();
      failWaiter(error);
    }
  }

  #clearWaiters(): void {
    this.#waiter = undefined;
    this.#failWaiter = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.#iterating) throw new Error("AsyncQueue supports a single consumer");
    this.#iterating = true;
    return {
      next: () => {
        if (this.#items.length > 0) {
          return Promise.resolve({ value: this.#items.shift() as T, done: false });
        }
        if (this.#error) return Promise.reject(this.#error.value);
        if (this.#ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.#waiter = resolve;
          this.#failWaiter = reject;
        });
      },
      return: () => {
        this.#ended = true;
        this.#items.length = 0;
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
