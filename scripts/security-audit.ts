/**
 * The rules behind the "Dependency audit" check: which npm advisories fail the
 * build, and how an advisory we have looked at and accepted is allowed for a
 * while.
 *
 * Pure (no I/O) so tests/security-audit.test.ts can exercise it directly. The
 * runner is scripts/security-audit-check.ts; the workflow is
 * .github/workflows/security.yml; accepted advisories live in
 * .github/audit-allowlist.json.
 */

/** Severities that fail the check. Moderate and low are reported, never blocking. */
export const BLOCKING_SEVERITIES: ReadonlySet<string> = new Set(["high", "critical"]);

/** The longest an allowlist entry may run before someone has to look again. */
export const MAX_ALLOW_DAYS = 120;

export interface Advisory {
  /** GHSA id taken from the advisory URL, e.g. GHSA-xxxx-xxxx-xxxx. */
  id: string;
  /** The vulnerable package. */
  name: string;
  severity: string;
  title: string;
  url: string;
  /** The vulnerable version range. */
  range: string;
  /** Package directories (".", "cli", ...) whose lockfile resolves it. */
  dirs: string[];
}

export interface AllowEntry {
  id: string;
  package: string;
  /** Directories it is allowed in. Omitted means every audited directory. */
  dirs?: string[];
  reason: string;
  /** Last day (YYYY-MM-DD, UTC) the entry counts. */
  expires: string;
}

export interface AuditResult {
  /** Blocking advisories with no live allowlist entry. */
  failing: Advisory[];
  /** Blocking advisories covered by a live entry. */
  allowed: { advisory: Advisory; entry: AllowEntry }[];
  /** Moderate and low advisories, for the summary only. */
  reported: Advisory[];
  /** Entries past their date: they no longer allow anything, and they fail the check. */
  expired: AllowEntry[];
  /** Entries that matched nothing, so can be deleted. Reported, never blocking. */
  unused: AllowEntry[];
  /** Malformed entries. They fail the check, so a typo never silently allows. */
  invalid: { entry: unknown; problem: string }[];
  ok: boolean;
}

const GHSA = /GHSA(-[23456789cfghjmpqrvwx]{4}){3}/;
/** A whole value that is a GHSA id, for allowlist entries; GHSA alone finds one inside a URL. */
const GHSA_ID = new RegExp(`^${GHSA.source}$`);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

interface NpmVia {
  name?: unknown;
  title?: unknown;
  url?: unknown;
  severity?: unknown;
  range?: unknown;
}

/**
 * Reads the advisories out of one `npm audit --json` report (npm 7+ format).
 * A package listed only because a dependency of it is vulnerable carries a
 * string in `via`; only the advisory objects are counted, so each advisory is
 * listed once, under the package it is actually in.
 */
export function advisoriesFromReport(report: unknown, dir: string): Advisory[] {
  const vulnerabilities =
    report && typeof report === "object" && "vulnerabilities" in report
      ? (report as { vulnerabilities: unknown }).vulnerabilities
      : null;
  if (!vulnerabilities || typeof vulnerabilities !== "object") return [];
  const found = new Map<string, Advisory>();
  for (const entry of Object.values(vulnerabilities as Record<string, unknown>)) {
    const via = entry && typeof entry === "object" ? (entry as { via?: unknown }).via : null;
    if (!Array.isArray(via)) continue;
    for (const item of via as unknown[]) {
      if (!item || typeof item !== "object") continue;
      const v = item as NpmVia;
      const url = typeof v.url === "string" ? v.url : "";
      const id = GHSA.exec(url)?.[0] ?? url;
      const name = typeof v.name === "string" ? v.name : "";
      if (!id || !name) continue;
      const key = `${id} ${name}`;
      if (found.has(key)) continue;
      found.set(key, {
        id,
        name,
        severity: typeof v.severity === "string" ? v.severity : "unknown",
        title: typeof v.title === "string" ? v.title : "",
        url,
        range: typeof v.range === "string" ? v.range : "",
        dirs: [dir],
      });
    }
  }
  return [...found.values()];
}

/** Merges the same advisory found in several directories into one row. */
export function mergeAdvisories(lists: Advisory[][]): Advisory[] {
  const merged = new Map<string, Advisory>();
  for (const advisory of lists.flat()) {
    const key = `${advisory.id} ${advisory.name}`;
    const existing = merged.get(key);
    if (existing) {
      for (const dir of advisory.dirs) if (!existing.dirs.includes(dir)) existing.dirs.push(dir);
    } else {
      merged.set(key, { ...advisory, dirs: [...advisory.dirs] });
    }
  }
  return [...merged.values()].sort(
    (a, b) => severityRank(b.severity) - severityRank(a.severity) || a.id.localeCompare(b.id),
  );
}

function severityRank(severity: string): number {
  return ["low", "moderate", "high", "critical"].indexOf(severity);
}

/** Checks one allowlist entry's shape. Returns the problem, or null when it is usable. */
export function validateEntry(entry: unknown, today: string): string | null {
  if (!entry || typeof entry !== "object") return "not an object";
  const e = entry as Record<string, unknown>;
  if (typeof e.id !== "string" || !GHSA_ID.test(e.id)) return "id must be a GHSA id";
  if (typeof e.package !== "string" || e.package === "") return "package is required";
  if (typeof e.reason !== "string" || e.reason.trim().length < 20)
    return "reason must say why the advisory does not affect us (20+ characters)";
  if (e.dirs !== undefined && (!Array.isArray(e.dirs) || e.dirs.some((d) => typeof d !== "string")))
    return "dirs must be a list of directory names";
  // Date.parse rolls an impossible day over (2027-02-30 becomes March 2), so
  // the parsed date must print back as the same string.
  if (
    typeof e.expires !== "string" ||
    !DATE.test(e.expires) ||
    Number.isNaN(Date.parse(e.expires)) ||
    new Date(e.expires).toISOString().slice(0, 10) !== e.expires
  )
    return "expires must be a real YYYY-MM-DD date";
  const days = (Date.parse(e.expires) - Date.parse(today)) / 86_400_000;
  if (days > MAX_ALLOW_DAYS) return `expires is more than ${MAX_ALLOW_DAYS} days away`;
  return null;
}

function covers(entry: AllowEntry, advisory: Advisory): boolean {
  if (entry.id !== advisory.id || entry.package !== advisory.name) return false;
  if (!entry.dirs) return true;
  return advisory.dirs.every((dir) => entry.dirs?.includes(dir));
}

/**
 * Applies the allowlist to the advisories found.
 *
 * @param today the current UTC date as YYYY-MM-DD; an entry counts through its
 *   `expires` day.
 */
export function evaluateAudit(
  advisories: Advisory[],
  allowlist: unknown[],
  today: string,
): AuditResult {
  const invalid: AuditResult["invalid"] = [];
  const live: AllowEntry[] = [];
  const expired: AllowEntry[] = [];
  for (const raw of allowlist) {
    const problem = validateEntry(raw, today);
    if (problem) {
      invalid.push({ entry: raw, problem });
      continue;
    }
    const entry = raw as AllowEntry;
    if (entry.expires < today) expired.push(entry);
    else live.push(entry);
  }

  const failing: Advisory[] = [];
  const allowed: AuditResult["allowed"] = [];
  const reported: Advisory[] = [];
  const used = new Set<AllowEntry>();
  for (const advisory of advisories) {
    if (!BLOCKING_SEVERITIES.has(advisory.severity)) {
      reported.push(advisory);
      continue;
    }
    const entry = live.find((candidate) => covers(candidate, advisory));
    if (entry) {
      used.add(entry);
      allowed.push({ advisory, entry });
    } else {
      failing.push(advisory);
    }
  }
  const unused = live.filter((entry) => !used.has(entry));
  return {
    failing,
    allowed,
    reported,
    expired,
    unused,
    invalid,
    ok: failing.length === 0 && expired.length === 0 && invalid.length === 0,
  };
}
