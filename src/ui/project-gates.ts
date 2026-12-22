/**
 * What the "Gates on this project" card in project settings shows (SI-277):
 * the gates a change will meet, read from the policy the evaluator itself
 * loads (`loadMergePolicyCached`), so a team can see them before its first
 * change.
 *
 * Built here as plain sentences and names, never by handing the page the
 * policy: a policy can hold a webhook's literal signing key and URLs with
 * tokens in them, and nothing below copies either. A secret is shown by the
 * name it is stored under, never by value.
 */
import { REDACTION_PLACEHOLDER } from "../deploy/redact";
import { DEFAULT_MAX_FILES, DEFAULT_MAX_LINES } from "../evaluation/diff-evaluator";
import { LLMEvaluator } from "../evaluation/llm-evaluator";
import { providerSecretName } from "../evaluation/llm-providers";
import { type PolicySource, policySourceOf } from "../evaluation/policy-source";
import { redactSecretLike } from "../evaluation/secret-scanner";
import type { EvalPolicy, EvaluatorConfig } from "../evaluation/types";
import { evaluatorLabel } from "./format";

/** A named check under a gate: a review check, a CI check or a CI step. */
export interface GateCheckView {
  name: string;
  /** True when a failing check stops the change; false when it only reports. */
  blocking: boolean;
}

/** One gate, in the order changes meet it. */
export interface GateView {
  name: string;
  /** True when a failing gate stops the change; false when it only reports. */
  blocking: boolean;
  /** What the gate does, in sentences. */
  details: string[];
  checks?: GateCheckView[];
}

export type ProjectGatesView =
  | {
      state: "read";
      /** The default branch has no policy file and no org default applies, so the defaults run. */
      absent: boolean;
      /** Which policy the gates come from (SI-388). */
      source: PolicySource;
      /**
       * Why the policy can't be used, in the evaluator's own words: the text
       * the merge gate refuses with. The gates listed are what still runs.
       */
      error?: string;
      gates: GateView[];
      /** `requireAll: false`: a change passes when any one gate passes. */
      anyOnePasses: boolean;
    }
  /** The policy could not be loaded just now; nothing is known about it. */
  | { state: "unavailable" };

/** "20 files", "1 line". */
function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The host a URL points at, or null when it doesn't parse. Never the path or query, which may carry a token. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

/**
 * The YAML parser's code frame: after "at line N, column M:" it quotes the
 * offending source line or two, then a line of `^` under the column.
 */
const YAML_CODE_FRAME = /( at line \d+, column \d+):\n\n[\s\S]*\n *\^+\n(?=\)|$)/;

/** The source V8's JSON parser quotes after "Unexpected token 'x', ". */
const JSON_SNIPPET = /(Unexpected token '[^\n]{1,2}?'), [\s\S]*( is not valid JSON)/;

/**
 * The policy's load error as the card shows it: the evaluator's own words,
 * less what they quote from the file. A parse error quotes the offending
 * source (the YAML code frame, or the snippet in a JSON "Unexpected token"),
 * and that line can hold a secret someone wrote into the policy file, which
 * would then sit on a page every project member can open. So the quoted
 * source goes, the line and column stay, and whatever the secret scanner
 * would flag in what is left is redacted too.
 */
export function policyErrorForDisplay(error: string): string {
  const unquoted = error.replace(YAML_CODE_FRAME, "$1").replace(JSON_SNIPPET, "$1, the file$2");
  return redactSecretLike(unquoted, REDACTION_PLACEHOLDER);
}

/** The gates a change meets under `policy`, in the order the evaluator runs them. */
export function projectGatesView(policy: EvalPolicy): ProjectGatesView {
  const requiredChecks = new Set(policy.merge?.requiredChecks ?? []);
  const gates: GateView[] = [
    // Not in any policy file: `buildEvaluators` puts it first on every change.
    {
      name: evaluatorLabel("secret_scan"),
      blocking: true,
      details: ["Runs on every change, whatever the policy says."],
    },
    ...policy.evaluators.map((entry) => gateFor(entry, policy, requiredChecks)),
  ];

  const ci = policy.ci;
  if (ci !== undefined && ci.steps.length > 0) {
    gates.push({
      name: "CI steps",
      blocking: ci.steps.some((step) => step.required),
      details: [
        "Declared in .stratum/ci.yaml. A required step must pass before the change merges.",
      ],
      checks: ci.steps.map((step) => ({ name: step.name, blocking: step.required })),
    });
  }

  return {
    state: "read",
    absent: policy.absent === true,
    source: policySourceOf(policy),
    ...(policy.configError !== undefined
      ? { error: policyErrorForDisplay(policy.configError) }
      : {}),
    gates,
    anyOnePasses: policy.requireAll === false,
  };
}

function gateFor(
  entry: EvaluatorConfig,
  policy: EvalPolicy,
  requiredChecks: ReadonlySet<string>,
): GateView {
  switch (entry.type) {
    case "diff": {
      const rules = (entry.forbiddenPatterns?.length ?? 0) + (entry.requiredPatterns?.length ?? 0);
      return {
        name: evaluatorLabel("diff"),
        blocking: true,
        details: [
          `At most ${count(entry.maxFiles ?? DEFAULT_MAX_FILES, "file")} and ${count(entry.maxLines ?? DEFAULT_MAX_LINES, "changed line")}.`,
          ...(rules > 0 ? [`Also checks ${count(rules, "path rule")} from the policy.`] : []),
        ],
      };
    }
    case "llm": {
      const advisory = entry.advisory === true;
      const model =
        entry.model !== undefined
          ? `Model: ${entry.model}.`
          : `Model: the default model, ${LLMEvaluator.DEFAULT_MODEL}.`;
      const details = [model];
      if (entry.provider !== undefined) {
        details.push(
          `Runs on the project's own ${entry.provider} key, stored as the project secret ${providerSecretName(entry.provider)}.`,
        );
      }
      details.push(
        advisory
          ? "Advisory: it posts its findings but never stops the change."
          : "A blocker or major finding stops the change.",
      );
      const checks = policy.review?.checks ?? [];
      return {
        name: "AI review",
        blocking: !advisory,
        details,
        ...(checks.length > 0
          ? {
              // A check in `error` mode fails the review gate, so it blocks
              // only when the review itself does.
              checks: checks.map((check) => ({
                name: check.name,
                blocking: check.mode === "error" && !advisory,
              })),
            }
          : {}),
      };
    }
    case "webhook": {
      const host = hostOf(entry.url);
      const details = [
        host !== null ? `Sends each change to ${host}.` : "Sends each change to a webhook.",
      ];
      if (entry.secretRef !== undefined) {
        details.push(`Signed with the project secret ${entry.secretRef}.`);
      } else if (entry.secret !== undefined) {
        details.push("Signed with a key written in the policy file.");
      }
      return { name: evaluatorLabel("webhook"), blocking: true, details };
    }
    case "checks": {
      const host = hostOf(entry.url);
      return {
        name: evaluatorLabel("checks"),
        // No verdict at evaluation: each check gates the merge only when
        // `merge.requiredChecks` names it.
        blocking: entry.checks.some((name) => requiredChecks.has(name)),
        details: [
          host !== null ? `Reported by ${host}.` : "Reported by an outside service.",
          `Signed with the project secret ${entry.secretRef}. A required check must pass before the change merges.`,
        ],
        checks: entry.checks.map((name) => ({ name, blocking: requiredChecks.has(name) })),
      };
    }
    case "github_checks":
      return {
        name: evaluatorLabel("github_checks"),
        blocking: entry.checks.some((name) => requiredChecks.has(name)),
        details: [
          `Read from GitHub Actions jobs in ${entry.workflows.join(", ")}, for a project that mirrors to GitHub. A required check must pass before the change merges.`,
        ],
        checks: entry.checks.map((name) => ({ name, blocking: requiredChecks.has(name) })),
      };
    case "sandbox":
      return {
        name: evaluatorLabel("sandbox"),
        blocking: true,
        // The command itself is not shown: it is free text from the file and
        // may carry a credential someone wrote inline.
        details: [
          entry.command !== undefined
            ? "Runs the policy's test command in a sandbox."
            : "Runs npm test in a sandbox.",
        ],
      };
    default: {
      // A type this page has no words for yet (a newer evaluator): still
      // listed, in words, so the list is never shorter than what runs.
      const type = (entry as { type: string }).type;
      return { name: evaluatorLabel(type), blocking: true, details: [] };
    }
  }
}
