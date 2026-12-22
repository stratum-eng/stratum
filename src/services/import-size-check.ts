import {
  FALLBACK_DEFAULT_BRANCH,
  getProvider,
  githubProvider,
  type ProviderAuthEnv,
  parseRepoUrl,
  resolveAuthConfig,
  type TreeFile,
  type TreeSizes,
} from "../storage/git-providers";
/**
 * Checks a repository against Cloudflare Artifacts' limits before Stratum
 * imports it (SI-48), from what the provider's API reports, without cloning.
 *
 * Artifacts holds at most 1 GB per repository created on or after
 * 2026-09-29 (every import creates a new one) and refuses any file over
 * 32 MiB (https://developers.cloudflare.com/artifacts/platform/limits/).
 * Without this check an import over either limit starts, fails partway, and
 * leaves the person a raw Artifacts error.
 *
 * Fail-open: when the provider can't be asked (an unknown host, a rate limit,
 * a timeout) the import goes ahead unchecked, as the default-branch lookup it
 * replaces did. A refusal is only ever based on a size the provider reported.
 */
import type { GitHubPrincipal } from "../storage/github-installations";
import type { Logger } from "../utils/logger";

/** Storage per Artifacts repository created on or after 2026-09-29. */
export const ARTIFACTS_REPO_LIMIT_BYTES = 1_000_000_000;
/** Storage per repository for repositories created before 2026-09-29. */
export const ARTIFACTS_LEGACY_REPO_LIMIT_BYTES = 10_000_000_000;
/** Repositories created from this time on hold {@link ARTIFACTS_REPO_LIMIT_BYTES}. */
export const ARTIFACTS_REPO_LIMIT_SINCE = "2026-09-29T00:00:00.000Z";

/**
 * The storage limit of a repository created at `createdAt` (an ISO timestamp):
 * 1 GB from 2026-09-29, 10 GB before. A project's repository is created with
 * the project, so its creation time stands in for the repository's. An
 * unreadable time gets the lower limit, the one that warns sooner.
 *
 * Only the settings page needs this. Imports keep using
 * {@link ARTIFACTS_REPO_LIMIT_BYTES}, since every import creates a new
 * repository; pushes have no Stratum-side size check (Artifacts itself
 * refuses one over the repository's limit).
 */
export function artifactsRepoLimitBytes(createdAt: string): number {
  const at = Date.parse(createdAt);
  return Number.isFinite(at) && at < Date.parse(ARTIFACTS_REPO_LIMIT_SINCE)
    ? ARTIFACTS_LEGACY_REPO_LIMIT_BYTES
    : ARTIFACTS_REPO_LIMIT_BYTES;
}

/** Largest single file Artifacts accepts. */
export const ARTIFACTS_FILE_LIMIT_BYTES = 32 * 1024 * 1024;
/** Share of the repository limit at which a full-history import is flagged. */
export const REPO_SIZE_WARN_RATIO = 0.8;
/** How many oversized files the result names; the rest are counted. */
export const MAX_NAMED_FILES = 10;

/** Each provider call on this path is bounded: it runs inline on the request. */
const METADATA_TIMEOUT_MS = 5_000;
const TREE_TIMEOUT_MS = 8_000;

/**
 * - `fits`: every limit checked passes.
 * - `warn`: it may not fit, or part of it couldn't be checked; the import can
 *   go ahead if the person chooses.
 * - `too_big`: a reported size is over a limit; the import is refused.
 * - `unchecked`: the provider couldn't be asked; the import goes ahead.
 */
export type ImportSizeVerdict = "fits" | "warn" | "too_big" | "unchecked";

export interface ImportSizeCheck {
  verdict: ImportSizeVerdict;
  /** One plain sentence: the result. */
  summary: string;
  /** What is over or near a limit, one sentence each. */
  problems: string[];
  /** What the person can do about it, one sentence each. */
  remedies: string[];
  /** The whole repository with all its history, as the provider reports it. */
  historyBytes?: number;
  /** Files at the branch tip over the per-file limit, largest first. */
  oversizedFiles: TreeFile[];
}

/** What the provider told us about the repository. */
export interface SourceSizeFacts {
  historyBytes?: number;
  tip?: TreeSizes;
}

/** "1.4 GB", "850 MB", "12 KB": decimal units, as the repository limit is stated. */
export function formatRepoBytes(bytes: number): string {
  if (bytes >= 1e9) return `${trimNumber(bytes / 1e9)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** "48 MiB": binary units, as the per-file limit is stated. */
export function formatFileBytes(bytes: number): string {
  return `${trimNumber(bytes / (1024 * 1024))} MiB`;
}

/**
 * One decimal, rounded up, with a trailing ".0" dropped. Rounding up means a
 * size just over a limit never reads as the limit itself ("32.1 MiB", not
 * "32 MiB", for a file refused at 32.01 MiB).
 */
function trimNumber(n: number): string {
  return String(Math.ceil(n * 10 - 1e-9) / 10);
}

function fileList(files: TreeFile[]): string {
  const named = files
    .slice(0, MAX_NAMED_FILES)
    .map((f) => `${f.path} (${formatFileBytes(f.bytes)})`);
  const rest = files.length - named.length;
  return rest > 0 ? `${named.join(", ")} and ${rest} more` : named.join(", ");
}

/**
 * Judges the reported sizes against the limits. Pure, so every branch of the
 * wording is testable without a provider.
 *
 * `depth` is the clone depth the import will use: 0 or less means full
 * history. A shallow import holds less than the provider's whole-history size,
 * so that size can rule a shallow import in but never out.
 */
export function assessImportSize(facts: SourceSizeFacts, depth: number): ImportSizeCheck {
  const { historyBytes, tip } = facts;
  const fullHistory = depth <= 0;
  const oversizedFiles = (tip?.largeFiles ?? []).filter(
    (f) => f.bytes > ARTIFACTS_FILE_LIMIT_BYTES,
  );
  const base = {
    ...(historyBytes !== undefined ? { historyBytes } : {}),
    oversizedFiles,
  };

  if (historyBytes === undefined && tip === undefined) {
    return {
      ...base,
      verdict: "unchecked",
      summary:
        "We couldn't check this repository's size, so the import goes ahead without the check.",
      problems: [],
      remedies: [],
    };
  }

  const problems: string[] = [];
  const remedies: string[] = [];

  if (oversizedFiles.length > 0) {
    const count = oversizedFiles.length;
    problems.push(
      `${count === 1 ? "One file is" : `${count} files are`} over the ${formatFileBytes(ARTIFACTS_FILE_LIMIT_BYTES)} limit for a single file: ${fileList(oversizedFiles)}.`,
    );
    remedies.push(
      `Remove ${count === 1 ? "that file" : "those files"} from the branch, or move ${count === 1 ? "it" : "them"} to Git LFS or a release download, then import again.`,
      "Or import a different branch that doesn't have them.",
    );
  }
  if (fullHistory && historyBytes !== undefined && historyBytes > ARTIFACTS_REPO_LIMIT_BYTES) {
    problems.push(
      `With its full history it is about ${formatRepoBytes(historyBytes)}, and a Stratum repository holds at most ${formatRepoBytes(ARTIFACTS_REPO_LIMIT_BYTES)}.`,
    );
    remedies.push(
      "Import recent history only: leave the depth out to get the latest 10 commits, or pick a depth.",
    );
  }
  if (problems.length > 0) {
    return {
      ...base,
      verdict: "too_big",
      summary: "This repository is too big to import into Stratum.",
      problems,
      remedies,
    };
  }

  const warnAt = ARTIFACTS_REPO_LIMIT_BYTES * REPO_SIZE_WARN_RATIO;
  if (fullHistory && historyBytes !== undefined && historyBytes >= warnAt) {
    problems.push(
      `With its full history it is about ${formatRepoBytes(historyBytes)}, close to the ${formatRepoBytes(ARTIFACTS_REPO_LIMIT_BYTES)} a Stratum repository holds, so there is little room for it to grow.`,
    );
    remedies.push("Import recent history only to leave room, or import anyway.");
  }
  if (
    !fullHistory &&
    historyBytes !== undefined &&
    historyBytes > ARTIFACTS_REPO_LIMIT_BYTES &&
    (tip === undefined || tip.truncated || tip.totalBytes >= warnAt)
  ) {
    problems.push(
      `With its full history it is about ${formatRepoBytes(historyBytes)}, over the ${formatRepoBytes(ARTIFACTS_REPO_LIMIT_BYTES)} a Stratum repository holds. Only the latest ${depth} ${depth === 1 ? "commit is" : "commits are"} imported, which is smaller, but we couldn't confirm it fits.`,
    );
    remedies.push(
      "Import anyway and watch the import, or move large files out of the repository first.",
    );
  }
  if (tip?.truncated) {
    problems.push(
      `It has more files than GitHub lists at once (over ${tip.fileCount.toLocaleString("en-US")}), so we couldn't check each one against the ${formatFileBytes(ARTIFACTS_FILE_LIMIT_BYTES)} limit for a single file.`,
    );
    remedies.push(
      "Import anyway; if a file is over the limit the import stops and says which limit it hit.",
    );
  }
  if (problems.length > 0) {
    return {
      ...base,
      verdict: "warn",
      summary: "This repository might not fit in Stratum.",
      problems,
      remedies: [...new Set(remedies)],
    };
  }

  const parts: string[] = [];
  if (historyBytes !== undefined) {
    if (fullHistory) {
      parts.push(
        `it is about ${formatRepoBytes(historyBytes)} of the ${formatRepoBytes(ARTIFACTS_REPO_LIMIT_BYTES)} limit`,
      );
    } else if (historyBytes <= ARTIFACTS_REPO_LIMIT_BYTES) {
      // A shallow import holds less than the whole history, so this is proven.
      parts.push(`it is under the ${formatRepoBytes(ARTIFACTS_REPO_LIMIT_BYTES)} limit`);
    } else if (tip !== undefined) {
      // Only the tip was measured: older commits inside the depth can add
      // files that are no longer there, so say what was measured, not more.
      parts.push(
        `its latest files add up to about ${formatRepoBytes(tip.totalBytes)}, and only the latest ${depth} ${depth === 1 ? "commit is" : "commits are"} imported, so it should be under the ${formatRepoBytes(ARTIFACTS_REPO_LIMIT_BYTES)} limit`,
      );
    }
  }
  if (tip !== undefined) {
    parts.push(`no file is over ${formatFileBytes(ARTIFACTS_FILE_LIMIT_BYTES)}`);
  }
  return {
    ...base,
    verdict: "fits",
    summary: `This repository fits: ${parts.join(", and ")}.`,
    problems: [],
    remedies: [],
  };
}

/** The branch to import and what the size check found. */
export interface ImportSourceInspection {
  branch: string;
  sizeCheck: ImportSizeCheck;
  /**
   * What the provider said about the repository (SI-226): `private` or
   * `public` from its metadata, `not_found` when it answered 404 (a private
   * repository the credential used can't see looks the same as a missing one),
   * and absent when the lookup failed for another reason.
   */
  sourceVisibility?: "private" | "public" | "not_found";
}

/**
 * Resolves the branch to import (the requested one, else the provider's
 * default, else "main") and checks the repository's size, with one metadata
 * call and, for GitHub, one tree listing. Never throws.
 */
export async function inspectImportSource(
  url: string,
  requestedBranch: string | undefined,
  depth: number,
  env: ProviderAuthEnv,
  logger: Logger,
  /** Who the import is for: the owner the new project will have. */
  principal: GitHubPrincipal | null = null,
): Promise<ImportSourceInspection> {
  const parsed = parseRepoUrl(url);
  if (!parsed) {
    logger.warn("Import size check: unrecognized repository URL", { url });
    return {
      branch: requestedBranch ?? FALLBACK_DEFAULT_BRANCH,
      sizeCheck: assessImportSize({}, depth),
    };
  }
  const { owner, repo } = parsed.info;

  let auth: Awaited<ReturnType<typeof resolveAuthConfig>>;
  try {
    auth = await resolveAuthConfig(parsed.provider, parsed.info, principal, env, logger);
  } catch (error) {
    logger.warn("Import size check: could not resolve provider credentials", {
      url,
      error: error instanceof Error ? error.message : String(error),
    });
    auth = undefined;
  }

  let historyBytes: number | undefined;
  let defaultBranch: string | undefined;
  let sourceVisibility: ImportSourceInspection["sourceVisibility"];
  try {
    const metadata = await getProvider(parsed.provider).getRepoMetadata(
      owner,
      repo,
      auth,
      logger,
      AbortSignal.timeout(METADATA_TIMEOUT_MS),
    );
    if (metadata.success && metadata.data) {
      sourceVisibility = metadata.data.isPrivate ? "private" : "public";
      defaultBranch = metadata.data.defaultBranch || undefined;
      // Providers report kilobytes (GitHub: KiB of packed objects).
      if (typeof metadata.data.size === "number" && metadata.data.size >= 0) {
        historyBytes = metadata.data.size * 1024;
      }
    } else {
      if (metadata.statusCode === 404) sourceVisibility = "not_found";
      logger.warn("Import size check: provider metadata lookup failed", {
        url,
        provider: parsed.provider,
        error: metadata.error,
      });
    }
  } catch (error) {
    logger.warn("Import size check: provider metadata lookup threw", {
      url,
      provider: parsed.provider,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const branch = requestedBranch ?? defaultBranch ?? FALLBACK_DEFAULT_BRANCH;
  if (requestedBranch === undefined && defaultBranch === undefined) {
    logger.warn("Import size check: default branch unknown, falling back to 'main'", { url });
  }

  let tip: TreeSizes | undefined;
  if (parsed.provider === "github") {
    try {
      const tree = await githubProvider.getTreeSizes(
        owner,
        repo,
        branch,
        ARTIFACTS_FILE_LIMIT_BYTES,
        auth,
        logger,
        AbortSignal.timeout(TREE_TIMEOUT_MS),
      );
      if (tree.success && tree.data) {
        tip = tree.data;
      } else {
        logger.warn("Import size check: tree listing failed", { url, branch, error: tree.error });
      }
    } catch (error) {
      logger.warn("Import size check: tree listing threw", {
        url,
        branch,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const sizeCheck = assessImportSize(
    { ...(historyBytes !== undefined ? { historyBytes } : {}), ...(tip ? { tip } : {}) },
    depth,
  );
  logger.info("Import size check", {
    url,
    branch,
    depth,
    verdict: sizeCheck.verdict,
    historyBytes,
    tipBytes: tip?.totalBytes,
    oversizedFiles: sizeCheck.oversizedFiles.length,
  });
  return { branch, sizeCheck, ...(sourceVisibility !== undefined ? { sourceVisibility } : {}) };
}

/** One message carrying the whole result, for an API or MCP caller's `error`. */
export function describeImportSizeCheck(check: ImportSizeCheck): string {
  return [check.summary, ...check.problems, ...check.remedies].join(" ");
}
