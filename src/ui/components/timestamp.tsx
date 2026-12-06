import type { FC } from "hono/jsx";
import { formatDate } from "../format";

/** A date in the shared format, with the exact UTC time on hover. */
export const Timestamp: FC<{ iso: string; class?: string }> = ({ iso, class: className }) => (
  <time datetime={iso} title={iso} {...(className !== undefined ? { class: className } : {})}>
    {formatDate(iso)}
  </time>
);
