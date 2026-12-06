/**
 * Date formatting for server-rendered pages.
 *
 * Fixed to a written month and UTC rather than `toLocaleDateString()`: the
 * Worker's locale is not the reader's, and "9/2/2026" is 2 September to most
 * of the world and 9 February to the rest. "Sep 2, 2026" reads one way.
 */
const DATE = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** "Sep 2, 2026"; an unparseable value is shown verbatim, as evidence of what is stored. */
export function formatDate(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : DATE.format(parsed);
}

/**
 * What each evaluator is called on a page. The keys are the `type`s a policy
 * names (`src/services/change-flow.ts` builds one evaluator per type); the
 * stored `evaluator_type` is the same string.
 */
const EVALUATOR_LABELS: Record<string, string> = {
  secret_scan: "Secret scan",
  diff: "Diff",
  sandbox: "Tests",
  llm: "LLM review",
  webhook: "Webhook",
  checks: "Checks",
};

/**
 * "Secret scan" for `secret_scan`. A type with no label yet (a newer evaluator
 * read by an older page) is still shown in words, never as snake_case.
 */
export function evaluatorLabel(type: string): string {
  const known = EVALUATOR_LABELS[type];
  if (known !== undefined) return known;
  const words = type.replace(/[_-]+/g, " ").trim();
  return words === "" ? "Evaluator" : words.charAt(0).toUpperCase() + words.slice(1);
}
