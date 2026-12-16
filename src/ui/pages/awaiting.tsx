import type { FC } from "hono/jsx";
import type { UsageBannerNotice } from "../../billing/usage-banner";
import type { AwaitingChange } from "../../services/awaiting-you";
import { AWAITING_LIMIT } from "../../storage/awaiting-changes";
import { Timestamp } from "../components/timestamp";
import { Layout } from "../layout";

interface AwaitingProps {
  user: { id: string; email: string; username: string; displayName?: string };
  /** Longest waiting first. */
  changes: AwaitingChange[];
  /** More wait than are listed. */
  hasMore?: boolean;
  usageNotice?: UsageBannerNotice | null;
  /** "Now" for relative times, so a test renders the same text every run. */
  now?: Date;
}

/**
 * "Awaiting you" (SI-299): every change across the person's projects that
 * only a person can promote, with why and for how long, each linking to the
 * change page where Promote is. No script, no form: the page only points.
 */
export const AwaitingPage: FC<AwaitingProps> = ({
  user,
  changes,
  hasMore = false,
  usageNotice,
  now,
}) => (
  <Layout
    title="Awaiting you"
    user={user}
    active="awaiting"
    usageNotice={usageNotice}
    awaitingCount={changes.length}
  >
    <div class="page-header">
      <h1>Awaiting you</h1>
    </div>
    <p class="awaiting-lead">
      Changes in your projects that only a person can promote. They passed their gates, but they
      edit GitHub workflows or the merge protection config, so an agent can't open the pull request.
      Open one to review it and promote it.
    </p>
    {changes.length === 0 ? (
      <div class="empty-state">
        <p>Nothing is waiting on you.</p>
        <p class="empty-state-hint">
          A change shows here when it passes its gates in a project you can write to and only a
          person can promote it.
        </p>
      </div>
    ) : (
      <div class="table-scroll">
        <table class="table table-stack awaiting-table">
          <thead>
            <tr>
              <th scope="col">Change</th>
              <th scope="col">Project</th>
              <th scope="col">Why it needs a person</th>
              <th scope="col">Waiting since</th>
            </tr>
          </thead>
          <tbody>
            {changes.map((change) => (
              <tr key={change.id}>
                <td class="cell-primary">
                  <a href={change.href}>{change.title}</a>
                </td>
                <td>
                  <a href={`/${change.project.namespace}/${change.project.slug}`}>
                    {change.project.namespace}/{change.project.slug}
                  </a>
                </td>
                <td>{change.reasonText}</td>
                <td data-label="Waiting since">
                  <Timestamp iso={change.waitingSince} {...(now !== undefined ? { now } : {})} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}
    {hasMore && (
      <p class="settings-help">
        Showing the {AWAITING_LIMIT} that have waited longest. Promote some to see the rest.
      </p>
    )}
  </Layout>
);
