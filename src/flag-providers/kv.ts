/**
 * The KV flag provider (SI-264): an OpenFeature provider over this instance's
 * own flag documents in `STATE` (`src/storage/flag-store.ts`). It is what
 * staging, self-hosters and any instance without a Flagship binding read, and
 * the fallback under Flagship.
 *
 * Targeting: a per-project override wins over a per-org override, which wins
 * over the flag's instance-wide value. With none of them the provider answers
 * the default it was given with reason `DEFAULT`, which `src/flags.ts` reads as
 * "no value" and replaces with the env var. Call sites never use this class:
 * they go through `src/flags.ts`.
 */
import {
  ErrorCode,
  type EvaluationContext,
  type JsonValue,
  type Provider,
  type ResolutionDetails,
  StandardResolutionReasons,
} from "@openfeature/server-sdk";
import { type FlagDocument, type StoredFlagValue, readFlagDocument } from "../storage/flag-store";

type ValueType = "boolean" | "string";

function attribute(context: EvaluationContext, key: string): string | undefined {
  const value = context[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function own(map: Record<string, StoredFlagValue> | undefined, key: string | undefined) {
  if (map === undefined || key === undefined || !Object.hasOwn(map, key)) return undefined;
  return map[key];
}

/** The stored value for this context, and whether an override chose it. */
function pick(
  doc: FlagDocument,
  context: EvaluationContext,
): { value: StoredFlagValue; targeted: boolean } | undefined {
  const project = own(doc.projects, attribute(context, "project"));
  if (project !== undefined) return { value: project, targeted: true };
  const org = own(doc.orgs, attribute(context, "org"));
  if (org !== undefined) return { value: org, targeted: true };
  if (doc.value !== undefined) return { value: doc.value, targeted: false };
  return undefined;
}

export class KvFlagProvider implements Provider {
  readonly metadata = { name: "Stratum KV flags" } as const;
  readonly runsOn = "server" as const;

  constructor(private readonly kv: KVNamespace | undefined) {}

  resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    context: EvaluationContext,
  ): Promise<ResolutionDetails<boolean>> {
    return this.resolve(flagKey, defaultValue, context, "boolean");
  }

  resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
    context: EvaluationContext,
  ): Promise<ResolutionDetails<string>> {
    return this.resolve(flagKey, defaultValue, context, "string");
  }

  async resolveNumberEvaluation(
    _flagKey: string,
    defaultValue: number,
  ): Promise<ResolutionDetails<number>> {
    // No flag here is a number; asking for one is a caller's mistake.
    return {
      value: defaultValue,
      reason: StandardResolutionReasons.ERROR,
      errorCode: ErrorCode.TYPE_MISMATCH,
    };
  }

  async resolveObjectEvaluation<T extends JsonValue>(
    _flagKey: string,
    defaultValue: T,
  ): Promise<ResolutionDetails<T>> {
    return {
      value: defaultValue,
      reason: StandardResolutionReasons.ERROR,
      errorCode: ErrorCode.TYPE_MISMATCH,
    };
  }

  private async resolve<T extends boolean | string>(
    flagKey: string,
    defaultValue: T,
    context: EvaluationContext,
    type: ValueType,
  ): Promise<ResolutionDetails<T>> {
    // No STATE binding (a unit test's bare env): nothing stored, so the default.
    if (this.kv === undefined || this.kv === null) {
      return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
    }
    const read = await readFlagDocument(this.kv, flagKey);
    if (!read.ok) {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: read.error === "malformed" ? ErrorCode.PARSE_ERROR : ErrorCode.GENERAL,
      };
    }
    const chosen = read.doc === null ? undefined : pick(read.doc, context);
    if (chosen === undefined) {
      return { value: defaultValue, reason: StandardResolutionReasons.DEFAULT };
    }
    const matches =
      type === "boolean" ? typeof chosen.value === "boolean" : typeof chosen.value === "string";
    if (!matches) {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.TYPE_MISMATCH,
      };
    }
    return {
      value: chosen.value as T,
      reason: chosen.targeted
        ? StandardResolutionReasons.TARGETING_MATCH
        : StandardResolutionReasons.STATIC,
    };
  }
}
