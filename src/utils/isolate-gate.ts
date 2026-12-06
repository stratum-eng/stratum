/**
 * Runs memory-heavy work one at a time within an isolate.
 *
 * A Worker isolate serves many requests, queue invocations and `waitUntil`
 * tasks at once, and they all share its 128 MiB. Work that holds a lot in
 * memory while it runs, such as a git clone, can be safe alone and fatal in
 * pairs: the isolate is killed with Error 1102 ("Worker exceeded resource
 * limits"), taking every request in it down, and a queue consumer dies before
 * its `finally` can record anything.
 *
 * A gate makes later callers wait for earlier ones instead. It only orders
 * work inside one isolate; separate isolates have separate memory and need no
 * ordering. A failed task does not block the ones after it.
 */
export interface IsolateGate {
  run<T>(task: () => Promise<T>): Promise<T>;
  /** Tasks running or waiting. For tests and logs. */
  readonly pending: number;
}

export function createIsolateGate(): IsolateGate {
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      pending++;
      const result = tail.then(task);
      // The next task waits for this one to settle either way.
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result.finally(() => {
        pending--;
      });
    },
    get pending() {
      return pending;
    },
  };
}
