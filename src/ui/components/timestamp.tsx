import type { FC } from "hono/jsx";
import { formatAbsoluteUtc, formatRelative } from "../format";

/**
 * A date in the one shared format (docs/design/DESIGN.md, "Dates"): relative
 * under a week ("4h ago"), the written date after that ("Dec 5, 2026"), with
 * the absolute UTC time on hover. `now` pins the clock for a test.
 */
export const Timestamp: FC<{ iso: string; class?: string; now?: Date }> = ({
  iso,
  class: className,
  now,
}) => (
  <time
    datetime={iso}
    title={formatAbsoluteUtc(iso)}
    {...(className !== undefined ? { class: className } : {})}
  >
    {formatRelative(iso, now)}
  </time>
);

/**
 * A moment to the minute ("Dec 5, 2026, 18:54 UTC"), for a time that is still
 * ahead: the relative format only counts backwards.
 */
export const AbsoluteTime: FC<{ iso: string }> = ({ iso }) => (
  <time datetime={iso}>{formatAbsoluteUtc(iso)}</time>
);

/**
 * A time of day in UTC ("18:54:07"), for log lines seconds apart, where the
 * relative format would print the same "3m ago" on every line. The full UTC
 * date and time are on hover. A value that isn't a date renders nothing, so
 * one bad log entry can't take the whole card down.
 */
export const ClockTime: FC<{ value: string | number }> = ({ value }) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  return (
    <time datetime={iso} title={formatAbsoluteUtc(iso)}>
      {iso.slice(11, 19)}
    </time>
  );
};
