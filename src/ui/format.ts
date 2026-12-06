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

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The one short relative date (docs/design/DESIGN.md, "Dates"): "just now",
 * "4m ago", "4h ago", "3d ago" under a week, and the written date after that.
 * Never seconds. An unparseable value is shown verbatim.
 */
export function formatRelative(iso: string, now: Date = new Date()): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const elapsed = now.getTime() - parsed.getTime();
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h ago`;
  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)}d ago`;
  return DATE.format(parsed);
}

/** The absolute UTC time for a `<time title>`: "Dec 5, 2026, 18:54 UTC". */
export function formatAbsoluteUtc(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  const hh = String(parsed.getUTCHours()).padStart(2, "0");
  const mm = String(parsed.getUTCMinutes()).padStart(2, "0");
  return `${DATE.format(parsed)}, ${hh}:${mm} UTC`;
}
