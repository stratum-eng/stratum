/**
 * Durable Object state for tests: an in-memory key-value store, and a
 * `blockConcurrencyWhile` that runs one callback at a time, as the runtime
 * holds every other event until the one in flight finishes. Enough for the
 * landing leases and the merge barrier (SI-300); not the SQL API.
 */
export function makeDoState(): { ctx: DurableObjectState; store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage: {
      get: async (k: string) => store.get(k),
      put: async (k: string, v: unknown) => {
        store.set(k, v);
      },
      delete: async (k: string | string[]) => {
        for (const key of Array.isArray(k) ? k : [k]) store.delete(key);
      },
      list: async ({ prefix }: { prefix: string }) =>
        new Map([...store].filter(([key]) => key.startsWith(prefix))),
    },
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => {
      const run = chain.then(fn);
      chain = run.catch(() => {});
      return run;
    },
  } as unknown as DurableObjectState;
  return { ctx, store };
}
