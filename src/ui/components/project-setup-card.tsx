import type { FC } from "hono/jsx";
import { formatUsd } from "../../billing/review-budget";
import { POLICY_DOCS_URL } from "../../evaluation/policy-notice";
import type { ProjectSetupChecklist, SetupItemStatus } from "../../services/project-setup";

/** The getting-started section on running AI review on the project's own provider key. */
export const OWN_MODEL_KEY_DOCS_URL =
  "https://docs.usestratum.dev/guides/getting-started/#bringing-your-own-model-key";

/** The badge beside an item's title, in words, so the state isn't color alone. */
function badgeFor(status: SetupItemStatus) {
  switch (status) {
    case "done":
      return <span class="badge badge-success">Done</span>;
    case "not_needed":
      return <span class="badge">Not needed</span>;
    case "unknown":
      return <span class="badge badge-warning">Couldn't check</span>;
    default:
      return <span class="badge badge-info">To do</span>;
  }
}

const Item: FC<{ n: number; title: string; status: SetupItemStatus; children?: unknown }> = ({
  n,
  title,
  status,
  children,
}) => (
  <li class="setup-step">
    <span class="setup-step-num" aria-hidden="true">
      {n}
    </span>
    <div class="setup-step-body">
      <h3 class="setup-step-title">
        {title}
        {badgeFor(status)}
      </h3>
      {children}
    </div>
  </li>
);

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * The "Set up this project" card (SI-449), for the project's admins on the
 * default branch. Each item says done or not, why it matters, and where to do
 * it. The card names nobody: the people item shows counts only. Dismissing it
 * posts to `POST /api/projects/:namespace/:slug/setup/dismiss`.
 */
export const ProjectSetupCard: FC<{
  checklist: ProjectSetupChecklist;
  namespace: string;
  slug: string;
}> = ({ checklist, namespace, slug }) => {
  const base = `/${namespace}/${slug}`;
  const { aiReview, people } = checklist;
  const funding = aiReview.funding;
  return (
    <section class="card project-setup" aria-labelledby="project-setup-title">
      <div class="project-setup-head">
        <h2 id="project-setup-title" class="project-setup-title">
          Set up this project
        </h2>
        <form method="post" action={`/api/projects/${namespace}/${slug}/setup/dismiss`}>
          <button type="submit" class="btn btn-secondary btn-sm">
            Dismiss
          </button>
        </form>
      </div>
      <p class="project-setup-intro">
        What this project needs before its first change goes through. Only the project's admins see
        this card.
      </p>
      <ol class="setup-steps">
        <Item n={1} title="Install the Stratum GitHub App" status={checklist.app}>
          {checklist.app === "not_needed" ? (
            <p class="setup-step-text">
              {checklist.appNotNeeded === "no_app"
                ? "This instance has no Stratum GitHub App set up, so there is nothing to install. Its operator can add one."
                : "This project has no GitHub repository for the App to reach, so it needs none."}
            </p>
          ) : (
            <>
              <p class="setup-step-text">
                {checklist.app === "unknown"
                  ? "Stratum couldn't check the installation just now. "
                  : ""}
                Stratum opens pull requests and reads checks through the App. Install it on the
                repository's GitHub account and link it to this project's owner.
              </p>
              {checklist.app !== "done" && <a href="/github/app/setup">Set up the GitHub App</a>}
            </>
          )}
        </Item>
        <Item n={2} title="Add a policy" status={checklist.policy}>
          <p class="setup-step-text">
            {checklist.policy === "unknown"
              ? "Stratum couldn't read the default branch just now. "
              : ""}
            Without a policy, changes get only the secret scan and the default size limits. Commit{" "}
            <code>.stratum/policy.yaml</code> on the default branch, or set the organization's
            default policy.
          </p>
          {checklist.policy !== "done" && (
            <a href={POLICY_DOCS_URL} target="_blank" rel="noopener noreferrer">
              How policies work
            </a>
          )}
        </Item>
        <Item n={3} title="Decide who pays for AI review" status={aiReview.status}>
          <p class="setup-step-text">
            {funding.kind === "included"
              ? "This instance pays for AI review on this project."
              : funding.kind === "daily_budget"
                ? `This instance pays for up to ${formatUsd(funding.usd)} of AI review on this project a day. Past that, a person reviews each change until the next day (UTC).`
                : funding.hasKey
                  ? "This project runs AI review on its own provider key."
                  : aiReview.status === "unknown"
                    ? "This instance pays for no AI review on this project, and Stratum couldn't check the project's provider keys just now."
                    : funding.providersOffered
                      ? "This instance pays for no AI review on this project. Add your own provider key, or a person reviews each change."
                      : "This instance pays for no AI review on this project and offers no provider for your own key, so a person reviews each change."}
          </p>
          {funding.kind === "own_key" &&
            funding.providersOffered &&
            !funding.hasKey &&
            aiReview.status !== "unknown" && (
              <a href={OWN_MODEL_KEY_DOCS_URL} target="_blank" rel="noopener noreferrer">
                Bringing your own model key
              </a>
            )}
        </Item>
        <Item n={4} title="Get a first verdict" status={checklist.firstVerdict}>
          <p class="setup-step-text">
            Open a change from a workspace. Its evaluation shows whether the policy's gates pass
            before anything merges.
          </p>
          <a href={`${base}/changes`}>Open changes</a>
        </Item>
        <Item n={5} title="Give a teammate access" status={people.status}>
          {people.personal ? (
            <>
              <p class="setup-step-text">
                Only you can see a personal project. Move it to an organization so a teammate can
                review and approve changes.
              </p>
              <a href={`${base}/settings#move`}>Move this project</a>
            </>
          ) : people.status === "done" ? (
            <p class="setup-step-text">
              {people.others > 0
                ? `${plural(people.others, "other person", "other people")} in the organization can see this project.`
                : `${plural(people.openInvites, "invite is", "invites are")} waiting to be accepted.`}
            </p>
          ) : (
            <>
              <p class="setup-step-text">
                {people.status === "unknown"
                  ? "Stratum couldn't count the organization's members just now. "
                  : "Nobody else in the organization can see this project yet. "}
                Invite a teammate so someone other than a change's author can approve it.
              </p>
              {people.orgSlug && <a href={`/orgs/${people.orgSlug}/invites`}>Invite a teammate</a>}
            </>
          )}
        </Item>
      </ol>
    </section>
  );
};
