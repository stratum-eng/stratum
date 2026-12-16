/**
 * In-memory KV supporting get/put/delete/list(prefix) — enough for state.ts.
 * A put's metadata comes back on the listed key, as KV's list returns it.
 */
export function makeFakeKV(): KVNamespace & { store: Map<string, string> } {
  const store = new Map<string, string>();
  const metadata = new Map<string, unknown>();
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string, opts?: { metadata?: unknown }) => {
      store.set(key, value);
      if (opts?.metadata !== undefined) metadata.set(key, opts.metadata);
      else metadata.delete(key);
    },
    delete: async (key: string) => {
      store.delete(key);
      metadata.delete(key);
    },
    list: async (opts?: { prefix?: string }) => {
      const prefix = opts?.prefix ?? "";
      return {
        keys: [...store.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((name) => (metadata.has(name) ? { name, metadata: metadata.get(name) } : { name })),
        list_complete: true,
        cacheStatus: null,
      };
    },
    getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }),
  } as unknown as KVNamespace & { store: Map<string, string> };
}
