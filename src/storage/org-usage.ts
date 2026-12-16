/**
 * An org's AI review count and cost this month (SI-258), for the org usage
 * page and `GET /api/orgs/:slug/usage`: one line per project the org owns,
 * read with the same query as a project's settings page (SI-220), and the
 * org's own figures.
 */
import type { Env } from "../types";
import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import { type Result, err, ok } from "../utils/result";
import {
  type OrgProjectReviewCosts,
  type ProjectReviewCosts,
  getOrgReviewCosts,
  reviewCostMonth,
} from "./costs";
import type { Org } from "./orgs";
import { listProjectsByNamespace } from "./state";

export interface OrgUsageProject extends OrgProjectReviewCosts {
  /** The project's path, `@org/slug`. */
  path: string;
  name: string;
}

export interface OrgUsage {
  /** The calendar month so far, in UTC: `end` is exclusive. */
  month: { start: string; end: string };
  org: ProjectReviewCosts;
  projects: OrgUsageProject[];
}

export async function readOrgUsage(
  env: Pick<Env, "DB" | "STATE">,
  logger: Logger,
  org: Pick<Org, "id" | "slug">,
  now: Date,
): Promise<Result<OrgUsage, AppError>> {
  const listed = await listProjectsByNamespace(env.STATE, `@${org.slug}`, logger);
  if (!listed.success) return err(listed.error);
  // Only projects the org owns: a namespace can briefly hold an entry that
  // moved, and a project is counted once, where it belongs.
  const owned = listed.data.filter(
    (project) => project.ownerType === "org" && project.ownerId === org.id,
  );
  const month = reviewCostMonth(now);
  const costs = await getOrgReviewCosts(
    env.DB,
    logger,
    owned.map((project) => project.id),
    month.start,
    month.end,
  );
  if (!costs.success) return err(costs.error);
  const byId = new Map(owned.map((project) => [project.id, project]));
  return ok({
    month,
    org: costs.data.org,
    projects: costs.data.projects.map((row) => {
      const project = byId.get(row.projectId);
      return {
        ...row,
        path: `@${org.slug}/${project?.slug ?? row.projectId}`,
        name: project?.name ?? project?.slug ?? row.projectId,
      };
    }),
  });
}
