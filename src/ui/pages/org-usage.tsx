import type { FC } from "hono/jsx";
import { formatReviewDollars } from "../../billing/review-cost-report";
import type { OrgUsage } from "../../storage/org-usage";
import { Layout } from "../layout";

interface OrgUsagePageProps {
  user: { id: string; email: string; username: string; displayName?: string | undefined };
  org: { slug: string; name: string };
  /** Null when the figures could not be read: never shown as zero. */
  usage: OrgUsage | null;
}

const reviewsText = (count: number) => `${count} ${count === 1 ? "review" : "reviews"}`;

/** The month's name, from its first day: "December 2026". */
function monthName(start: string): string {
  return new Date(`${start}T00:00:00.000Z`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** A median in dollars, or "none" when no priced review ran. */
const median = (usd: number | null) => (usd === null ? "none" : formatReviewDollars(usd));

/**
 * `GET /orgs/:slug/usage` — an org admin sees what the org's AI reviews cost
 * this calendar month (UTC), and which project drives it (SI-258). The
 * figures are each project's settings-page figures (SI-220), and the org's
 * are their sums, with the median taken across every priced review.
 * Server-rendered with no script.
 */
export const OrgUsagePage: FC<OrgUsagePageProps> = ({ user, org, usage }) => (
  <Layout title={`Usage · ${org.name}`} user={user}>
    <div class="page-header">
      <h1>AI review usage of {org.name}</h1>
      <a class="btn" href={`/orgs/${org.slug}/members`}>
        Members
      </a>
    </div>

    {usage === null ? (
      <div class="card card-error" role="alert">
        <p class="settings-help settings-notice">
          This month's AI review usage could not be read just now. Reload the page to try again.
        </p>
      </div>
    ) : (
      <>
        <div class="card" id="org-usage-total">
          <h2>{monthName(usage.month.start)} so far</h2>
          {usage.org.reviews === 0 ? (
            <p class="settings-help">No priced AI reviews this month.</p>
          ) : (
            <>
              <span class="storage-figure">
                <span>
                  {reviewsText(usage.org.reviews)}, {formatReviewDollars(usage.org.totalUsd)} in
                  total
                </span>
              </span>
              <p class="settings-help">
                Median {median(usage.org.medianUsd)} per review, across the org's projects, this
                calendar month (UTC).
              </p>
            </>
          )}
          {usage.org.notPriced > 0 && (
            <p class="settings-help">
              {reviewsText(usage.org.notPriced)} not priced, run on a project's own key or on a
              model with no price. {usage.org.notPriced === 1 ? "It is" : "They are"} left out of
              the totals and the medians.
            </p>
          )}
        </div>

        <div class="card" id="org-usage-projects">
          <h2>By project</h2>
          {usage.projects.length === 0 ? (
            <p class="settings-help">The organization has no projects yet.</p>
          ) : (
            <div class="table-scroll">
              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">Project</th>
                    <th scope="col">Reviews</th>
                    <th scope="col">Total</th>
                    <th scope="col">Median</th>
                    <th scope="col">Not priced</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.projects.map((project) => (
                    <tr key={project.projectId}>
                      <td class="cell-primary">
                        <a href={`/${project.path}/settings`}>{project.name}</a>
                      </td>
                      <td>{project.reviews}</td>
                      <td>{formatReviewDollars(project.totalUsd)}</td>
                      <td>{median(project.medianUsd)}</td>
                      <td>{project.notPriced}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </>
    )}
  </Layout>
);
