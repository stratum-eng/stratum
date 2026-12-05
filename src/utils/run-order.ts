/** An inline evaluation's identity, as `recordReevaluation` records it. */
export interface RunIdentity {
  id: string;
  /** ISO time the run started. */
  startedAt: string;
}

/**
 * Whether run `a` started after run `b`: by start time, then by run id, so two
 * runs started in the same millisecond have one order everyone agrees on. The
 * same order `recordReevaluation`'s guard enforces in SQL; kept out of the
 * storage module so suites that mock it still get the real comparison.
 */
export function startedAfter(a: RunIdentity, b: RunIdentity): boolean {
  if (a.startedAt !== b.startedAt) return a.startedAt > b.startedAt;
  return a.id > b.id;
}
