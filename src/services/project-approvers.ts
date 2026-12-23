/**
 * Who could approve a change in a project today (SI-445).
 *
 * An approval is given on the change page in a browser session, by someone
 * other than the change's author, with write access to the project. Since
 * SI-438 and SI-440 the owning org's sign-in rules apply to that page: a
 * maintainer who exists but can't pass them can't approve. This lists the
 * people with write access or more and, for each, whether they meet the rules
 * the org holds browser sessions to today:
 *
 * - **A second factor** (`requireSecondFactor`, #256): a passkey on the
 *   account, or a sign-in through THIS org's single sign-on, whose IdP MFA the
 *   policy trusts. Only an account whose own address is on one of the org's
 *   active, verified SSO domains is counted as able to sign in that way.
 * - **Single sign-on** (`requireSsoForVerifiedDomains`, SI-411): an account on
 *   one of those domains must sign in through the IdP, which it can; anyone
 *   else is not covered. Reported per person, never missing.
 * - **The IP allowlist** (#399) depends on where the person is when they sign
 *   in, so it is reported as a rule in force and not judged per person.
 *
 * Who is listed, as authz decides write access (`getOrgAccess`): the org's
 * owner and its admins (`admin`), and members on a team with write or admin
 * (`write`). Accounts disabled by SCIM or being deleted are left out: they
 * can't sign in. Org members are always people; agents are not members and
 * can't approve, so none is listed. A personal project lists its owner.
 *
 * Whether a member has a passkey is theirs to know, so the route that serves
 * this (`src/routes/project-approvers.ts`) is for the project's admins only,
 * and it names people by username, never by address.
 */
import { listActiveSsoDomains } from "../storage/org-sso-required";
import { getOrg } from "../storage/orgs";
import { getUser } from "../storage/users";
import type { Env, ProjectEntry } from "../types";
import type { Logger } from "../utils/logger";
import { emailCoveredByDomains, readOrgSsoRequiredInForce } from "./org-sso-required";

/** The most people listed: an org's member list stops at 500 too. */
const MAX_PEOPLE = 500;

export interface ApproverRules {
  /** The org requires a second factor on every session (#256). */
  requireSecondFactor: boolean;
  /** The org requires single sign-on for its verified domains (SI-411), in force. */
  requireSso: boolean;
  /** The org limits the networks its resources may be reached from (#399). */
  ipAllowlist: boolean;
}

export interface ProjectApprover {
  username: string;
  /** `admin`: the owner, or an org owner or admin. `write`: on a team with write. */
  access: "admin" | "write";
  /** The caller. */
  self: boolean;
  /** Always a person: agents can't approve and aren't listed. */
  kind: "person";
  /** Meets every per-person rule above, so can approve on the change page today. */
  meetsSignInRules: boolean;
  /** How they would pass a second factor: a passkey, the org's SSO, or neither. */
  secondFactor: "passkey" | "single sign-on" | "none";
  /** Their own address is on one of the org's active, verified SSO domains. */
  singleSignOn: boolean;
  /** What they lack, in words; empty when `meetsSignInRules`. */
  missing: string[];
}

export interface ProjectApprovers {
  rules: ApproverRules;
  people: ProjectApprover[];
  /** More than `MAX_PEOPLE` people have write access: `people` lists the first by username. */
  truncated: boolean;
}

export const MISSING_PASSKEY = "a passkey (the org requires a second factor)";

interface WriterRow {
  id: string;
  username: string;
  email: string;
  access: string;
  has_passkey: number;
}

const NO_RULES: ApproverRules = {
  requireSecondFactor: false,
  requireSso: false,
  ipAllowlist: false,
};

/**
 * The people who could approve a change in `project`, for `callerId`, who the
 * route has already found to be a project admin. Null when something could
 * not be read: a wrong "no one" would be worse than an error.
 */
export async function listProjectApprovers(
  env: Pick<Env, "DB" | "STATE">,
  logger: Logger,
  project: ProjectEntry,
  callerId: string,
): Promise<ProjectApprovers | null> {
  if (project.ownerType !== "org") {
    const owner = await getUser(env.DB, project.ownerId, logger);
    if (!owner.success) return null;
    const user = owner.data;
    if (user.disabledAt !== undefined || user.deletingAt !== undefined) {
      return { rules: NO_RULES, people: [], truncated: false };
    }
    return {
      rules: NO_RULES,
      people: [
        {
          username: user.username,
          access: "admin",
          self: user.id === callerId,
          kind: "person",
          meetsSignInRules: true,
          secondFactor: "none",
          singleSignOn: false,
          missing: [],
        },
      ],
      truncated: false,
    };
  }

  const org = await getOrg(env.DB, logger, project.ownerId);
  if (!org.success) return null;
  const ssoRequired = await readOrgSsoRequiredInForce(env, logger, org.data.id);
  if (!ssoRequired.success) return null;
  const active = await listActiveSsoDomains(env.DB, logger);
  if (!active.success) return null;
  const domains = active.data
    .filter((connection) => connection.orgId === org.data.id)
    .flatMap((connection) => connection.domains);

  let rows: WriterRow[];
  try {
    // getOrgAccess's rule for every member at once: the owner (with or
    // without a member row) and role admin are admin; a team with write or
    // admin is write; anyone else reads. Readers are dropped here, before the
    // limit, so they can't crowd a writer out of the list; one row past the
    // limit says the list is cut short.
    const result = await env.DB.prepare(
      `SELECT u.id AS id, u.username AS username, u.email AS email,
              CASE
                WHEN o.owner_id = u.id OR om.role = 'admin' THEN 'admin'
                WHEN MAX(CASE t.permissions WHEN 'admin' THEN 3 WHEN 'write' THEN 2 ELSE 0 END) >= 2 THEN 'write'
                ELSE 'read'
              END AS access,
              EXISTS (SELECT 1 FROM webauthn_credentials w WHERE w.user_id = u.id) AS has_passkey
         FROM orgs o
         JOIN users u
           ON u.id = o.owner_id
           OR u.id IN (SELECT m.user_id FROM org_members m WHERE m.org_id = o.id)
         LEFT JOIN org_members om ON om.org_id = o.id AND om.user_id = u.id
         LEFT JOIN team_members tm ON tm.user_id = om.user_id
         LEFT JOIN teams t ON t.id = tm.team_id AND t.org_id = o.id
        WHERE o.id = ? AND u.disabled_at IS NULL AND u.deleting_at IS NULL
        GROUP BY u.id, u.username, u.email, o.owner_id, om.role
       HAVING access <> 'read'
        ORDER BY u.username
        LIMIT ?`,
    )
      .bind(org.data.id, MAX_PEOPLE + 1)
      .all<WriterRow>();
    rows = result.results ?? [];
  } catch (error) {
    logger.error(
      "Could not list the project's writers",
      error instanceof Error ? error : undefined,
      { projectId: project.id },
    );
    return null;
  }

  const rules: ApproverRules = {
    requireSecondFactor: org.data.requireSecondFactor,
    requireSso: ssoRequired.data,
    ipAllowlist: org.data.ipAllowlist.length > 0,
  };
  const truncated = rows.length > MAX_PEOPLE;
  const people: ProjectApprover[] = [];
  for (const row of rows.slice(0, MAX_PEOPLE)) {
    if (row.access !== "admin" && row.access !== "write") continue;
    const singleSignOn = domains.length > 0 && emailCoveredByDomains(row.email, domains);
    const secondFactor =
      row.has_passkey === 1 ? "passkey" : singleSignOn ? "single sign-on" : "none";
    const missing = rules.requireSecondFactor && secondFactor === "none" ? [MISSING_PASSKEY] : [];
    people.push({
      username: row.username,
      access: row.access,
      self: row.id === callerId,
      kind: "person",
      meetsSignInRules: missing.length === 0,
      secondFactor,
      singleSignOn,
      missing,
    });
  }
  return { rules, people, truncated };
}
