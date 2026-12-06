import type { FC } from "hono/jsx";
import type { RepoTagEntry } from "../../storage/git-ops";
import { ProjectHeader } from "../components/project-header";
import { Timestamp } from "../components/timestamp";
import { Layout } from "../layout";

interface TagsProps {
  project: {
    name: string;
    namespace: string;
    slug: string;
    visibility?: string;
  };
  canWrite?: boolean;
  tags: RepoTagEntry[];
  /** True when the remote had more tags than the fetch cap and the listing
   * was truncated — surfaced explicitly rather than silently showing a
   * partial list as complete (#241). */
  truncated: boolean;
  /** Total tags the remote advertised, independent of how many were fetched.
   *
   * Required, not optional, because `ListRepoTagsResult` always carries it and
   * the route passes it straight through. Optional here would admit
   * `truncated` without a total, and the only way to render that is to fall
   * back to `tags.length` — which reads "the first 200 of 200 tags. The rest
   * were not fetched", a sentence that contradicts itself and looks like a
   * complete listing. That is the exact failure this notice exists to
   * prevent, so the state is made unrepresentable rather than handled. */
  totalTagCount: number;
  user?: { id: string; email: string; username: string } | null;
}

/**
 * A tagger timestamp (epoch seconds) as an ISO string for `<Timestamp>`.
 *
 * @returns The ISO time, or `undefined` when the timestamp is absent or invalid.
 */
export function tagDateIso(timestamp: number | undefined): string | undefined {
  if (timestamp === undefined) return undefined;
  const date = new Date(timestamp * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

const TagDate: FC<{ timestamp: number | undefined }> = ({ timestamp }) => {
  const iso = tagDateIso(timestamp);
  return iso === undefined ? null : <Timestamp iso={iso} />;
};

/**
 * When `truncated` is set the page says so in place, showing how many of the
 * remote's `totalTagCount` tags are actually listed. That notice is the whole
 * point of the prop pair: the fetch caps tag count at `MAX_TAGS` to stay
 * inside the Workers subrequest budget, and a capped listing that rendered
 * like a complete one would quietly read as "this repo has 200 tags" (#241).
 */
export const TagsPage: FC<TagsProps> = ({
  project,
  tags,
  canWrite,
  truncated,
  totalTagCount,
  user,
}) => {
  return (
    <Layout title={`Tags — ${project.name}`} user={user}>
      <ProjectHeader project={project} active="tags" canWrite={canWrite ?? false} />

      {truncated && (
        <div class="empty-state-hint" style="margin-bottom: 1rem;">
          Showing the first {tags.length} of {totalTagCount} tags. The rest were not fetched.
        </div>
      )}

      {tags.length === 0 ? (
        <div class="empty-state">
          <p>No tags yet.</p>
          <p class="empty-state-hint">
            Push a tag to a workspace remote to create one — the project remote refuses tag pushes.
            From a cloned workspace:
          </p>
          <pre class="cli-hint">{"git tag v1.0.0\ngit push origin v1.0.0"}</pre>
        </div>
      ) : (
        <div class="card">
          <div class="table-scroll">
            <table class="table table-stack">
              <thead>
                <tr>
                  <th scope="col">Tag</th>
                  <th scope="col">Type</th>
                  <th scope="col">Target</th>
                  <th scope="col">Message</th>
                  <th scope="col">Tagger</th>
                  <th scope="col">Tagged</th>
                </tr>
              </thead>
              <tbody>
                {tags.map((tag) => (
                  <tr key={tag.name}>
                    <td class="mono cell-primary">{tag.name}</td>
                    <td>
                      <span class={`badge ${tag.annotated ? "badge-open" : ""}`}>
                        {tag.annotated ? "Annotated" : "Lightweight"}
                      </span>
                    </td>
                    <td class="mono">
                      {/* A tag pointing outside the shallow clone window is still
                          shown, marked unresolvable, never an error. */}
                      {tag.unresolvable ? (
                        <span class="badge badge-rejected" title={tag.targetSha ?? tag.oid}>
                          Unresolvable
                        </span>
                      ) : (
                        (tag.targetSha ?? tag.oid).slice(0, 7)
                      )}
                    </td>
                    <td class="cell-block">{tag.message ?? ""}</td>
                    {/* Lightweight tags carry no tagger; blank rather than a
                        placeholder, matching the Message cell above. */}
                    <td>{tag.tagger ?? ""}</td>
                    <td>
                      <TagDate timestamp={tag.timestamp} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Layout>
  );
};
