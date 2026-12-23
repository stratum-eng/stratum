/**
 * D1 stand-ins for a storage function's failure paths: a database whose every
 * statement throws, and one whose statements succeed but answer with the
 * sparse shapes D1 is allowed to return (no `meta`, no rows). A real SQLite D1
 * (./sqlite-d1.ts) covers the happy paths; these cover the `catch` blocks and
 * the `?.` / `??` fallbacks it never reaches.
 */

/**
 * A D1Database whose every statement (and `batch`) throws `thrown` when run.
 * Pass an `Error` to reach the logged branch, or a non-Error (a string) to
 * reach the `error instanceof Error ? … : …` fallback.
 *
 * @param thrown - What each run/first/all/batch call throws
 * @returns The failing database
 */
export function makeThrowingD1(thrown: unknown): D1Database {
  const fail = async (): Promise<never> => {
    throw thrown;
  };
  const stmt = {
    bind: () => stmt,
    run: fail,
    first: fail,
    all: fail,
  };
  return { prepare: () => stmt, batch: fail } as unknown as D1Database;
}

/**
 * A D1Database whose statements succeed with the given `run` result and no
 * rows: `first` answers null and `all` an empty (or absent) result set.
 *
 * @param runResult - What every `run()` resolves to (e.g. `{}` for no meta)
 * @param allResults - The `results` field `all()` answers with
 * @returns The sparse database
 */
export function makeSparseD1(runResult: unknown = {}, allResults?: unknown[]): D1Database {
  const stmt = {
    bind: () => stmt,
    run: async () => runResult,
    first: async () => null,
    all: async () => ({ results: allResults }),
  };
  return { prepare: () => stmt, batch: async () => [] } as unknown as D1Database;
}
