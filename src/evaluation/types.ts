import type { AppError } from "../utils/errors";
import type { Logger } from "../utils/logger";
import type { Result } from "../utils/result";
import type { CiConfig } from "./ci-config";
import type { PolicySource } from "./policy-source";
import type { ReviewFileSource } from "./review-context";
import type { ReviewGuidance } from "./review-guidance";

/** How the GitHub report posts an AI review's findings; see `EvalResult.inlineReview`. */
export type InlineReviewSetting = false | "all";

export interface EvalResult {
  score: number;
  passed: boolean;
  reason: string;
  issues?: string[];
  /**
   * False when the policy turned inline review comments off
   * (`review.inlineComments: false`, SI-62); `"all"` when it keeps minor and
   * nit findings inline too (`review.inlineMinorFindings: true`, SI-145). Set
   * by `runEvaluation` on the `llm` run, stored with it, and read by the
   * GitHub report. Absent means on, with minor and nit findings listed in the
   * review's summary rather than as threads.
   */
  inlineReview?: InlineReviewSetting;
  /**
   * Set when an AI review produced no verdict at all (SI-114): it timed out,
   * failed closed, hit a provider error, or a usage meter refused it. Its score
   * is a placeholder, not a verdict. `unreviewed` names the files in the parts
   * that got no verdict, when the evaluator had planned the review; empty when
   * it stopped before planning, so nothing at all was reviewed.
   */
  incomplete?: { unreviewed: string[] };
  /**
   * Set by `advisoryResult` (SI-114): the review ran as advisory, so `passed`
   * is always true and `verdictPassed` is what a blocking review would have
   * decided.
   */
  advisory?: { verdictPassed: boolean };
  /**
   * Set on the row that stands in for an AI review still running as a reviewer
   * job (SI-33). It has no verdict yet: its score and pass are placeholders,
   * and it is shown as in progress until the job fills it in.
   */
  pending?: true;
  /**
   * Resource usage the evaluator incurred, recorded for cost tracking.
   *
   * Structurally a subset of `CostSample` (src/storage/costs.ts) rather than an
   * import of it, so the evaluation layer does not depend on storage. `source`
   * is what lets an evaluator running on the project's own provider credential
   * say so: every recording site flattens this array straight into
   * `recordCosts`, so a field missing here is a distinction that cannot be made
   * at all.
   * Omitted means `"platform"` — the operator paid.
   */
  costs?: Array<{
    kind: "llm_tokens" | "sandbox_ms";
    quantity: number;
    estimated?: boolean;
    source?: "platform" | "byok";
  }>;
  /**
   * What the operator paid the model provider for this result, in millionths of
   * a dollar, priced at the review budget's rates (cached input included).
   * Set only on platform-paid AI review (SI-38); absent everywhere else,
   * including BYOK review, whose dollars are on the project's own bill.
   */
  usdMicros?: number;
  /**
   * The model, or models, that platform-paid AI review called for this result
   * (comma-separated when the review used more than one). Set alongside
   * `usdMicros`, so the weekly cost report can compare models (SI-38).
   */
  llmModel?: string;
  /**
   * What an AI review read (SI-36). Set by the `llm` evaluator only when its
   * verdict covers everything it was given: a review that failed closed, timed
   * out or ran out of budget leaves it unset, so the change is not marked as
   * reviewed past the last review that finished.
   */
  review?: ReviewCoverage;
}

/**
 * How far one AI review read a change. The evaluator sets `scope` and
 * `findings`; the caller, which knows the commits, stamps `toSha` and
 * `fromSha` before the verdict is recorded.
 */
export interface ReviewCoverage {
  /** `full`: the whole change. `incremental`: only the commits after `fromSha`. */
  scope: "full" | "incremental";
  /** The commit the review read the change up to. */
  toSha?: string;
  /** For an incremental review, the commit the previous review read up to. */
  fromSha?: string;
  /**
   * Every finding still open after the review: the model's own, and on an
   * incremental review the earlier ones it did not see resolved. Never the
   * evaluator's notes about coverage or guidance, so the next review re-checks
   * only findings.
   */
  findings: string[];
  /**
   * The subset of `findings` that fails the change (a confident blocker or
   * major, or a failing legacy verdict's issues). Absent on rows written
   * before it existed, read as none.
   */
  blocking?: string[];
  /**
   * Findings the verify pass dropped (SI-131, `review.verify`), each with the
   * verifier's reason. Never posted and never re-checked by a follow-up: kept
   * so what was thrown out can still be read. Absent when nothing was dropped.
   */
  dropped?: Array<{ finding: string; reason: string }>;
  /**
   * Findings in `findings` the verify pass could not check, and why (its call
   * was refused by a budget, timed out, or answered something unreadable).
   * They stand as the review reported them. Absent when every one was checked.
   */
  unverified?: { count: number; why: string };
  /**
   * The verify pass ran on this review (SI-131), whatever it dropped. Lets the
   * Useful and Wrong marks on findings (SI-263) be counted with verify on and
   * off. Absent when it didn't run.
   */
  verified?: true;
  /**
   * What the review ran under (SI-218): a hash of the policy's `llm` entries
   * and `review` section, the model it called, and the commit its diff was
   * built against. A later run of the same commit against the same base,
   * under the same policy and model, reuses the review instead of paying for
   * it again. Absent on rows written before SI-218, which are never reused.
   */
  policyHash?: string;
  model?: string;
  baseSha?: string;
  /**
   * SHA-256 of the change's title and description as the review read them
   * (SI-225). A re-run after either is edited reviews again. Absent on rows
   * written before SI-225, which are never reused.
   */
  intentHash?: string;
}

/**
 * A follow-up review of a change (SI-36): the diff since the last finished
 * review, and that review's open findings to re-check against it.
 */
export interface IncrementalReviewInput {
  /** The commit the previous review read up to. */
  sinceSha: string;
  /** `sinceSha..tip` within the workspace: only the new commits. */
  diff: string;
  /** Open findings of the previous review, in its words. */
  priorFindings: string[];
  /**
   * Those of `priorFindings` that failed it. One the new commits do not fix
   * keeps the change failing; any other is only listed again.
   */
  priorBlocking: string[];
}

/**
 * Who pays for the metered resources an evaluation consumes.
 *
 * The LLM evaluator spends the operator's Workers AI budget on every call, and
 * before this existed nothing at the evaluator layer could say whose change
 * caused it. Carrying the subject on the evaluation context is what makes that
 * spend attributable, and later meterable, without every evaluator having to
 * grow a project-shaped constructor argument.
 *
 * `ownerType` is narrower than `ProjectEntry.ownerType`, which also admits
 * `"agent"`: an agent is not a billing subject, it resolves to the user that
 * owns it. `billingContextFor` yields nothing rather than performing that
 * resolution.
 */
export interface BillingContext {
  /** The paying user or org. Never an agent id — see `ownerType`. */
  ownerId: string;
  ownerType: "user" | "org";
  /** The project whose policy is being enforced. */
  projectId: string;
  /**
   * The user who ran this evaluation, when the call site knows one.
   *
   * Not the payer, and deliberately a separate field from `ownerId`: PRD §4a
   * separates the subject a spend is RECORDED against from the subject a LIMIT
   * is checked against, because an org-owned project bills the org and an org
   * costs nothing to create. Recording still names the owner above; enforcement
   * uses this. Absent where no acting user exists (a queue consumer), which is
   * not the same as free — it means the check falls back to the recorded
   * subject.
   *
   * Like every other field here, it must never be forwarded off-box: the
   * webhook evaluator names the fields it sends for exactly this reason.
   */
  actorUserId?: string;
}

/**
 * What an evaluation is *of*, and who pays for it: the tree the diff applies
 * to, plus the billing subject. A diff alone does not identify the tree, so an
 * evaluator that reproduces the change out-of-process (the webhook evaluator)
 * cannot tell which base it should apply the hunks to (#274).
 *
 * **Nothing on this type may be forwarded off-box wholesale.** The webhook
 * evaluator POSTs to a URL taken from `.stratum/policy.yaml` — repository
 * content — and it stays safe only because it names the fields it sends
 * (`diff`, sanitized policy, `baseSha`) instead of spreading this object. A
 * `...context` there would ship `billing.ownerId` to an arbitrary endpoint the
 * policy file chose. Add a field here and that exclusion is one careless
 * refactor away; `tests/evaluator-billing-context.test.ts` pins it.
 */
export interface EvaluationContext {
  /**
   * The base commit the diff was computed against, resolved from the same
   * clone that produced it.
   *
   * Absent only where the caller genuinely has no base to name. It is never a
   * best-guess re-resolution of the project head: `main` can advance between
   * diff generation and delivery, and a receiver that checked out the newer
   * commit would report a verdict for a combination the change never proposed.
   */
  baseSha?: string;
  /**
   * Who pays for whatever this evaluation spends.
   *
   * Optional so evaluators that consume nothing metered — every evaluator
   * today except `llm` — can ignore it entirely. Absent where no billing
   * subject can be named, which is deliberately not the same as free: an
   * agent-owned project has a payer, it just has to be resolved first.
   */
  billing?: BillingContext;
  /**
   * What the change says it does, in its author's words (SI-30). The `llm`
   * evaluator shows it to the model, fenced as untrusted author text, so a
   * reviewer can judge the diff against its stated intent. Absent where there
   * is no change yet (a manual conflict resolution) or it has neither field.
   */
  change?: ChangeIntent;
  /**
   * Set when the `llm` evaluator may review only what changed since its last
   * finished review (SI-36). Every other evaluator reads the whole diff and
   * ignores this.
   */
  incrementalReview?: IncrementalReviewInput;
  /**
   * Reads files at the revision under review, so the `llm` evaluator can show
   * the model the code around the change (SI-34). Every other evaluator
   * ignores it; absent, the review reads the diff alone.
   */
  files?: ReviewFileSource;
}

/** A change's title and description, as its author wrote them. */
export interface ChangeIntent {
  title?: string;
  description?: string;
}

export interface Evaluator {
  evaluate(
    diff: string,
    policy: EvalPolicy,
    logger: Logger,
    context?: EvaluationContext,
  ): Promise<Result<EvalResult, AppError>>;
}

export interface EvalPolicy {
  evaluators: EvaluatorConfig[];
  requireAll?: boolean;
  minScore?: number;
  merge?: MergePolicy;
  /** Set when a policy file is present but malformed. The merge gate treats this
   * as fail-closed (blocks) rather than silently running on the default, so a
   * typo in a stricter policy can't quietly downgrade governance. */
  configError?: string;
  /**
   * Set when the base branch has no policy file at all (neither
   * `.stratum/policy.yaml` nor `stratum.config.json`), so the defaults ran
   * (SI-228). Not set when a read failed: that says nothing about the file.
   */
  absent?: true;
  /**
   * Where the gates came from (SI-388): the repository's own policy file, the
   * organization's default policy (the project is in an org, the base branch
   * has no policy file, and an org admin set one), or no policy at all. Set
   * only by `loadPolicy`, never read from a policy file; unset when a read
   * failed, which says nothing about the file.
   */
  source?: PolicySource;
  /**
   * The base branch's `.stratum/ci.yaml`, validated (#415). Present only when
   * the file exists and is usable; an unusable one sets `configError` instead.
   * Never taken from the policy file itself — `loadPolicy` attaches it.
   */
  ci?: CiConfig;
  /**
   * True when NOTHING could be read from the base branch, so whether it has a
   * `.stratum/ci.yaml` is unknown rather than "no". The policy loader has
   * always treated an unreadable repository as one with no config — an empty
   * repository fails its clone too, and must stay usable — but "unknown" must
   * not open a gate that is known to exist: while this is set the merge gate
   * refuses every change of a project that has ever run first-party CI.
   */
  ciUnverified?: true;
  /**
   * Post-merge deploys declared under `deploys:`, after sanitization. Only
   * entries that passed every rule in `sanitizeDeploys` appear here; anything
   * rejected is in `deployRejections` instead, never silently absent.
   */
  deploys?: DeployConfig[];
  /**
   * Deploy entries the policy declared but that could not be used, with the
   * reason. Carried on the policy rather than logged and dropped because each
   * one becomes a persisted *failed* deployment: a deploy the author wrote and
   * that never runs must be visible, not a `logger.warn` nobody reads.
   */
  deployRejections?: DeployRejection[];
  /**
   * Guidance for the `llm` evaluator (SI-37): the policy file's `review:`
   * block, validated, plus the base branch's `.stratum/review.md`, which only
   * `loadPolicy` attaches. Advice to the reviewer, never a gate of its own.
   */
  review?: ReviewGuidance;
  /**
   * `evaluateOnPush: true` (SI-150): a push to a workspace whose change is
   * open starts an evaluation of the new revision, as if the change's author
   * asked for it. Off unless the base branch's policy sets it to `true`;
   * any other value counts as off.
   */
  evaluateOnPush?: true;
  /**
   * How promotion opens a change's GitHub pull request (SI-22): `draft` (the
   * default, also when absent) or `ready_when_gates_pass`, which opens it
   * ready for review when the change is accepted and its evaluated revision is
   * the one pushed, whoever promotes it, and as a draft otherwise. Read from
   * the base branch, so a change cannot turn it on for itself.
   */
  promotion?: { openAs: PromotionOpenAs };
}

/** How promotion opens a pull request (`promotion.openAs`, SI-22). */
export type PromotionOpenAs = "draft" | "ready_when_gates_pass";

/** Deploy targets the runner can drive. Each is a provider HTTP API. */
export type DeployTargetName = "cloudflare-pages" | "cloudflare-workers" | "vercel";

/**
 * One entry of the `deploys:` list in `.stratum/policy.yaml`.
 *
 * Produced only by `sanitizeDeploys` (`src/deploy/config.ts`) — a value of this
 * type is always a freshly built object, never a slice of the parsed policy
 * file, so nothing downstream can reach back into user-supplied input.
 */
export interface DeployConfig {
  /** `^[a-z][a-z0-9-]{0,31}$`, unique within the list. Identifies the deploy target across merges. */
  name: string;
  target: DeployTargetName;
  /** Names of project secrets the target needs. Values live in D1, never in the policy file. */
  secrets?: string[];
  /** Output directory to publish, relative to the repo root. Consumed by `cloudflare-pages`. */
  dir?: string;
  /** Always set by the sanitizer, so an approval gate is never `undefined` downstream. */
  requiresApproval?: boolean;
}

/** A `deploys:` entry that was rejected, and why. Becomes a failed deployment row. */
export interface DeployRejection {
  /** The entry's declared `name`, or null when it had no usable one. */
  name: string | null;
  /** Human-readable, safe to persist and render: derived from the policy file, never from a secret. */
  reason: string;
}

/**
 * Branch-protection rules enforced at the merge step.
 * Configured under `merge:` in .stratum/policy.yaml.
 */
export interface MergePolicy {
  /** Human approvals required before a change can merge. Default 0. */
  requiredApprovals?: number;
  /** Evaluator types whose latest run must have passed (e.g. ["secret_scan", "diff"]). */
  requiredEvaluators?: string[];
  /**
   * Check-run names whose latest run for the evaluated revision must be
   * `passed` (#414). Every name here is declared by a `checks` or
   * `github_checks` evaluator entry in the same file, or is a CI step; the
   * loader fails the file closed otherwise, so a required check is always one
   * Stratum itself dispatches.
   */
  requiredChecks?: string[];
  /** The ?force=true override is rejected unless this is explicitly true. Default false. */
  allowForce?: boolean;
  /** When true, a change whose recorded base is behind project HEAD cannot merge. */
  requireFreshBase?: boolean;
  /** Smoke command run in a sandbox against the merged HEAD (e.g. "npm test"). */
  postMergeCommand?: string;
  /** Timeout for the post-merge command. Default 60s. */
  postMergeTimeoutMs?: number;
  /** Revert the merge commit when the post-merge command fails. Default true. */
  autoRevert?: boolean;
}

/**
 * The `sandbox` evaluator's slice of `.stratum/policy.yaml`.
 *
 * Named rather than inlined into `EvaluatorConfig` because the evaluator needs
 * to refer to exactly this shape when it narrows its own config out of the
 * policy; an inline re-declaration there would silently drift from this one.
 */
export interface SandboxEvaluatorConfig {
  type: "sandbox";
  /** Scored command. Default `npm test`. */
  command?: string;
  /** Timeout for the scored command. */
  timeoutMs?: number;
  /** Timeout for dependency install and the in-sandbox binary decode step. */
  installTimeoutMs?: number;
  /**
   * Total wall clock the whole evaluation may spend before failing closed.
   * Bounds the sum of the phases, which the per-phase timeouts do not.
   */
  totalBudgetMs?: number;
  /**
   * Run npm lifecycle scripts (`preinstall`/`install`/`postinstall`) during
   * dependency install. Default false — the evaluated tree is untrusted, so
   * installs pass `--ignore-scripts` unless a project owner opts in.
   */
  allowInstallScripts?: boolean;
}

/**
 * The `webhook` evaluator's slice of `.stratum/policy.yaml`.
 *
 * Named for the same reason {@link SandboxEvaluatorConfig} is, and with a
 * sharper edge: a policy may declare several `webhook` entries, so the
 * evaluator must be handed *its own* entry rather than searching the policy for
 * one at evaluation time (#336). An inline re-declaration in the evaluator
 * would silently drift from this one.
 */
export interface WebhookEvaluatorConfig {
  type: "webhook";
  url: string;
  /**
   * Deprecated literal HMAC key. Readable by anyone with repository read
   * access, so prefer `secretRef`; ignored when `secretRef` is set (#395).
   */
  secret?: string;
  /** Name of the project secret holding the HMAC key, resolved at evaluation time. */
  secretRef?: string;
  timeoutMs?: number;
}

/**
 * The `checks` evaluator's slice of `.stratum/policy.yaml` (#414, ADR 011).
 *
 * Unlike every other entry this one produces no verdict of its own: it names
 * an endpoint that is told about each evaluated revision and reports back
 * later, per check, through a signed callback. It therefore contributes no
 * `eval_runs` row and no score — a dispatch that always "passed" would satisfy
 * `requireAll: false` on its own — and gates a merge only through
 * `merge.requiredChecks`.
 *
 * Produced only by `sanitizeChecksConfig` (`policy-loader.ts`): `secretRef` is
 * always present and there is no literal `secret`, because the same key
 * authenticates the runner's callbacks and a key readable from the repository
 * would let any reader report a pass.
 */
export interface ChecksEvaluatorConfig {
  type: "checks";
  /** Where the dispatch request is POSTed. */
  url: string;
  /** Name of the project secret that signs the dispatch and verifies callbacks. */
  secretRef: string;
  /** The check names this endpoint reports. Unique across the whole file. */
  checks: string[];
  /** How long the dispatch request itself may take. */
  timeoutMs?: number;
  /** How long a check may stay non-terminal before it is flipped to `errored`. */
  deadlineMs?: number;
}

/**
 * The `github_checks` evaluator's slice of `.stratum/policy.yaml` (SI-301).
 *
 * Like a `checks` entry it gives no verdict at evaluation and gates a merge
 * only through `merge.requiredChecks`. Its checks are filled from GitHub
 * Actions: for a project in forge mode (an enabled push mirror), Stratum pushes
 * the evaluated revision to the mirror, opens a draft pull request from it, and
 * reads back the jobs named here. In layer mode it does nothing: the change
 * merges on GitHub, where GitHub's own branch protection gates on the same
 * jobs.
 *
 * Produced only by `sanitizeGitHubChecksConfig` (`policy-loader.ts`).
 */
export interface GitHubChecksEvaluatorConfig {
  type: "github_checks";
  /** The GitHub Actions job names to wait for. Unique across the whole file. */
  checks: string[];
  /**
   * The workflow files (`.github/workflows/<file>.yml`) a result may come
   * from. A job of any other workflow, with the same name, does not count.
   */
  workflows: string[];
  /** How long a check may stay unfinished before it is flipped to `errored`. */
  deadlineMs?: number;
}

export type EvaluatorConfig =
  | {
      type: "diff";
      maxLines?: number;
      maxFiles?: number;
      forbiddenPatterns?: string[];
      requiredPatterns?: string[];
    }
  | WebhookEvaluatorConfig
  | ChecksEvaluatorConfig
  | GitHubChecksEvaluatorConfig
  | SandboxEvaluatorConfig
  | LlmEvaluatorConfig;

/**
 * The `llm` evaluator's slice of `.stratum/policy.yaml`.
 *
 * Named rather than inlined for the reason `SandboxEvaluatorConfig` is: two
 * places narrow this shape out of a policy (`LLMEvaluator`, and the BYOK
 * provider resolution), and an inline re-declaration in either would drift.
 *
 * Produced only by `sanitizeLlmConfig` (`policy-loader.ts`), which is a
 * whitelist: these seven fields are the whole surface a repository's policy file
 * may set. There is deliberately **no `baseUrl`** — see `llm-providers.ts`.
 */
export interface LlmEvaluatorConfig {
  type: "llm";
  /**
   * Selects one of the operator's `LLM_PROVIDERS` entries by name, running the
   * evaluation on the project's own credential (BYOK). Absent means Workers AI,
   * on the operator's bill. A name the operator has not configured is not a
   * fallback: it fails the policy file closed.
   */
  provider?: string;
  model?: string;
  /** Score at or above which the model's verdict is allowed to pass. */
  threshold?: number;
  /**
   * Diff characters sent to the model in one call; clamped again by the
   * evaluator. A larger diff is reviewed in several calls, not truncated.
   */
  maxDiffChars?: number;
  /**
   * Total diff characters one review may read across all its calls: the cost
   * ceiling. Default eight windows; clamped to [one window, twelve windows]
   * and 1,000,000. A diff that does not fit is reviewed as far as the ceiling
   * allows and the verdict fails, naming the files nobody reviewed.
   */
  maxReviewChars?: number;
  /**
   * Globs for files the review leaves out, on top of the built-in lockfile,
   * generated and vendored list. Never applies to `.stratum/` or `.github/`.
   */
  ignore?: string[];
  /**
   * `false` turns the built-in lockfile, generated and vendored list off
   * (SI-84), so the review leaves out only what `ignore` names: none of it to
   * review everything, or the project's own list to replace the built-in one.
   * Absent means on; `sanitizeLlmConfig` keeps only `false`.
   */
  defaultIgnore?: false;
  /**
   * How long the evaluator waits for the model's verdict before failing closed
   * (score 0). Clamped by `sanitizeLlmConfig` to
   * [`MIN_LLM_TIMEOUT_MS`, `MAX_LLM_TIMEOUT_MS`]; default `DEFAULT_LLM_TIMEOUT_MS`.
   */
  timeoutMs?: number;
  /**
   * Output tokens each call may use, reasoning included for a model that
   * reasons before it answers (SI-33). Clamped by `llmMaxOutputTokens`;
   * default `LLM_MAX_OUTPUT_TOKENS`.
   */
  maxOutputTokens?: number;
  /**
   * How hard a reasoning model thinks before answering, where the provider
   * takes `reasoning_effort` (Workers AI, OpenAI-compatible). Absent, the
   * model's own default applies.
   */
  reasoningEffort?: LlmReasoningEffort;
  /**
   * Most characters of repository context one call carries beside its diff
   * (SI-34): the changed files or the code around each change, definitions of
   * what the change uses, and the repository's `AGENTS.md` rules. Each call
   * gets about as much context as diff, within this. Off (`0`) by default;
   * 24,000 is the suggested value. Clamped by `reviewContextChars`.
   */
  contextChars?: number;
  /**
   * `true` lets the reviewer read the repository itself while it reviews
   * (SI-89): before its verdict it may ask to read files or line ranges,
   * search for a word or list a directory at the reviewed revision, a few
   * rounds within fixed limits (`DEFAULT_EXPLORE_LIMITS`). Off by default
   * until the review eval suite shows it helps.
   */
  explore?: boolean;
  /**
   * `true` makes the AI review advisory (SI-33): it still runs, posts its
   * findings and records its cost, but its verdict never fails the change.
   * The run's reason says whether it would have failed, so a soak can count
   * how often a blocking review would have held a change. Off by default.
   */
  advisory?: boolean;
  /**
   * Which finding severities fail the change (SI-131). `["blocker", "major"]`
   * or `["blocker"]`; absent means the review as it always was: a blocker or
   * major finding fails the change, and so does a score under `threshold`.
   * When set, a part that answers with findings passes or fails on those
   * findings alone (a finding of a listed severity, at or above
   * `BLOCKING_CONFIDENCE`), not on its score, so `["blocker"]` lets a change
   * with only major findings through and still reports them. Named checks in
   * `error` mode and earlier findings that blocked still fail the change.
   */
  block?: LlmBlockSeverity[];
  /**
   * Internal, never read from a policy file (`sanitizeLlmConfig` builds each
   * entry from the fields above): a reviewer job's whole review budget when
   * the operator set `ASYNC_REVIEW_TIMEOUT_MS` (SI-33). Set in memory by
   * `llmReviewer` only; `llmReviewDeadlineMs` then returns it, and
   * `llmTimeoutMs` uses it as the per-call timeout when `timeoutMs` is unset.
   * The model never sees it (`withoutIgnoreGlobs` drops it).
   */
  jobBudgetMs?: number;
}

/** The severities `llm.block` may list. `minor` and `nit` never fail a change. */
export const LLM_BLOCK_SEVERITIES = ["blocker", "major"] as const;
export type LlmBlockSeverity = (typeof LLM_BLOCK_SEVERITIES)[number];

export const LLM_REASONING_EFFORTS = ["none", "low", "medium", "high"] as const;
export type LlmReasoningEffort = (typeof LLM_REASONING_EFFORTS)[number];
