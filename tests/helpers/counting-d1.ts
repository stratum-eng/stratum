/**
 * A D1Database wrapper that counts the queries a request makes (SI-452).
 *
 * It forwards every call to the database it wraps, unchanged, and counts on
 * the way through: each prepared statement that runs on its own (`run`,
 * `first`, `all`, `raw`), each `batch` call, and how many statements each
 * batch carried. A query-budget test reads the counts to catch a page whose
 * query count grows with the data it shows (an N+1) before it ships.
 *
 * The SQL of each statement is kept too, so a failing budget can say which
 * queries ran.
 */

/** What one counted stretch of work ran. */
export interface QueryCounts {
  /** Statements run on their own: prepare(...).run/first/all/raw. */
  statements: number;
  /** `batch` calls. */
  batches: number;
  /** Statements per batch, in the order the batches ran. */
  batchSizes: number[];
  /** The SQL of every statement, batched or not, in the order they ran. */
  sql: string[];
}

/** The statements all the batches carried between them. */
export function batchedStatements(counts: QueryCounts): number {
  return counts.batchSizes.reduce((sum, size) => sum + size, 0);
}

/**
 * Wraps a D1Database so every query through it is counted.
 *
 * @param inner - The database to forward to (a real SQLite D1 in tests)
 * @returns The counting database, a way to read the counts so far, and a way to start again from zero
 */
export function makeCountingD1(inner: D1Database): {
  db: D1Database;
  counts: () => QueryCounts;
  reset: () => void;
} {
  let current: QueryCounts = { statements: 0, batches: 0, batchSizes: [], sql: [] };
  // A wrapped statement maps back to the inner one so `batch` can hand the
  // inner database statements it knows how to run, and to its SQL so the
  // batch's statements are listed too.
  const innerOf = new WeakMap<object, { stmt: D1PreparedStatement; sql: string }>();

  function wrap(stmt: D1PreparedStatement, sql: string): D1PreparedStatement {
    const counted = <T>(run: () => Promise<T>): Promise<T> => {
      current.statements += 1;
      current.sql.push(sql);
      return run();
    };
    const wrapped = {
      bind: (...values: unknown[]) => wrap(stmt.bind(...values), sql),
      run: () => counted(() => stmt.run()),
      first: (column?: string) =>
        counted(() => (column === undefined ? stmt.first() : stmt.first(column))),
      all: () => counted(() => stmt.all()),
      raw: (options?: { columnNames?: boolean }) =>
        counted(() => (stmt.raw as (o?: { columnNames?: boolean }) => Promise<unknown>)(options)),
    };
    innerOf.set(wrapped, { stmt, sql });
    return wrapped as unknown as D1PreparedStatement;
  }

  const db = {
    prepare: (sql: string) => wrap(inner.prepare(sql), sql),
    batch: (statements: D1PreparedStatement[]) => {
      current.batches += 1;
      current.batchSizes.push(statements.length);
      const unwrapped = statements.map((stmt) => {
        const original = innerOf.get(stmt);
        if (original === undefined) {
          throw new Error("batch was given a statement the counting D1 did not prepare");
        }
        current.sql.push(`[batch] ${original.sql}`);
        return original.stmt;
      });
      return inner.batch(unwrapped);
    },
    exec: (query: string) => {
      current.statements += 1;
      current.sql.push(query);
      return inner.exec(query);
    },
  } as unknown as D1Database;

  return {
    db,
    counts: () => ({ ...current, batchSizes: [...current.batchSizes], sql: [...current.sql] }),
    reset: () => {
      current = { statements: 0, batches: 0, batchSizes: [], sql: [] };
    },
  };
}
