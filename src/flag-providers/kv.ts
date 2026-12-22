/**
 * The KV flag provider (SI-264): an OpenFeature provider over this instance's
 * own flag keys in `STATE` (`src/storage/flag-store.ts`): one evaluation reads
 * the flag's instance key and, when the context has them, its org and project
 * keys. It is what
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
import { type FlagValuesRead, readFlagValues, type StoredFlagValue } from "../storage/flag-store";

type ValueType = "boolean" | "string";

function attribute(context: EvaluationContext, key: string): string | undefined {
  const value = context[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function own(map: Record<string, StoredFlagValue> | undefined, key: string | undefined) {
  if (map === undefined || key === undefined || !Object.hasOwn(map, key)) return undefined;
  return map[key];
}

/**
 * The stored value for this context, and whether an override chose it. A
 * scope's own key wins over the same scope in a legacy document, and a
 * tombstone in it (the scope was unset) hides that legacy entry; a project
 * beats an org, which beats the instance-wide value.
 */
function pick(
  read: Extract<FlagValuesRead, { ok: true }>,
  context: EvaluationContext,
): { value: StoredFlagValue; targeted: boolean } | undefined {
  const project =
    read.project ??
    (read.projectUnset ? undefined : own(read.doc?.projects, attribute(context, "project")));
  if (project !== undefined) return { value: project, targeted: true };
  const org =
    read.org ?? (read.orgUnset ? undefined : own(read.doc?.orgs, attribute(context, "org")));
  if (org !== undefined) return { value: org, targeted: true };
  if (read.doc?.value !== undefined) return { value: read.doc.value, targeted: false };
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
    const read = await readFlagValues(this.kv, flagKey, {
      org: attribute(context, "org"),
      project: attribute(context, "project"),
    });
    if (!read.ok) {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: read.error === "malformed" ? ErrorCode.PARSE_ERROR : ErrorCode.GENERAL,
      };
    }
    const chosen = pick(read, context);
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
