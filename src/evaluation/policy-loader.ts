import YAML from "yaml";
import { sanitizeDeploys } from "../deploy/config";
import { readFileFromRepo } from "../storage/git-ops";
import { readFilesAtBranchNative } from "../storage/native-reads";
import type { ArtifactsNamespace } from "../types";
import { defaultLogger, type Logger } from "../utils/logger";
import { CI_CONFIG_PATH, type CiConfig, ciStepNames, parseCiConfig } from "./ci-config";
import { diffFilePaths } from "./diff-lines";
import {
  CHECK_NAME_PATTERN,
  CHECK_NAME_RULE,
  GITHUB_CHECK_NAME_PATTERN,
  GITHUB_CHECK_NAME_RULE,
  MAX_CHECK_DEADLINE_MS,
  MAX_CHECK_NAMES,
  MAX_COMMAND_LENGTH,
  MAX_LLM_TIMEOUT_MS,
  MAX_PHASE_TIMEOUT_MS,
  MAX_TOTAL_BUDGET_MS,
  MIN_CHECK_DEADLINE_MS,
  MIN_LLM_TIMEOUT_MS,
  MIN_PHASE_TIMEOUT_MS,
  MIN_TOTAL_BUDGET_MS,
} from "./limits";
import type { LlmProviderCatalog } from "./llm-providers";
import { isUsableModelId } from "./model-id";
import {
  REVIEW_FILE_PATH,
  sanitizeReviewConfig,
  withReviewFile,
  withReviewNote,
} from "./review-guidance";
import { isSigningSecretName, SIGNING_SECRET_NAME_RULE } from "./signing-secret";
import {
  type ChecksEvaluatorConfig,
  type EvalPolicy,
  type EvaluatorConfig,
  type GitHubChecksEvaluatorConfig,
  LLM_BLOCK_SEVERITIES,
  LLM_REASONING_EFFORTS,
  type LlmBlockSeverity,
  type LlmEvaluatorConfig,
  type LlmReasoningEffort,
  type MergePolicy,
  type SandboxEvaluatorConfig,
} from "./types";

const DEFAULT_POLICY: EvalPolicy = {
  evaluators: [{ type: "diff" }],
  requireAll: true,
  minScore: 0.7,
};

/**
 * Repo files that define merge protection. A change that edits one of these is
 * altering the gate itself, so the merge path treats it specially (SA-3): such a
 * change requires a human approval and cannot be force-merged, so a writer can't
 * silently relax protection for later changes.
 *
 * `.stratum/ci.yaml` is one of them because every step it lists is a required
 * check by default (#415): dropping a step, or marking it optional, relaxes
 * the gate exactly as editing `merge.requiredChecks` would.
 *
 * `.stratum/review.md` is one because it steers the AI review (SI-37): a change
 * that rewrote it could tell the reviewer to stop looking for what it hides.
 */
export const PROTECTED_CONFIG_FILES = [
  ".stratum/policy.yaml",
  "stratum.config.json",
  CI_CONFIG_PATH,
  REVIEW_FILE_PATH,
] as const;

/**
 * Most `evaluators:` entries one policy file may declare.
 *
 * The `deploys:` sibling has had `MAX_DEPLOY_ENTRIES` from the start and for
 * the same reason, which applies at least as strongly here: every entry runs
 * inside one Worker invocation, sharing its CPU, memory and subrequest budget,
 * and an `llm` or `webhook` entry is an outbound call. Without a cap a policy
 * file amplifies one merge into an unbounded number of provider requests.
 *
 * Unlike a rejected deploy entry this fails the whole file closed, the way
 * every other unusable evaluator entry does: an evaluator is a gate, and
 * quietly running the first sixteen of a hundred gates is not "most of the
 * policy", it is a policy nobody wrote.
 */
export const MAX_EVALUATOR_ENTRIES = 16;

/**
 * Most `llm` entries one policy file may declare.
 *
 * One, because two cannot be resolved: `LLMEvaluator` reads the first entry's
 * model and threshold while `buildEvaluators` builds an evaluator for every
 * entry, so `[{llm}, {llm, provider: x}]` used to mean two runs on the
 * operator's Workers AI bill from a policy that asked for one on its own key.
 * Rejecting the file is the only answer that does not silently pick one.
 */
const MAX_LLM_ENTRIES = 1;

/**
 * The operator's provider allowlist, as the policy parser sees it.
 *
 * Defaulted to empty rather than made required so a caller that forgets to pass
 * one blocks BYOK policies instead of admitting them: an empty catalog resolves
 * no provider name, and an unresolved name fails the file closed.
 */
const NO_PROVIDERS: LlmProviderCatalog = new Map();

const NO_EXTERNAL_CHECKS: ReadonlySet<string> = new Set();

/**
 * Does a unified diff modify a protected merge-protection config file?
 *
 * Read from the diff's real file headers only (Stratum issue #9), by the
 * position rule the secret scanner has used since GitHub #296. A substring
 * test matched `diff --git a/.stratum/policy.yaml b/.stratum/policy.yaml`
 * anywhere, so a test fixture or a doc that shows a policy diff, arriving as
 * an added line with "+" in front of it, flagged the change as editing the
 * file: an approval it did not need, and a promotion only a person could make.
 * A header names the file on either side, so a deletion counts as well.
 */
export function diffTouchesProtectedConfig(diff: string): boolean {
  const protectedPaths: ReadonlySet<string> = new Set(PROTECTED_CONFIG_FILES);
  return diffFilePaths(diff).some((path) => protectedPaths.has(path));
}

/**
 * Does a unified diff add, change or delete anything under `.github/` (SI-301)?
 *
 * A pull request from a branch of the repository runs that branch's own
 * workflow files, with the repository's secrets. So in forge mode a change
 * that edits them is not pushed to GitHub for its checks on an agent's say-so,
 * and needs a human approval to merge. Read from the diff's real file headers,
 * by the rule {@link diffTouchesProtectedConfig} uses.
 */
export function diffTouchesGitHubConfig(diff: string): boolean {
  return diffFilePaths(diff).some((path) => path.startsWith(".github/"));
}

/** Outcome of parsing policy-file bytes: the file either yields a policy or it does not. */
export type PolicyParse =
  { status: "ok"; policy: EvalPolicy } | { status: "malformed"; reason: string };

/** What reading one file off the base branch produced. */
type BaseFileRead =
  | { status: "found"; content: string }
  /** The repository was read and the file is not in it. */
  | { status: "missing" }
  /** The read itself failed, so nothing is known about the file. */
  | { status: "failed"; reason: string };

/**
 * Read one config file from the base branch, keeping "it is not there" apart
 * from "the read failed". `readFileFromRepo` reports a file that is not in
 * the tree as `FS_ERROR`; a failed clone, or a read that failed for any other
 * reason, carries a different code and is a failure here.
 */
async function readBaseFile(
  remote: string,
  token: string,
  path: string,
  logger: Logger,
  branch: string,
): Promise<BaseFileRead> {
  try {
    const result = await readFileFromRepo(remote, token, path, logger, branch);
    if (!result.success) {
      // `FS_ERROR` is what a successful clone without the file answers, and
      // only that; `NOT_FOUND` says the same thing in so many words.
      const code = (result.error as { code?: unknown }).code;
      if (code === "FS_ERROR" || code === "NOT_FOUND") return { status: "missing" };
      return { status: "failed", reason: result.error.message };
    }
    if (result.data === null || result.data === undefined) return { status: "missing" };
    return { status: "found", content: result.data };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    logger.warn("Config file read threw", { path, error: reason });
    return { status: "failed", reason };
  }
}

/**
 * What reading an organization's default policy produced (SI-388): none set,
 * its YAML text, or a read that failed and so says nothing about it.
 */
export type OrgDefaultPolicyRead =
  { status: "none" } | { status: "found"; content: string } | { status: "failed"; reason: string };

/** The words a configError uses for an organization's default policy. */
export const ORG_DEFAULT_POLICY_NAME = "Your organization's default policy";

/** The files {@link loadPolicy} reads off the base branch. */
const POLICY_YAML_PATH = ".stratum/policy.yaml";
const POLICY_JSON_PATH = "stratum.config.json";

/**
 * The base branch's policy files, all read natively at one commit, or null
 * when the native read failed and each file is to be read by cloning instead.
 */
async function readPolicyFilesNative(
  artifacts: ArtifactsNamespace,
  remote: string,
  logger: Logger,
  branch: string,
): Promise<Map<string, BaseFileRead> | null> {
  const paths = [POLICY_YAML_PATH, CI_CONFIG_PATH, POLICY_JSON_PATH, REVIEW_FILE_PATH];
  const read = await readFilesAtBranchNative(artifacts, remote, paths, logger, branch).catch(
    (error: unknown) => ({
      success: false as const,
      error: error instanceof Error ? error : new Error(String(error)),
    }),
  );
  if (!read.success) {
    logger.warn("Falling back to clones to read the policy", { remote, branch });
    return null;
  }
  return new Map(
    paths.map((path): [string, BaseFileRead] => {
      const content = read.data.files.get(path) ?? null;
      return [path, content === null ? { status: "missing" } : { status: "found", content }];
    }),
  );
}

export async function loadPolicy(
  remote: string,
  token: string,
  logger: Logger,
  branch = "main",
  /** Operator-configured LLM providers a policy may select from. Omitted means
   * none are configured, so any policy naming one fails closed. */
  providers: LlmProviderCatalog = NO_PROVIDERS,
  options: {
    /**
     * Read the files through the Artifacts binding's native reads, without a
     * clone; a failed native read falls back to cloning. Each clone of a
     * project costs tens of MB in a 128 MB isolate, and this used to make two.
     */
    artifacts?: ArtifactsNamespace;
    /**
     * The project's organization's default policy (SI-388), read only when the
     * base branch has no policy file at all. Absent for a project outside any
     * organization, which then keeps the defaults as before.
     */
    orgDefault?: () => Promise<OrgDefaultPolicyRead>;
  } = {},
): Promise<EvalPolicy> {
  const native =
    options.artifacts !== undefined
      ? await readPolicyFilesNative(options.artifacts, remote, logger, branch)
      : null;
  const readFile = (path: string): Promise<BaseFileRead> => {
    const held = native?.get(path);
    return held !== undefined
      ? Promise.resolve(held)
      : readBaseFile(remote, token, path, logger, branch);
  };

  // Started together because each clone-path read is its own clone; the policy
  // read is started FIRST so it stays the first repository read a caller observes.
  const yamlRead = readFile(POLICY_YAML_PATH);
  const ciRead = readFile(CI_CONFIG_PATH);
  const [yamlFile, ciFile] = await Promise.all([yamlRead, ciRead]);

  // The CI file is parsed before the policy because the policy's
  // `merge.requiredChecks` may name a CI step, and the parser refuses a name
  // nothing declares.
  const ci = ciFile.status === "found" ? await parseCiConfig(ciFile.content) : undefined;
  // `null` switches the "requiredChecks names an undeclared check" refusal
  // off: with a CI file that is unreadable or invalid the step names are
  // unknown, and reporting a second, derived error would bury the real one.
  const stepNames: ReadonlySet<string> | null =
    ci === undefined
      ? ciFile.status === "failed"
        ? null
        : new Set()
      : ci.status === "ok"
        ? new Set(ciStepNames(ci.config))
        : null;

  let repositoryReadable = yamlFile.status !== "failed";
  let policy: EvalPolicy | undefined;
  // Both files read and neither there (SI-228). A failed read leaves it unset.
  let absent = false;
  if (yamlFile.status === "found") {
    const parsed = parsePolicyContent(yamlFile.content, "yaml", logger, providers, stepNames);
    policy =
      parsed.status === "ok"
        ? parsed.policy
        : malformedPolicy(".stratum/policy.yaml", parsed.reason, logger);
  } else {
    const jsonFile = await readFile(POLICY_JSON_PATH);
    repositoryReadable = repositoryReadable || jsonFile.status !== "failed";
    if (jsonFile.status === "found") {
      const parsed = parsePolicyContent(jsonFile.content, "json", logger, providers, stepNames);
      policy =
        parsed.status === "ok"
          ? parsed.policy
          : malformedPolicy("stratum.config.json", parsed.reason, logger);
    } else if (jsonFile.status === "missing") {
      absent = yamlFile.status === "missing";
    } else if (jsonFile.status === "failed") {
      // Same treatment, and the same single trace, as a failed YAML read below.
      logger.warn("Policy load failed; treating as absent", {
        path: "stratum.config.json",
        error: jsonFile.reason,
      });
    }
  }
  // A failed policy read is still treated as "no policy file", as it always
  // has been — the log line is the only trace of it.
  if (yamlFile.status === "failed") {
    logger.warn("Policy load failed; treating as absent", {
      path: ".stratum/policy.yaml",
      error: yamlFile.reason,
    });
  }

  if (policy !== undefined) {
    policy = { ...policy, source: "repository" };
  } else if (absent && options.orgDefault !== undefined) {
    // Only where the repository has no policy file: its own file always wins
    // entirely, and the two are never merged.
    policy = await orgDefaultPolicy(options.orgDefault, logger, providers, stepNames);
  }

  const base: EvalPolicy = policy ?? {
    ...DEFAULT_POLICY,
    evaluators: [{ type: "diff" }],
    ...(absent ? { absent: true as const, source: "none" as const } : {}),
  };
  const withCi = attachCiConfig(base, ciFile, ci, repositoryReadable, logger);
  return attachReviewFile(withCi, readFile, logger);
}

/**
 * The organization's default policy, parsed with the very rules a repository
 * file is (SI-388), so it can do nothing a repository file can't: the same
 * evaluator limits, the same provider allowlist and the same check names.
 *
 * One that is set but can't be read, or no longer parses (an operator removed
 * the provider it names, say), fails the merge gate closed exactly as a broken
 * repository file does: the gates the org's admins meant to apply are not
 * quietly dropped for the permissive defaults. `deploys` never comes from a
 * default: a deploy target belongs to one repository.
 */
async function orgDefaultPolicy(
  read: () => Promise<OrgDefaultPolicyRead>,
  logger: Logger,
  providers: LlmProviderCatalog,
  stepNames: ReadonlySet<string> | null,
): Promise<EvalPolicy | undefined> {
  let found: OrgDefaultPolicyRead;
  try {
    found = await read();
  } catch (e) {
    found = { status: "failed", reason: e instanceof Error ? e.message : String(e) };
  }
  if (found.status === "none") return undefined;
  if (found.status === "failed") {
    logger.error("Org default policy unreadable — failing merge gate closed", undefined, {
      reason: found.reason,
    });
    return {
      ...DEFAULT_POLICY,
      evaluators: [{ type: "diff" }],
      configError: `${ORG_DEFAULT_POLICY_NAME} could not be read; merges are blocked until it can be.`,
      source: "org_default",
    };
  }
  const parsed = parsePolicyContent(found.content, "yaml", logger, providers, stepNames);
  if (parsed.status === "malformed") {
    logger.error("Malformed org default policy — failing merge gate closed", undefined, {
      reason: parsed.reason,
    });
    return {
      ...DEFAULT_POLICY,
      evaluators: [{ type: "diff" }],
      configError: `${ORG_DEFAULT_POLICY_NAME} is invalid (${parsed.reason}); merges are blocked until an organization admin fixes it.`,
      source: "org_default",
    };
  }
  const { deploys: _deploys, deployRejections: _rejections, ...gates } = parsed.policy;
  return { ...gates, source: "org_default" };
}

/**
 * Put the base branch's `.stratum/review.md` on the policy's review guidance
 * (SI-37), for a policy that runs the `llm` evaluator. Nothing else reads it.
 *
 * Read from the base, like every file here, so a change cannot write the
 * guidance it is reviewed against. A read that fails is not a gate failure:
 * the review runs without the file and says so, since guidance the reviewer
 * did not see should not vanish without a word.
 */
async function attachReviewFile(
  policy: EvalPolicy,
  readFile: (path: string) => Promise<BaseFileRead>,
  logger: Logger,
): Promise<EvalPolicy> {
  if (policy.configError !== undefined) return policy;
  if (!policy.evaluators.some((entry) => entry.type === "llm")) return policy;
  // On the native path this is already in hand; on the clone path it is a
  // clone of its own, made only for a policy that will use it, and after the
  // others have finished so three clones never share the isolate at once.
  const file = await readFile(REVIEW_FILE_PATH);
  if (file.status === "missing") return policy;
  if (file.status === "failed") {
    logger.warn("Review guidance read failed; reviewing without it", {
      path: REVIEW_FILE_PATH,
      error: file.reason,
    });
    return {
      ...policy,
      review: withReviewNote(
        policy.review,
        `${REVIEW_FILE_PATH} could not be read from the base branch, so this review ran without it.`,
      ),
    };
  }
  const review = withReviewFile(policy.review, file.content);
  return review ? { ...policy, review } : policy;
}

/**
 * Put the base branch's CI steps on the policy, or the reason they could not be
 * read on it as a `configError`.
 *
 * A CI file that is present but unusable fails the merge gate closed, like a
 * malformed policy file: every step in it was a required check, and "no usable
 * file" must not quietly become "no required checks". So does a read that
 * failed while the same repository answered for the policy file — that is a
 * blip on one read, not a repository with no CI. When NOTHING could be read
 * the file's existence is unknown: that is also what an empty repository looks
 * like, which has to stay usable, so the policy is marked `ciUnverified` and
 * the merge gate decides per project — one that has run CI before is refused.
 */
function attachCiConfig(
  policy: EvalPolicy,
  file: BaseFileRead,
  parsed: Awaited<ReturnType<typeof parseCiConfig>> | undefined,
  repositoryReadable: boolean,
  logger: Logger,
): EvalPolicy {
  const blocked = (reason: string): EvalPolicy => {
    logger.error("CI configuration unusable — failing merge gate closed", undefined, {
      path: CI_CONFIG_PATH,
      reason,
    });
    // A policy-file error, when there is one, is the one to show first.
    return policy.configError !== undefined ? policy : { ...policy, configError: reason };
  };

  if (file.status === "missing") return policy;
  if (file.status === "failed") {
    if (!repositoryReadable) {
      // Nothing answered, which is also what an empty repository looks like,
      // so this cannot block every merge. It is recorded as unknown instead:
      // the merge gate refuses every change of a project that has run
      // first-party CI before, until the file can be read again (see
      // `EvalPolicy.ciUnverified`).
      logger.warn("CI configuration load failed with the repository unreadable", {
        error: file.reason,
      });
      return { ...policy, ciUnverified: true };
    }
    return blocked(
      `CI configuration ${CI_CONFIG_PATH} could not be read from the base branch; merges are blocked until it can be.`,
    );
  }
  if (parsed === undefined || parsed.status === "malformed") {
    const reason = parsed?.status === "malformed" ? parsed.reason : "unreadable";
    return blocked(
      `CI configuration ${CI_CONFIG_PATH} is present but invalid (${reason}); merges are blocked until it is fixed.`,
    );
  }

  const ci: CiConfig = parsed.config;
  // A file that only declares a deploy pipeline has no CI steps: the project
  // runs no first-party checks, and is treated exactly as if it had no file.
  if (ci.steps.length === 0) return policy;
  const declared = declaredCheckNames(policy.evaluators).names;
  const clash = ciStepNames(ci).find((name) => declared.has(name));
  if (clash !== undefined) {
    return blocked(
      `CI configuration ${CI_CONFIG_PATH} declares a step named '${clash}', which a 'checks' or 'github_checks' evaluator in the policy file also declares; a check name must belong to exactly one of them. Merges are blocked until one is renamed.`,
    );
  }
  if (declared.size + ci.steps.length > MAX_CHECK_NAMES) {
    return blocked(
      `CI configuration ${CI_CONFIG_PATH} and the policy file together declare ${declared.size + ci.steps.length} check names; at most ${MAX_CHECK_NAMES} are allowed. Merges are blocked until that is fixed.`,
    );
  }
  return { ...policy, ci };
}

/**
 * A policy file was present but unparseable. Do NOT silently fall back to the
 * permissive default — log loudly and carry a configError so the merge gate
 * fails closed until the file is fixed. Evaluation still runs (on the default
 * evaluators) so the change flow isn't wholly broken by a typo.
 */
function malformedPolicy(path: string, reason: string, logger: Logger): EvalPolicy {
  const configError = `Policy file ${path} is present but invalid (${reason}); merges are blocked until it is fixed.`;
  logger.error("Malformed policy file — failing merge gate closed", undefined, { path, reason });
  return {
    ...DEFAULT_POLICY,
    configError,
    // A malformed file has no usable `deploys`, and leaving that as an absent
    // field would mean a single YAML typo silently stops production updating —
    // the quietest possible failure. Deliberately *not* salvaged: the parse
    // failed, so there is no way to tell which half of the file the typo
    // corrupted, and a truncated document can yield a structurally valid
    // `deploys` list that says something the author never wrote. Instead the
    // policy carries one rejection, which the deploy runner persists as a named
    // failed deployment pointing at the file.
    deployRejections: [
      {
        name: null,
        reason: `Policy file ${path} is present but invalid (${reason}); no deploy configuration could be read from it.`,
      },
    ],
  };
}

/**
 * Parse and sanitize the bytes of a policy file.
 *
 * Split out of `loadPolicy` so parsing is separable from fetching: the
 * deploy runner reads the tree *pinned at a merge commit* and must parse the
 * policy out of those bytes. Re-reading via `loadPolicy` would take the branch
 * tip instead, letting a newer policy apply to an older tree.
 *
 * Never throws: a sanitization failure is returned as `malformed`.
 */
export function parsePolicyContent(
  content: string,
  format: "json" | "yaml",
  logger: Logger = defaultLogger,
  providers: LlmProviderCatalog = NO_PROVIDERS,
  /**
   * Check names declared OUTSIDE this file — the steps of the base branch's
   * `.stratum/ci.yaml` — which `merge.requiredChecks` may therefore name.
   * `null` means the caller cannot know them (the deploy runner parses a
   * policy out of a pinned tree and never reads the CI file), and turns the
   * "names an undeclared check" refusal off rather than reject a policy for
   * naming a step this parse was never shown.
   */
  externalCheckNames: ReadonlySet<string> | null = NO_EXTERNAL_CHECKS,
): PolicyParse {
  let parsed: unknown;
  try {
    parsed = format === "json" ? JSON.parse(content) : YAML.parse(content);
  } catch (e) {
    return { status: "malformed", reason: e instanceof Error ? e.message : "parse error" };
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("evaluators" in parsed) ||
    !Array.isArray((parsed as Record<string, unknown>).evaluators)
  ) {
    return { status: "malformed", reason: "missing or non-array 'evaluators'" };
  }

  const raw = parsed as Record<string, unknown>;

  // Sanitization gets its own catch. A throw in here is a statement about
  // *this file* — a YAML alias cycle, say — not a transient read blip, and
  // the caller's "treat as absent" would fall back to the permissive
  // default with no `configError`, silently discarding the file's merge
  // protection. Fail closed instead.
  try {
    const merge = sanitizeMergePolicy(raw.merge);
    const {
      merge: _unsanitized,
      configError: _ce,
      // Destructured out for the same reason `merge` is: the spread below
      // copies whatever the file said into these fields, so leaving them in
      // would hand downstream code the *unsanitized* parsed value, by
      // reference. Both are rebuilt further down.
      deploys: _rawDeploys,
      deployRejections: _rawRejections,
      // `ci` is never read from a policy file. It is attached by `loadPolicy`
      // from `.stratum/ci.yaml` after validation; a `ci:` key written here
      // would otherwise ride the spread onto the policy unvalidated.
      ci: _rawCi,
      // Likewise loader-only: whether the base could be read is not something
      // a policy file gets to assert.
      ciUnverified: _rawCiUnverified,
      // Rebuilt by `sanitizeReviewConfig`; the file's own value never rides
      // the spread, and `review.file` is loader-only (`.stratum/review.md`).
      review: _rawReview,
      // Rebuilt below: only a literal `true` turns it on.
      evaluateOnPush: _rawEvaluateOnPush,
      // Rebuilt below: only the two known values are kept (SI-22).
      promotion: _rawPromotion,
      // Loader-only (SI-228, SI-388): whether the base had a policy file, and
      // where the gates came from, are never a policy file's to assert.
      absent: _rawAbsent,
      source: _rawSource,
      ...policy
    } = {
      ...DEFAULT_POLICY,
      ...(parsed as Partial<EvalPolicy>),
    };

    // Rebuilt rather than taken from the spread: every entry must be a fresh
    // object owned by this policy, so nothing downstream can reach back into
    // the parsed input (or, via `DEFAULT_POLICY`'s own array, into the module
    // default) by mutating what it was handed.
    const declared = raw.evaluators as unknown[];
    if (declared.length > MAX_EVALUATOR_ENTRIES) {
      return {
        status: "malformed",
        reason: `'evaluators' declares ${declared.length} entries; at most ${MAX_EVALUATOR_ENTRIES} are allowed`,
      };
    }

    // Why each dropped entry was dropped, in the file's own terms. Collected
    // rather than only logged because the count alone ("2 unusable entries")
    // is what the merge gate shows the person who has to fix the file, and a
    // count does not name the provider that is not configured.
    const rejections: string[] = [];
    const evaluators = declared
      .map((entry, index) => sanitizeEvaluator(entry, logger, providers, rejections, index))
      .filter((entry): entry is EvaluatorConfig => entry !== null);

    // Any dropped entry fails the gate closed — not just the case where every
    // entry was dropped. An entry the author wrote is a gate they meant to
    // have; silently discarding one while its siblings survive removes that
    // gate and lets the change through on the remaining ones, which is the
    // permissive fallback `malformedPolicy` exists to prevent. A `webhook`
    // whose `url` was typo'd is the concrete case: it used to reach
    // `WebhookEvaluator` and block on an unusable URL.
    //
    // Note this only counts entries that are structurally unusable. An
    // unrecognised `type` is copied through and rejected downstream by
    // `buildEvaluators`, so a policy naming a future evaluator type does not
    // trip this.
    if (evaluators.length < declared.length) {
      const dropped = declared.length - evaluators.length;
      return {
        status: "malformed",
        reason: `${dropped} unusable entr${dropped === 1 ? "y" : "ies"} in 'evaluators'${
          rejections.length > 0 ? `: ${rejections.join("; ")}` : ""
        }`,
      };
    }

    // One `llm` entry, checked here rather than inside `sanitizeLlmConfig`
    // because it is a property of the LIST, not of an entry — and it fails the
    // file closed rather than dropping the extra, so nothing has to decide
    // which of two entries the project meant.
    const llmEntries = evaluators.filter((entry) => entry.type === "llm").length;
    if (llmEntries > MAX_LLM_ENTRIES) {
      return {
        status: "malformed",
        reason: `'evaluators' declares ${llmEntries} 'llm' entries; at most ${MAX_LLM_ENTRIES} is allowed, because a second one would run a second model call on a configuration nothing can choose between`,
      };
    }
    // Check names are the identity `merge.requiredChecks` gates on, so each
    // must belong to exactly one endpoint — and one signing key. Two entries
    // declaring the same name would let either runner report it, which makes
    // "the runner dispatched for this check" unanswerable (#414).
    const declaredChecks = declaredCheckNames(evaluators);
    if (declaredChecks.duplicate !== undefined) {
      return {
        status: "malformed",
        reason: `check '${declaredChecks.duplicate}' is declared by more than one 'checks' or 'github_checks' evaluator; a check name must belong to exactly one`,
      };
    }
    // One `github_checks` entry: all of a change's GitHub checks come from one
    // pull request, so a second entry would only split one list in two.
    if (evaluators.filter((entry) => entry.type === "github_checks").length > 1) {
      return {
        status: "malformed",
        reason: "'evaluators' declares more than one 'github_checks' entry; list every job in one",
      };
    }
    if (declaredChecks.names.size > MAX_CHECK_NAMES) {
      return {
        status: "malformed",
        reason: `'checks' evaluators declare ${declaredChecks.names.size} check names; at most ${MAX_CHECK_NAMES} are allowed`,
      };
    }
    // A required check nothing dispatches could never be satisfied, so the
    // merge is blocked either way. Saying so here names the typo instead of
    // leaving every change waiting on a check that "has not been reported".
    const undeclared =
      externalCheckNames === null
        ? []
        : (merge?.requiredChecks ?? []).filter(
            (name) => !declaredChecks.names.has(name) && !externalCheckNames.has(name),
          );
    if (undeclared.length > 0) {
      return {
        status: "malformed",
        reason: `merge.requiredChecks names ${undeclared
          .map((name) => `'${name}'`)
          .join(", ")}, which no 'checks' or 'github_checks' evaluator declares`,
      };
    }
    policy.evaluators = evaluators;

    // Assigned unconditionally: the spread above already put the *raw* value
    // in `policy.minScore`, so skipping the assignment on rejection would
    // leave it there — and `-Infinity` or the string "-5" both make
    // `score >= minScore` true for every score, disabling the gate.
    policy.minScore = clampScore(raw.minScore, logger) ?? DEFAULT_POLICY.minScore;

    // Rebuilt for the same reason `evaluators` is, and assigned only from the
    // sanitizer's output — never from the spread. A rejected entry does *not*
    // fail the file closed the way a dropped evaluator does; it is carried on
    // the policy so the deploy runner can persist it as a named failed
    // deployment. `sanitizeDeploys` explains why the two differ.
    const { accepted, rejected } = sanitizeDeploys(raw.deploys);

    const sanitized: EvalPolicy = { ...policy };
    if (merge) sanitized.merge = merge;
    if (accepted.length > 0) sanitized.deploys = accepted;
    if (rejected.length > 0) sanitized.deployRejections = rejected;
    // Guidance, not a gate: an unusable part is dropped with a note the
    // review shows, rather than failing the whole file closed.
    const review = sanitizeReviewConfig(raw.review, logger);
    if (review) sanitized.review = review;
    // Spends review budget on every push, so it is on only when the file says
    // exactly `true`; anything else is ignored with a note, never a guess.
    if (raw.evaluateOnPush === true) {
      sanitized.evaluateOnPush = true;
    } else if (raw.evaluateOnPush !== undefined && raw.evaluateOnPush !== false) {
      logger.warn("Policy evaluateOnPush is not true or false; treating it as off", {
        value: forLog(raw.evaluateOnPush),
      });
    }

    // Changes who decides a pull request is ready for review, so only the
    // exact value turns it on; anything else is the default, with a warning.
    const promotion = raw.promotion as unknown;
    if (promotion !== undefined) {
      const openAs =
        promotion !== null && typeof promotion === "object" && !Array.isArray(promotion)
          ? (promotion as Record<string, unknown>).openAs
          : undefined;
      if (openAs === "ready_when_gates_pass" || openAs === "draft") {
        sanitized.promotion = { openAs };
      } else {
        logger.warn("Policy promotion.openAs is not draft or ready_when_gates_pass; using draft", {
          value: forLog(openAs),
        });
      }
    }

    return { status: "ok", policy: sanitized };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    logger.error("Policy sanitization threw — failing merge gate closed", undefined, {
      format,
      reason,
    });
    return { status: "malformed", reason };
  }
}

/** Longest attacker-supplied value echoed into a log line. */
const MAX_LOGGED_VALUE_LENGTH = 100;

/**
 * Render a rejected value for a log line without letting it set the log's size.
 *
 * `JSON.stringify` throws on a circular structure, and a YAML alias cycle
 * (`evaluators: &e [*e]`) produces one from a perfectly well-formed file — so
 * this must not be the thing that decides whether a policy loads.
 */
function forLog(value: unknown): string {
  let rendered: string;
  try {
    rendered = typeof value === "string" ? (value ?? "") : (JSON.stringify(value) ?? String(value));
  } catch {
    rendered = Object.prototype.toString.call(value);
  }
  return rendered.slice(0, MAX_LOGGED_VALUE_LENGTH);
}

/**
 * Clamp a policy-supplied duration into range, or drop it so the caller's
 * default applies.
 *
 * A clamp is deliberately *not* a malformed policy: it sets no `configError`
 * and blocks no merge. `configError` exists for a policy that could not be
 * understood at all; an out-of-range timeout is a bounded mistake that is safe
 * to correct, and escalating it to a merge block would be hostile to projects
 * that already have one.
 */
function clampDuration(
  raw: unknown,
  bounds: { min: number; max: number },
  field: string,
  logger: Logger,
): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    // NaN and ±Infinity are `typeof "number"`, so "non-numeric" would misdirect
    // an operator debugging `totalBudgetMs: .inf`; include the value they wrote.
    if (raw !== undefined) {
      logger.warn("Ignoring policy field that is not a finite number", {
        field,
        submitted: forLog(raw),
      });
    }
    return undefined;
  }
  const clamped = Math.min(bounds.max, Math.max(bounds.min, raw));
  if (clamped !== raw) {
    logger.warn("Clamped out-of-range policy field", {
      field,
      submitted: forLog(raw),
      applied: clamped,
    });
  }
  return clamped;
}

/**
 * Clamp the aggregate pass threshold into `[0, 1]`, or drop it so the default
 * applies. A score outside that range would make every change pass (or none),
 * silently disabling the gate the policy exists to enforce.
 */
function clampScore(raw: unknown, logger: Logger): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    if (raw !== undefined) {
      logger.warn("Ignoring policy field that is not a finite number", {
        field: "minScore",
        submitted: forLog(raw),
      });
    }
    return undefined;
  }
  const clamped = Math.min(1, Math.max(0, raw));
  if (clamped !== raw) {
    logger.warn("Clamped out-of-range policy field", {
      field: "minScore",
      submitted: forLog(raw),
      applied: clamped,
    });
  }
  return clamped;
}

/** Fields a `sandbox` evaluator entry may carry; anything else is a typo worth flagging. */
const SANDBOX_CONFIG_KEYS = new Set([
  "type",
  "command",
  "timeoutMs",
  "installTimeoutMs",
  "totalBudgetMs",
  "allowInstallScripts",
]);

/**
 * Keep only well-typed fields from a user-supplied `sandbox` evaluator entry.
 *
 * Always returns a fresh object rather than clamping the parsed entry in place,
 * so the returned policy shares no object identity with the parsed input and
 * nothing downstream can reach back into it.
 */
function sanitizeSandboxConfig(
  source: Record<string, unknown>,
  logger: Logger,
): SandboxEvaluatorConfig {
  const config: SandboxEvaluatorConfig = { type: "sandbox" };

  // Because this rebuilds a whitelisted object, an unrecognised key would
  // otherwise vanish in silence — and `timeout` for `timeoutMs` is the exact
  // typo a project owner is most likely to make and least likely to notice.
  for (const key of Object.keys(source)) {
    if (!SANDBOX_CONFIG_KEYS.has(key)) {
      logger.warn("Ignoring unrecognized sandbox evaluator field", { field: key });
    }
  }

  // Rejecting newlines is load-bearing, not tidiness: "npm test\ncurl x | sh"
  // is one string to a naive check and two commands to a shell.
  if (typeof source.command === "string") {
    const command = source.command.trim();
    if (command && command.length <= MAX_COMMAND_LENGTH && !/[\r\n]/.test(command)) {
      config.command = command;
    } else {
      logger.warn("Ignoring invalid sandbox command", { submitted: forLog(source.command) });
    }
  } else if (source.command !== undefined) {
    logger.warn("Ignoring non-string sandbox command", { submitted: forLog(source.command) });
  }

  const phaseBounds = { min: MIN_PHASE_TIMEOUT_MS, max: MAX_PHASE_TIMEOUT_MS };
  const timeoutMs = clampDuration(source.timeoutMs, phaseBounds, "sandbox.timeoutMs", logger);
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;

  const installTimeoutMs = clampDuration(
    source.installTimeoutMs,
    phaseBounds,
    "sandbox.installTimeoutMs",
    logger,
  );
  if (installTimeoutMs !== undefined) config.installTimeoutMs = installTimeoutMs;

  const totalBudgetMs = clampDuration(
    source.totalBudgetMs,
    { min: MIN_TOTAL_BUDGET_MS, max: MAX_TOTAL_BUDGET_MS },
    "sandbox.totalBudgetMs",
    logger,
  );
  if (totalBudgetMs !== undefined) config.totalBudgetMs = totalBudgetMs;

  if (typeof source.allowInstallScripts === "boolean") {
    config.allowInstallScripts = source.allowInstallScripts;
  } else if (source.allowInstallScripts !== undefined) {
    logger.warn("Ignoring non-boolean sandbox.allowInstallScripts", {
      submitted: forLog(source.allowInstallScripts),
    });
  }

  return config;
}

/** Fields an `llm` evaluator entry may carry. Everything else is ignored. */
const LLM_CONFIG_KEYS = new Set([
  "type",
  "provider",
  "model",
  "threshold",
  "maxDiffChars",
  "maxReviewChars",
  "contextChars",
  "explore",
  "advisory",
  "block",
  "ignore",
  "defaultIgnore",
  "timeoutMs",
  "maxOutputTokens",
  "reasoningEffort",
]);

/** Most `ignore` globs an `llm` entry may carry, and the longest one. */
const MAX_LLM_IGNORE_GLOBS = 50;
const MAX_LLM_IGNORE_GLOB_LENGTH = 200;
/** Repo-relative path globs: no whitespace, no control characters. */
const IGNORE_GLOB_PATTERN = /^[^\s\p{Cc}]+$/u;

/**
 * Keep only whitelisted, well-typed fields from a user-supplied `llm` entry,
 * resolving `provider` against the operator's allowlist.
 *
 * Returning null fails the **whole policy file** closed and blocks merges (see
 * the dropped-entry check in `parsePolicyContent`). That is the opposite of
 * what a rejected `deploys:` entry does two files away — `deploy/config.ts`
 * says in as many words "do not fix this" — and the asymmetry is deliberate:
 * a deploy runs *after* the merge, so a bad entry costs a failed deployment
 * row, whereas an `llm` entry is a gate. A gate that cannot run must not pass.
 * An unresolvable provider name is precisely a gate that cannot run, so it
 * blocks rather than degrading to Workers AI on the operator's bill.
 *
 * `baseUrl` is never read here, at any level of validation. The endpoint set is
 * closed and lives in `LLM_PROVIDERS`; a policy may only *select* from it by
 * name. A `baseUrl` in the file is warned about and dropped like any other
 * unrecognized key — see `llm-providers.ts` for why the field cannot exist.
 *
 * @param rejections Collects why an entry was dropped, so the merge-blocking
 *   reason can name the provider instead of only counting entries. Optional:
 *   a caller that only wants the config need not care.
 */
export function sanitizeLlmConfig(
  source: Record<string, unknown>,
  logger: Logger,
  providers: LlmProviderCatalog,
  rejections?: string[],
): LlmEvaluatorConfig | null {
  const config: LlmEvaluatorConfig = { type: "llm" };
  const reject = (reason: string): null => {
    rejections?.push(reason);
    return null;
  };

  for (const key of Object.keys(source)) {
    if (!LLM_CONFIG_KEYS.has(key)) {
      logger.warn("Ignoring unrecognized llm evaluator field", { field: key });
    }
  }

  if (source.provider !== undefined) {
    if (typeof source.provider !== "string") {
      logger.error("Dropping llm evaluator entry whose provider is not a string", undefined, {
        submitted: forLog(source.provider),
      });
      return reject("llm evaluator: 'provider' must be a string naming a configured provider");
    }
    if (!providers.has(source.provider)) {
      logger.error(
        "Dropping llm evaluator entry naming an unconfigured provider — failing the policy closed",
        undefined,
        { provider: forLog(source.provider) },
      );
      return reject(
        `llm evaluator names provider "${forLog(source.provider)}", which this instance has not configured in LLM_PROVIDERS`,
      );
    }
    config.provider = source.provider;
  }

  if (source.model !== undefined) {
    const model = typeof source.model === "string" ? source.model.trim() : "";
    if (!isUsableModelId(model)) {
      logger.error("Dropping llm evaluator entry with an unusable model", undefined, {
        submitted: forLog(source.model),
      });
      return reject("llm evaluator: 'model' is not a usable model identifier");
    }
    config.model = model;
  }

  // A BYOK entry must name its model. The default (`openai/gpt-5.6-luna`) is an
  // id in the AI binding's catalog, and posting it to Anthropic or an OpenAI-compatible
  // endpoint fails every single call — a gate that never runs, discovered one
  // merge at a time. Requiring the field is clearer than inventing a default per
  // provider kind, which would silently pick a model (and a price) for the
  // project. Workers AI keeps the default: there the id is the right one.
  if (config.provider !== undefined && config.model === undefined) {
    logger.error("Dropping llm evaluator entry that names a provider but no model", undefined, {
      provider: config.provider,
    });
    return reject(
      `llm evaluator names provider "${config.provider}" but no "model"; a provider entry must name the model to run, since the default is a model the instance's AI binding serves`,
    );
  }

  // Clamped, not rejected, for the reason `clampScore` gives: a threshold
  // outside [0,1] is a bounded mistake, and 1.5 (nothing passes) is the safe
  // direction anyway. -5 is not — it would make every model verdict pass — so
  // the clamp is load-bearing rather than cosmetic.
  const threshold = clampScore(source.threshold, logger);
  if (threshold !== undefined) config.threshold = threshold;

  if (typeof source.maxDiffChars === "number" && Number.isFinite(source.maxDiffChars)) {
    // Left unclamped here on purpose: `LLMEvaluator` clamps it against its own
    // floor and ceiling, which are the numbers that actually bound the prompt.
    config.maxDiffChars = source.maxDiffChars;
  } else if (source.maxDiffChars !== undefined) {
    logger.warn("Ignoring policy field that is not a finite number", {
      field: "llm.maxDiffChars",
      submitted: forLog(source.maxDiffChars),
    });
  }

  if (typeof source.maxReviewChars === "number" && Number.isFinite(source.maxReviewChars)) {
    // Clamped by `llmReviewBudgetChars` at the point of use, like maxDiffChars.
    config.maxReviewChars = source.maxReviewChars;
  } else if (source.maxReviewChars !== undefined) {
    logger.warn("Ignoring policy field that is not a finite number", {
      field: "llm.maxReviewChars",
      submitted: forLog(source.maxReviewChars),
    });
  }

  if (typeof source.advisory === "boolean") {
    if (source.advisory) config.advisory = true;
  } else if (source.advisory !== undefined) {
    // Ignored rather than rejected: the safe reading of a malformed switch
    // is the default, a review that can block.
    logger.warn("Ignoring policy field that is not a boolean", {
      field: "llm.advisory",
      submitted: forLog(source.advisory),
    });
  }

  if (typeof source.explore === "boolean") {
    if (source.explore) config.explore = true;
  } else if (source.explore !== undefined) {
    // Ignored rather than rejected: the default is the review as it always was.
    logger.warn("Ignoring policy field that is not a boolean", {
      field: "llm.explore",
      submitted: forLog(source.explore),
    });
  }

  if (typeof source.contextChars === "number" && Number.isFinite(source.contextChars)) {
    // Clamped by `reviewContextChars` at the point of use, like maxDiffChars.
    config.contextChars = source.contextChars;
  } else if (source.contextChars !== undefined) {
    logger.warn("Ignoring policy field that is not a finite number", {
      field: "llm.contextChars",
      submitted: forLog(source.contextChars),
    });
  }

  // Dropped glob by glob rather than failing the file: a bad glob only means a
  // file is reviewed that the author wanted left out, which is the safe side.
  if (Array.isArray(source.ignore)) {
    const globs: string[] = [];
    for (const glob of source.ignore) {
      if (
        typeof glob === "string" &&
        glob.length > 0 &&
        glob.length <= MAX_LLM_IGNORE_GLOB_LENGTH &&
        IGNORE_GLOB_PATTERN.test(glob) &&
        globs.length < MAX_LLM_IGNORE_GLOBS
      ) {
        globs.push(glob);
      } else {
        logger.warn("Ignoring unusable llm.ignore glob", { submitted: forLog(glob) });
      }
    }
    if (globs.length > 0) config.ignore = globs;
  } else if (source.ignore !== undefined) {
    logger.warn("Ignoring llm.ignore that is not a list of globs", {
      submitted: forLog(source.ignore),
    });
  }

  // SI-84: only a real `false` turns the built-in skip list off. Anything
  // else keeps it, so a typo leaves out the usual lockfiles and build output
  // rather than sending them all to the model.
  if (source.defaultIgnore === false) {
    config.defaultIgnore = false;
  } else if (source.defaultIgnore !== undefined && source.defaultIgnore !== true) {
    logger.warn("Ignoring llm.defaultIgnore that is not true or false", {
      submitted: forLog(source.defaultIgnore),
    });
  }

  // Clamped like every other evaluator timeout: an out-of-range value is a
  // bounded mistake, not a malformed file, and the ceiling is what stops a
  // policy holding an evaluation consumer open indefinitely (#412).
  const timeoutMs = clampDuration(
    source.timeoutMs,
    { min: MIN_LLM_TIMEOUT_MS, max: MAX_LLM_TIMEOUT_MS },
    "llm.timeoutMs",
    logger,
  );
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;

  // Left unclamped here, like `maxDiffChars`: `llmMaxOutputTokens` clamps it
  // where it is spent, so the bound lives with the number it bounds.
  if (typeof source.maxOutputTokens === "number" && Number.isFinite(source.maxOutputTokens)) {
    config.maxOutputTokens = source.maxOutputTokens;
  } else if (source.maxOutputTokens !== undefined) {
    logger.warn("Ignoring policy field that is not a finite number", {
      field: "llm.maxOutputTokens",
      submitted: forLog(source.maxOutputTokens),
    });
  }

  const block = sanitizeBlock(source.block);
  if (block !== undefined) {
    config.block = block;
  } else if (source.block !== undefined) {
    // Ignored rather than rejected: the safe reading is the default, which
    // blocks on both blocker and major findings and on a low score.
    logger.warn('Ignoring llm.block that is not ["blocker"] or ["blocker", "major"]', {
      field: "llm.block",
      submitted: forLog(source.block),
    });
  }

  if (LLM_REASONING_EFFORTS.includes(source.reasoningEffort as LlmReasoningEffort)) {
    config.reasoningEffort = source.reasoningEffort as LlmReasoningEffort;
  } else if (source.reasoningEffort !== undefined) {
    logger.warn("Ignoring llm.reasoningEffort that is not none, low, medium or high", {
      field: "llm.reasoningEffort",
      submitted: forLog(source.reasoningEffort),
    });
  }

  return config;
}

/**
 * `llm.block` as the policy wrote it, or undefined when it is not a list of
 * `blocker` and `major` that names `blocker` (SI-131). A list without
 * `blocker` would let the worst findings through while blocking lesser ones,
 * so it is ignored rather than guessed at.
 */
function sanitizeBlock(value: unknown): LlmBlockSeverity[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > LLM_BLOCK_SEVERITIES.length) {
    return undefined;
  }
  if (!value.every((v) => LLM_BLOCK_SEVERITIES.includes(v as LlmBlockSeverity))) return undefined;
  if (!value.includes("blocker")) return undefined;
  return LLM_BLOCK_SEVERITIES.filter((severity) => value.includes(severity));
}

/**
 * Why one `evaluators` entry would be dropped, in the words the merge gate
 * uses, or none when it is usable (SI-229). For checking a policy before it is
 * committed: the same rule `parsePolicyContent` applies, one entry at a time
 * so each reason can be tied to the entry's line. Nothing is logged.
 */
export function evaluatorEntryRejections(
  raw: unknown,
  index: number,
  providers: LlmProviderCatalog = NO_PROVIDERS,
): string[] {
  const rejections: string[] = [];
  const kept = sanitizeEvaluator(raw, silentLogger, providers, rejections, index);
  if (kept === null && rejections.length === 0) {
    rejections.push(`evaluators[${index}] is not usable`);
  }
  return rejections;
}

const silentLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => silentLogger,
} as unknown as Logger;

/**
 * Validate one entry of the user-supplied `evaluators` array.
 *
 * Returns null for anything that is not an object with a string `type`. The
 * array guard in `parsePolicyContent` only checks `Array.isArray`, so entries
 * like `null` or `"sandbox"` reach `buildEvaluators` and throw on `.type`
 * access — dropping them here is what keeps a typo in a policy file from
 * crashing every change on the project.
 *
 * Entries whose `type` this function does not clamp are copied through, not
 * passed through by reference, so a returned policy never shares object
 * identity with the parsed input or with `DEFAULT_POLICY`.
 */
function sanitizeEvaluator(
  raw: unknown,
  logger: Logger,
  providers: LlmProviderCatalog,
  rejections: string[],
  index: number,
): EvaluatorConfig | null {
  const at = `evaluators[${index}]`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    logger.warn("Dropping non-object evaluator entry", { submitted: forLog(raw) });
    rejections.push(`${at} is not an evaluator object`);
    return null;
  }
  const source = raw as Record<string, unknown>;
  if (typeof source.type !== "string") {
    logger.warn("Dropping evaluator entry without a string type", { submitted: forLog(raw) });
    rejections.push(`${at} has no string 'type'`);
    return null;
  }

  if (source.type === "sandbox") return sanitizeSandboxConfig(source, logger);

  // Replaces the copy-through below for `llm`, which used to hand the parsed
  // object's fields to the evaluator unvalidated — including any `baseUrl` or
  // inline credential the file carried.
  if (source.type === "llm") {
    const entryRejections: string[] = [];
    const llm = sanitizeLlmConfig(source, logger, providers, entryRejections);
    for (const reason of entryRejections) rejections.push(`${at}: ${reason}`);
    return llm;
  }

  if (source.type === "webhook") {
    // `url` is required by the type, so check it rather than asserting it. The
    // evaluator does fail closed on a missing URL, but telling the compiler a
    // value is a `webhook` config when it may have no `url` is exactly the kind
    // of false claim the no-`any` rule exists to prevent.
    if (typeof source.url !== "string") {
      logger.warn("Dropping webhook evaluator entry without a url", {
        submitted: forLog(raw),
      });
      rejections.push(`${at}: webhook evaluator has no 'url'`);
      return null;
    }
    // The same unbounded-timeout defect the sandbox entry had, one array
    // element over: `webhook-evaluator` reads this straight from policy.
    const timeoutMs = clampDuration(
      source.timeoutMs,
      { min: MIN_PHASE_TIMEOUT_MS, max: MAX_PHASE_TIMEOUT_MS },
      "webhook.timeoutMs",
      logger,
    );
    const webhook: EvaluatorConfig = { type: "webhook", url: source.url };
    // A `secretRef` the author wrote but that cannot name a project secret is
    // a signing requirement nothing can meet; fail the file closed rather than
    // let the entry fall back to an unsigned (or literal-signed) request.
    if (source.secretRef !== undefined) {
      if (typeof source.secretRef !== "string" || !isSigningSecretName(source.secretRef)) {
        // Never the value: an author may paste the raw key here by mistake.
        logger.warn("Dropping webhook evaluator entry with an invalid secretRef", {
          submittedType: typeof source.secretRef,
          ...(typeof source.secretRef === "string"
            ? { submittedLength: source.secretRef.length }
            : {}),
        });
        rejections.push(`${at}: webhook 'secretRef' ${SIGNING_SECRET_NAME_RULE}`);
        return null;
      }
      webhook.secretRef = source.secretRef;
    }
    if (typeof source.secret === "string") {
      webhook.secret = source.secret;
      // Logged rather than carried on the policy: the loader has no warning
      // channel that reaches the author, so the evaluator also logs each use.
      logger.warn(
        webhook.secretRef !== undefined
          ? "Webhook evaluator sets both 'secret' and 'secretRef'; the literal is ignored and should be removed"
          : "Webhook evaluator uses a literal 'secret', which is deprecated and readable by anyone with repository read access; use 'secretRef'",
        { url: source.url },
      );
    }
    if (timeoutMs !== undefined) webhook.timeoutMs = timeoutMs;
    return webhook;
  }

  if (source.type === "checks") {
    const entryRejections: string[] = [];
    const checks = sanitizeChecksConfig(source, logger, entryRejections);
    for (const reason of entryRejections) rejections.push(`${at}: ${reason}`);
    return checks;
  }

  if (source.type === "github_checks") {
    const entryRejections: string[] = [];
    const checks = sanitizeGitHubChecksConfig(source, logger, entryRejections);
    for (const reason of entryRejections) rejections.push(`${at}: ${reason}`);
    return checks;
  }

  // Evaluator types this function does not model are copied through so a new
  // type is not silently dropped before `buildEvaluators` can reject it. The
  // assertion is narrower than it looks — `type` is known to be a string, and
  // an unknown one is discarded there with a warning.
  return { ...source } as EvaluatorConfig;
}

/** Fields a `checks` evaluator entry may carry. */
const CHECKS_CONFIG_KEYS = new Set([
  "type",
  "url",
  "secretRef",
  "checks",
  "timeoutMs",
  "deadlineMs",
]);

/**
 * Keep only whitelisted, well-typed fields from a user-supplied `checks` entry
 * (#414).
 *
 * Returning null fails the whole policy file closed, for the reason
 * `sanitizeLlmConfig` gives: the entry is a gate, and a gate that cannot be
 * dispatched must not be quietly dropped.
 *
 * Stricter than `webhook` about its key in two ways, both because the key also
 * authenticates what comes BACK. `secretRef` is required — an unsigned
 * dispatch would mean an unverifiable callback, and there is no deprecation
 * window to honour for a new entry type. And a literal `secret` is refused
 * outright rather than ignored: anyone who can read the repository could sign
 * a `passed` report with it.
 */
function sanitizeChecksConfig(
  source: Record<string, unknown>,
  logger: Logger,
  rejections: string[],
): ChecksEvaluatorConfig | null {
  const reject = (reason: string): null => {
    logger.warn("Dropping checks evaluator entry", { reason });
    rejections.push(reason);
    return null;
  };

  for (const key of Object.keys(source)) {
    if (!CHECKS_CONFIG_KEYS.has(key) && key !== "secret") {
      logger.warn("Ignoring unrecognized checks evaluator field", { field: key });
    }
  }

  if (typeof source.url !== "string" || source.url.trim() === "") {
    return reject("checks evaluator has no 'url'");
  }
  if (source.secret !== undefined) {
    return reject(
      "checks evaluator does not accept a literal 'secret'; store the key as a project secret and name it with 'secretRef'",
    );
  }
  // Never the value: an author may paste the raw key here by mistake.
  if (typeof source.secretRef !== "string" || !isSigningSecretName(source.secretRef)) {
    return reject(
      source.secretRef === undefined
        ? "checks evaluator requires 'secretRef', the project secret that signs the dispatch and verifies the runner's callbacks"
        : `checks 'secretRef' ${SIGNING_SECRET_NAME_RULE}`,
    );
  }
  if (!Array.isArray(source.checks) || source.checks.length === 0) {
    return reject("checks evaluator requires 'checks', a non-empty list of check names");
  }
  const names: string[] = [];
  for (const name of source.checks as unknown[]) {
    if (typeof name !== "string" || !CHECK_NAME_PATTERN.test(name)) {
      return reject(`check name ${JSON.stringify(forLog(name))} ${CHECK_NAME_RULE}`);
    }
    if (names.includes(name)) return reject(`check '${name}' is listed twice`);
    names.push(name);
  }

  const config: ChecksEvaluatorConfig = {
    type: "checks",
    url: source.url,
    secretRef: source.secretRef,
    checks: names,
  };
  const timeoutMs = clampDuration(
    source.timeoutMs,
    { min: MIN_PHASE_TIMEOUT_MS, max: MAX_PHASE_TIMEOUT_MS },
    "checks.timeoutMs",
    logger,
  );
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  const deadlineMs = clampDuration(
    source.deadlineMs,
    { min: MIN_CHECK_DEADLINE_MS, max: MAX_CHECK_DEADLINE_MS },
    "checks.deadlineMs",
    logger,
  );
  if (deadlineMs !== undefined) config.deadlineMs = deadlineMs;
  return config;
}

/** Fields a `github_checks` evaluator entry may carry. */
const GITHUB_CHECKS_CONFIG_KEYS = new Set(["type", "checks", "workflows", "deadlineMs"]);

/**
 * A workflow file a `github_checks` result may come from: a file directly in
 * `.github/workflows/`, as GitHub reports a workflow run's `path`.
 */
const WORKFLOW_PATH_PATTERN = /^\.github\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;

/** Most workflow files one entry may name. */
const MAX_GITHUB_WORKFLOWS = 10;

/**
 * Keep only whitelisted, well-typed fields from a user-supplied
 * `github_checks` entry (SI-301). Returning null fails the whole policy file
 * closed, as for `checks`: the entry is a gate.
 *
 * `workflows` is required. Without it any workflow of the repository, a new
 * one a change adds included, could report a job under a required name.
 */
function sanitizeGitHubChecksConfig(
  source: Record<string, unknown>,
  logger: Logger,
  rejections: string[],
): GitHubChecksEvaluatorConfig | null {
  const reject = (reason: string): null => {
    logger.warn("Dropping github_checks evaluator entry", { reason });
    rejections.push(reason);
    return null;
  };
  for (const key of Object.keys(source)) {
    if (!GITHUB_CHECKS_CONFIG_KEYS.has(key)) {
      logger.warn("Ignoring unrecognized github_checks evaluator field", { field: key });
    }
  }
  if (!Array.isArray(source.checks) || source.checks.length === 0) {
    return reject("github_checks evaluator requires 'checks', a non-empty list of job names");
  }
  const names: string[] = [];
  for (const name of source.checks as unknown[]) {
    if (typeof name !== "string" || !GITHUB_CHECK_NAME_PATTERN.test(name)) {
      return reject(`job name ${JSON.stringify(forLog(name))} ${GITHUB_CHECK_NAME_RULE}`);
    }
    if (names.includes(name)) return reject(`check '${name}' is listed twice`);
    names.push(name);
  }
  if (!Array.isArray(source.workflows) || source.workflows.length === 0) {
    return reject(
      "github_checks evaluator requires 'workflows', the workflow files (.github/workflows/<file>.yml) its checks may come from",
    );
  }
  if (source.workflows.length > MAX_GITHUB_WORKFLOWS) {
    return reject(`github_checks names more than ${MAX_GITHUB_WORKFLOWS} workflows`);
  }
  const workflows: string[] = [];
  for (const path of source.workflows as unknown[]) {
    if (typeof path !== "string" || !WORKFLOW_PATH_PATTERN.test(path)) {
      return reject(
        `workflow ${JSON.stringify(forLog(path))} must be a file directly in .github/workflows/, ending in .yml or .yaml`,
      );
    }
    if (!workflows.includes(path)) workflows.push(path);
  }
  const config: GitHubChecksEvaluatorConfig = { type: "github_checks", checks: names, workflows };
  const deadlineMs = clampDuration(
    source.deadlineMs,
    { min: MIN_CHECK_DEADLINE_MS, max: MAX_CHECK_DEADLINE_MS },
    "github_checks.deadlineMs",
    logger,
  );
  if (deadlineMs !== undefined) config.deadlineMs = deadlineMs;
  return config;
}

/**
 * Every check name a policy's `checks` and `github_checks` entries declare,
 * and the first repeated one. A name belongs to one source: two would let
 * either report it.
 */
function declaredCheckNames(evaluators: EvaluatorConfig[]): {
  names: Set<string>;
  duplicate?: string;
} {
  const names = new Set<string>();
  let duplicate: string | undefined;
  for (const entry of evaluators) {
    if (entry.type !== "checks" && entry.type !== "github_checks") continue;
    for (const name of entry.checks) {
      if (names.has(name)) duplicate ??= name;
      names.add(name);
    }
  }
  return duplicate === undefined ? { names } : { names, duplicate };
}

/**
 * Keep only well-typed merge-protection fields from user-supplied config.
 *
 * Throws on a malformed `requiredChecks`, which `parsePolicyContent` turns
 * into a malformed file. The older fields here are dropped when mistyped, and
 * for a gate that is the wrong direction — `requiredChecks: lint` (a string,
 * not a list) would silently require nothing.
 */
function sanitizeMergePolicy(raw: unknown): MergePolicy | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const merge: MergePolicy = {};

  if (
    typeof source.requiredApprovals === "number" &&
    Number.isInteger(source.requiredApprovals) &&
    source.requiredApprovals >= 0
  ) {
    merge.requiredApprovals = source.requiredApprovals;
  }
  if (
    Array.isArray(source.requiredEvaluators) &&
    source.requiredEvaluators.every((entry) => typeof entry === "string")
  ) {
    merge.requiredEvaluators = source.requiredEvaluators;
  }
  if (source.requiredChecks !== undefined) {
    const required = source.requiredChecks;
    if (
      !Array.isArray(required) ||
      !required.every(
        // The wider of the two name rules: a GitHub job name may have spaces.
        // A name no entry declares is refused below either way.
        (entry): entry is string =>
          typeof entry === "string" && GITHUB_CHECK_NAME_PATTERN.test(entry),
      )
    ) {
      throw new Error(
        `merge.requiredChecks must be a list of check names, each of which ${GITHUB_CHECK_NAME_RULE}`,
      );
    }
    if (required.length > 0) merge.requiredChecks = [...new Set(required)];
  }
  if (typeof source.allowForce === "boolean") {
    merge.allowForce = source.allowForce;
  }
  if (typeof source.requireFreshBase === "boolean") {
    merge.requireFreshBase = source.requireFreshBase;
  }
  if (typeof source.postMergeCommand === "string" && source.postMergeCommand.trim()) {
    merge.postMergeCommand = source.postMergeCommand.trim();
  }
  if (
    typeof source.postMergeTimeoutMs === "number" &&
    Number.isFinite(source.postMergeTimeoutMs) &&
    source.postMergeTimeoutMs > 0
  ) {
    merge.postMergeTimeoutMs = source.postMergeTimeoutMs;
  }
  if (typeof source.autoRevert === "boolean") {
    merge.autoRevert = source.autoRevert;
  }

  return Object.keys(merge).length > 0 ? merge : null;
}
