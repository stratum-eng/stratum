import type { FC } from "hono/jsx";

/**
 * One numbered step of a setup list (`<ol class="setup-steps">`): a title, a
 * sentence, and whatever the step needs to be done. A done step says "Done"
 * in a badge beside its title, so the state is in words, not only in color.
 *
 * Used by the GitHub App setup page and the empty dashboard's team setup.
 * `level` is the title's heading level: 2 where the steps are the page's
 * sections, 3 where the list sits under a heading of its own.
 */
export const SetupStep: FC<{
  n: number;
  title: string;
  done?: boolean;
  level?: 2 | 3;
  children?: unknown;
}> = ({ n, title, done, level = 2, children }) => {
  const heading = (
    <>
      {title}
      {done && <span class="badge badge-success">Done</span>}
    </>
  );
  return (
    <li class="setup-step">
      <span class="setup-step-num" aria-hidden="true">
        {n}
      </span>
      <div class="setup-step-body">
        {level === 3 ? (
          <h3 class="setup-step-title">{heading}</h3>
        ) : (
          <h2 class="setup-step-title">{heading}</h2>
        )}
        {children}
      </div>
    </li>
  );
};
