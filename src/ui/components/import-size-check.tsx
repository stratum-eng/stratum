import type { FC } from "hono/jsx";
import type { ImportSizeCheck } from "../../services/import-size-check";

/** The callout's title, by verdict: the state in a few words. */
const TITLES: Record<"too_big" | "warn", string> = {
  too_big: "Too big to import",
  warn: "Check before importing",
};

/**
 * The result of the import size check (SI-48), shown on the new-project form
 * when it stopped an import: what is over or near a limit, and what to do.
 * A refusal is an alert; a warning, which the person can import past, is a
 * status the page announces without interrupting.
 */
export const ImportSizeCheckCallout: FC<{ check: ImportSizeCheck }> = ({ check }) => {
  if (check.verdict !== "too_big" && check.verdict !== "warn") return null;
  const refused = check.verdict === "too_big";
  return (
    <section
      class={`callout ${refused ? "callout-danger" : "callout-warning"}`}
      role={refused ? "alert" : "status"}
      aria-labelledby="import-size-check-title"
    >
      <h2 class="callout-title" id="import-size-check-title">
        {TITLES[check.verdict]}
      </h2>
      <p>{check.summary}</p>
      {check.problems.length > 0 && (
        <ul class="callout-list">
          {check.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
      {check.remedies.length > 0 && (
        <>
          <p class="callout-subtitle">What you can do</p>
          <ul class="callout-list">
            {check.remedies.map((remedy) => (
              <li key={remedy}>{remedy}</li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
};
