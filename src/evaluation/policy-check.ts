/**
 * Checking a policy file before it is committed (SI-229).
 *
 * A `.stratum/policy.yaml` that doesn't parse, or names an evaluator Stratum
 * can't build, blocks every merge on the default branch until it is fixed.
 * This runs the same rules the gates use on text the caller sends, and ties
 * each problem to a line and column so a person or an agent can fix it
 * before it lands. It reads nothing and writes nothing.
 */
import YAML, { type Document, isMap, isScalar, isSeq, LineCounter, type Node } from "yaml";
import type { LlmProviderCatalog } from "./llm-providers";
import { evaluatorEntryRejections, parsePolicyContent } from "./policy-loader";

/**
 * The most policy text a check reads. A policy is a few hundred bytes; the
 * loader has no limit of its own beyond the 10 MB repository file read, which
 * is far more than any parse here should be asked to do.
 */
export const POLICY_CHECK_MAX_BYTES = 64 * 1024;

/** The evaluator types Stratum can build (`buildEvaluators`). */
export const KNOWN_EVALUATOR_TYPES = [
  "diff",
  "llm",
  "checks",
  "github_checks",
  "webhook",
  "sandbox",
] as const;

export interface PolicyCheckError {
  /** 1-based, as editors count. */
  line: number;
  column: number;
  message: string;
}

export interface PolicyCheckResult {
  valid: boolean;
  errors: PolicyCheckError[];
  /** The evaluator types the policy would run, in order; empty when invalid. */
  evaluators: string[];
}

const silent = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child() {
    return silent;
  },
} as unknown as Parameters<typeof parsePolicyContent>[2];

/**
 * Check policy text with the rules the merge gates use.
 *
 * @param content - The file's text, as it would be committed
 * @param providers - The operator's LLM providers, which an `llm` entry may name
 * @param format - `yaml` for `.stratum/policy.yaml`, `json` for `stratum.config.json`
 */
export function checkPolicyContent(
  content: string,
  providers: LlmProviderCatalog,
  format: "yaml" | "json" = "yaml",
): PolicyCheckResult {
  const errors: PolicyCheckError[] = [];
  const invalid = (): PolicyCheckResult => ({ valid: false, errors, evaluators: [] });

  if (content.trim() === "") {
    errors.push({
      line: 1,
      column: 1,
      message: "The policy file is empty; it needs an 'evaluators' list",
    });
    return invalid();
  }

  const lines = new LineCounter();
  // JSON is YAML 1.2, so one parser gives positions for both formats.
  const doc: Document = YAML.parseDocument(content, { lineCounter: lines, uniqueKeys: true });
  for (const error of doc.errors) {
    const at = error.linePos?.[0];
    errors.push({
      line: at?.line ?? 1,
      column: at?.col ?? 1,
      message: firstLine(error.message),
    });
  }
  if (errors.length > 0) return invalid();

  const at = (node: Node | null | undefined, fallback = { line: 1, column: 1 }) => {
    const offset = node?.range?.[0];
    if (offset === undefined) return fallback;
    const pos = lines.linePos(offset);
    return { line: pos.line, column: pos.col };
  };

  const root = doc.contents;
  if (!isMap(root)) {
    errors.push({ ...at(root), message: "The policy must be a mapping with an 'evaluators' list" });
    return invalid();
  }

  const evaluators = root.get("evaluators", true) as Node | undefined;
  if (evaluators === undefined) {
    errors.push({ line: 1, column: 1, message: "Missing 'evaluators': the list of gates to run" });
  } else if (!isSeq(evaluators)) {
    errors.push({ ...at(evaluators), message: "'evaluators' must be a list" });
  } else {
    evaluators.items.forEach((item, index) => {
      const node = item as Node;
      if (!isMap(node)) {
        errors.push({
          ...at(node),
          message: `evaluators[${index}] must be a mapping with a 'type'`,
        });
        return;
      }
      const type = node.get("type", true) as Node | undefined;
      if (!isScalar(type) || typeof type.value !== "string") {
        errors.push({ ...at(type ?? node), message: `evaluators[${index}] has no string 'type'` });
        return;
      }
      if (!(KNOWN_EVALUATOR_TYPES as readonly string[]).includes(type.value)) {
        errors.push({
          ...at(type),
          message: `Unknown evaluator type '${type.value}'; known types are ${KNOWN_EVALUATOR_TYPES.join(", ")}`,
        });
        return;
      }
      for (const reason of evaluatorEntryRejections(node.toJSON(), index, providers)) {
        errors.push({ ...at(node), message: reason });
      }
    });
  }

  const minScore = root.get("minScore", true) as Node | undefined;
  if (minScore !== undefined) {
    const value = isScalar(minScore) ? minScore.value : undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      errors.push({ ...at(minScore), message: "'minScore' must be a number from 0 to 1" });
    }
  }
  const requireAll = root.get("requireAll", true) as Node | undefined;
  if (
    requireAll !== undefined &&
    !(isScalar(requireAll) && typeof requireAll.value === "boolean")
  ) {
    errors.push({ ...at(requireAll), message: "'requireAll' must be true or false" });
  }
  if (errors.length > 0) return invalid();

  // Everything the per-line checks don't cover (two `llm` entries, a check
  // name declared twice, a malformed `merge` block) is the loader's to say.
  // CI step names aren't known here, so `merge.requiredChecks` naming one is
  // left for the gate to judge rather than refused.
  const parsed = parsePolicyContent(content, format, silent, providers, null);
  if (parsed.status === "malformed") {
    errors.push({ ...at(evaluators), message: parsed.reason });
    return invalid();
  }
  if (parsed.policy.configError !== undefined) {
    errors.push({ ...at(evaluators), message: parsed.policy.configError });
    return invalid();
  }
  return { valid: true, errors, evaluators: parsed.policy.evaluators.map((entry) => entry.type) };
}

function firstLine(message: string): string {
  return message.split("\n")[0]?.trim() ?? message;
}
