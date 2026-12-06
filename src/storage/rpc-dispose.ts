/**
 * Releases an RPC stub. `Symbol.dispose` is looked up at runtime because this
 * repo's `lib` (ES2022) does not type it; a runtime without it has nothing to
 * release.
 */
export function disposeRpc(stub: unknown): void {
  const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
  if (dispose === undefined || typeof stub !== "object" || stub === null) return;
  const release = (stub as Record<symbol, unknown>)[dispose];
  if (typeof release !== "function") return;
  try {
    release.call(stub);
  } catch {
    // Disposal is a courtesy to the runtime; failing it must not fail the call.
  }
}
