/**
 * Runtime feature flags (SI-264), behind the OpenFeature provider interface.
 *
 * A flag is an on/off switch (or a small typed choice) that can change without
 * a deploy, and for one org or project alone. Plain configuration (URLs, ids,
 * prices, budgets, timeouts, model names) stays an env var. Every flag here
 * used to be an env var and still has one: the var is the last fallback, so an
 * instance that stores no flag value behaves exactly as it did before.
 *
 * Where a value comes from, first answer wins:
 *   1. Flagship, through its Workers binding, when `FLAG_PROVIDER = "flagship"`
 *      and a `FLAGS` binding is present. An error or a disabled flag is no value.
 *   2. This instance's KV store (`STATE`, `flag:<name>` and one key per org or
 *      project override; `src/storage/flag-store.ts`).
 *   3. The env var, parsed exactly as the code parsed it before.
 *
 * `beta-gate` and `signup-mode` decide who may create an account, so they fail
 * safe: any provider error goes straight to the env var, skipping KV, and only
 * a successful read may make sign-up more open than the var says.
 *
 * Call sites use {@link flags} and nothing else: never a provider, the KV
 * keys or the binding. Read docs/developer/feature-flags.md before adding
 * a flag. `DEV_LOGIN_ENABLED` is deliberately not a flag and never will be.
 */
import { FlagshipServerProvider } from "@cloudflare/flagship/server";
import type {
  EvaluationContext,
  Logger as OpenFeatureLogger,
  Provider,
  ResolutionDetails,
} from "@openfeature/server-sdk";
import { KvFlagProvider } from "./flag-providers/kv";
import { isFlagOrg, isFlagProject } from "./storage/flag-store";
import type { Env } from "./types";
import { createLogger } from "./utils/logger";

/** Env vars that became flags. Each flag's var is its last fallback. */
export type FlagVar =
  | "REPO_DO_ENABLED"
  | "GIT_PUSH_GATED_ENABLED"
  | "BROWSER_ANALYTICS"
  | "ASYNC_REVIEW"
  | "SIGNUP_MODE"
  | "BETA_GATE"
  | "ENTITLEMENTS_ENFORCE"
  | "CI_CHECKS_PAUSED_PROJECTS";

/**
 * What flag evaluation reads from the environment. Every field is optional so
 * a helper that took `Pick<Env, "SOME_VAR">` can keep taking a bare object.
 */
export type FlagEnv = Partial<Pick<Env, FlagVar | "STATE" | "FLAGS" | "FLAG_PROVIDER">>;

interface FlagBase {
  name: string;
  envVar: FlagVar;
  /** One line for the admin page. */
  description: string;
  /** Decides who may sign up: fails safe, and needs its name typed to change. */
  guarded: boolean;
}

export interface BooleanFlagDefinition extends FlagBase {
  type: "boolean";
  /** The var's meaning, exactly as the code read it before it was a flag. */
  fromVar(raw: string | undefined): boolean;
}

export interface StringFlagDefinition extends FlagBase {
  type: "string";
  fromVar(raw: string | undefined): string;
  /** The values it may take, when it is a choice; absent for free text. */
  values?: readonly string[];
  /** Whether a stored or submitted value is one this flag accepts. */
  accepts(value: string): boolean;
}

export type FlagDefinition = BooleanFlagDefinition | StringFlagDefinition;

const ASYNC_REVIEW_VALUES = ["off", "advisory", "all"] as const;
const SIGNUP_MODE_VALUES = ["open", "invite-only"] as const;
/** Project ids and `<ns>/<slug>` references, separated by commas or spaces. */
const PROJECT_LIST = /^[A-Za-z0-9_@/.,\s-]*$/;
const MAX_PROJECT_LIST = 4096;

/** Every runtime flag. Keys are the kebab case of their var. */
export const FLAG_DEFINITIONS = {
  "repo-do-enabled": {
    name: "repo-do-enabled",
    envVar: "REPO_DO_ENABLED",
    type: "boolean",
    description:
      "Route merges through the per-repository Durable Object (ADR 004). Needs the REPO_OBJECTS bucket.",
    guarded: false,
    fromVar: (raw) => raw === "true",
  },
  "git-push-gated-enabled": {
    name: "git-push-gated-enabled",
    envVar: "GIT_PUSH_GATED_ENABLED",
    type: "boolean",
    description: "Send a push to a project's default branch through the change gate.",
    guarded: false,
    fromVar: (raw) => raw === "true",
  },
  "browser-analytics": {
    name: "browser-analytics",
    envVar: "BROWSER_ANALYTICS",
    type: "boolean",
    description: "Load product analytics in the browser (SI-188). Also needs POSTHOG_PUBLIC_KEY.",
    guarded: false,
    fromVar: (raw) => raw === "on",
  },
  "async-review": {
    name: "async-review",
    envVar: "ASYNC_REVIEW",
    type: "string",
    description: "Run AI reviews as queued jobs: off, advisory reviews only, or all reviews.",
    guarded: false,
    values: ASYNC_REVIEW_VALUES,
    accepts: (value) => (ASYNC_REVIEW_VALUES as readonly string[]).includes(value),
    fromVar: (raw) => {
      const value = raw?.trim().toLowerCase();
      return value === "advisory" || value === "all" ? value : "off";
    },
  },
  "signup-mode": {
    name: "signup-mode",
    envVar: "SIGNUP_MODE",
    type: "string",
    description: "Open sign-up, or new accounts only for invited people (SI-172).",
    guarded: true,
    values: SIGNUP_MODE_VALUES,
    accepts: (value) => (SIGNUP_MODE_VALUES as readonly string[]).includes(value),
    fromVar: (raw) => (raw === "invite-only" ? "invite-only" : "open"),
  },
  "beta-gate": {
    name: "beta-gate",
    envVar: "BETA_GATE",
    type: "boolean",
    description: "Every new account needs a referral code. Also needs REFERRAL_SERVICE_URL.",
    guarded: true,
    fromVar: (raw) => raw === "1",
  },
  "entitlements-enforce": {
    name: "entitlements-enforce",
    envVar: "ENTITLEMENTS_ENFORCE",
    type: "boolean",
    description: "Plan limits refuse instead of only being recorded. Needs the billing service.",
    guarded: false,
    fromVar: (raw) => raw === "1",
  },
  "ci-checks-paused-projects": {
    name: "ci-checks-paused-projects",
    envVar: "CI_CHECKS_PAUSED_PROJECTS",
    type: "string",
    description:
      "Projects whose first-party CI checks are switched off, by id or <namespace>/<slug>.",
    guarded: false,
    accepts: (value) => value.length <= MAX_PROJECT_LIST && PROJECT_LIST.test(value),
    fromVar: (raw) => raw ?? "",
  },
} as const satisfies Record<string, FlagDefinition>;

export type FlagName = keyof typeof FLAG_DEFINITIONS;
export type BooleanFlagName = {
  [K in FlagName]: (typeof FLAG_DEFINITIONS)[K]["type"] extends "boolean" ? K : never;
}[FlagName];
export type StringFlagName = Exclude<FlagName, BooleanFlagName>;
export type FlagValue = boolean | string;

export const FLAG_NAMES = Object.keys(FLAG_DEFINITIONS) as FlagName[];

export function isFlagName(value: unknown): value is FlagName {
  return typeof value === "string" && Object.hasOwn(FLAG_DEFINITIONS, value);
}

export function flagDefinition(name: FlagName): FlagDefinition {
  return FLAG_DEFINITIONS[name];
}

/** Who a flag is evaluated for. Absent when the call site has no org or project. */
export interface FlagScope {
  /** Org (namespace) slug, with or without its `@`. */
  org?: string | undefined;
  /** `<org>/<slug>` of a project, with or without the `@`. */
  project?: string | undefined;
}

/**
 * An org slug as flags key it: lower case, no `@`; null when it is not one.
 * The alphabet is the KV store's (`isFlagOrg`), which has no `:` or `/`, so a
 * normalized org can never make two flag scopes share a KV key.
 */
export function normalizeOrg(value: string): string | null {
  const org = value.trim().toLowerCase().replace(/^@/, "");
  return isFlagOrg(org) ? org : null;
}

/** A project as flags key it: `<org>/<slug>`, lower case; null when it is not one. */
export function normalizeProject(value: string): string | null {
  const [org, slug, ...rest] = value.trim().toLowerCase().replace(/^@/, "").split("/");
  if (org === undefined || slug === undefined || rest.length > 0) return null;
  const normalizedOrg = normalizeOrg(org);
  if (normalizedOrg === null) return null;
  const project = `${normalizedOrg}/${slug}`;
  return isFlagProject(project) ? project : null;
}

/** The scope of a project, for a call site that holds one. */
export function projectFlagScope(project: {
  namespace?: string | undefined;
  slug?: string | undefined;
}): FlagScope {
  if (!project.namespace) return {};
  const org = normalizeOrg(project.namespace);
  if (org === null) return {};
  const ref = project.slug ? normalizeProject(`${org}/${project.slug}`) : null;
  return ref !== null ? { org, project: ref } : { org };
}

/**
 * The OpenFeature evaluation context: `targetingKey` is the org slug, with
 * `org` and `project` as attributes. Names that are not valid slugs are left
 * out rather than passed through.
 */
export function evaluationContext(scope: FlagScope = {}): EvaluationContext {
  const org = scope.org !== undefined ? normalizeOrg(scope.org) : null;
  const project = scope.project !== undefined ? normalizeProject(scope.project) : null;
  return {
    ...(org !== null ? { targetingKey: org, org } : {}),
    ...(project !== null ? { project } : {}),
  };
}

export type FlagProviderKind = "flagship" | "kv";
export type FlagSource = "flagship" | "kv" | "var";

export interface FlagEvaluation<T extends FlagValue = FlagValue> {
  value: T;
  source: FlagSource;
}

let warnedNoBinding = false;
let moduleLogger: ReturnType<typeof createLogger> | undefined;
function logger() {
  moduleLogger ??= createLogger({ component: "flags" });
  return moduleLogger;
}

/**
 * Which provider this environment reads. `FLAG_PROVIDER = "flagship"` without
 * a `FLAGS` binding logs one warning per isolate and reads KV.
 */
export function flagProviderKind(env: FlagEnv): FlagProviderKind {
  if (env.FLAG_PROVIDER?.trim().toLowerCase() !== "flagship") return "kv";
  if (env.FLAGS) return "flagship";
  if (!warnedNoBinding) {
    warnedNoBinding = true;
    logger().warn(
      'FLAG_PROVIDER is "flagship" but no FLAGS binding is bound; reading flags from KV instead.',
    );
  }
  return "kv";
}

// One provider per binding object: env differs per request in tests and may in
// Workers, so nothing is registered on OpenFeature's global singleton.
const flagshipProviders = new WeakMap<object, FlagshipServerProvider>();
const kvProviders = new WeakMap<object, KvFlagProvider>();
const NO_STATE_PROVIDER = new KvFlagProvider(undefined);

function flagshipProvider(binding: Flagship): FlagshipServerProvider {
  let provider = flagshipProviders.get(binding);
  if (provider === undefined) {
    provider = new FlagshipServerProvider({ binding });
    flagshipProviders.set(binding, provider);
  }
  return provider;
}

function kvProvider(env: FlagEnv): KvFlagProvider {
  const kv = env.STATE;
  if (kv === undefined || kv === null) return NO_STATE_PROVIDER;
  let provider = kvProviders.get(kv);
  if (provider === undefined) {
    provider = new KvFlagProvider(kv);
    kvProviders.set(kv, provider);
  }
  return provider;
}

const providerLogger: OpenFeatureLogger = {
  error: (...args) => logger().warn("Flag provider error", { detail: args.map(String).join(" ") }),
  warn: (...args) => logger().warn("Flag provider warning", { detail: args.map(String).join(" ") }),
  info: () => {},
  debug: () => {},
};

async function resolve(
  provider: Provider,
  def: FlagDefinition,
  fallback: FlagValue,
  context: EvaluationContext,
): Promise<ResolutionDetails<FlagValue>> {
  try {
    return def.type === "boolean"
      ? await provider.resolveBooleanEvaluation(
          def.name,
          fallback as boolean,
          context,
          providerLogger,
        )
      : await provider.resolveStringEvaluation(
          def.name,
          fallback as string,
          context,
          providerLogger,
        );
  } catch (error) {
    return {
      value: fallback,
      reason: "ERROR",
      errorCode: "GENERAL" as ResolutionDetails<FlagValue>["errorCode"],
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}

/** A provider's answer as a value this flag accepts, or undefined when it is not one. */
function accepted(def: FlagDefinition, value: unknown): FlagValue | undefined {
  if (def.type === "boolean") return typeof value === "boolean" ? value : undefined;
  return typeof value === "string" && def.accepts(value) ? value : undefined;
}

/** The env var's value, read as the code read it before it was a flag. */
export function varValue(env: FlagEnv, name: FlagName): FlagValue {
  const def = flagDefinition(name);
  return def.fromVar(env[def.envVar]);
}

/** Evaluates a flag and says where the value came from. */
export async function evaluateFlag(
  env: FlagEnv,
  name: FlagName,
  scope: FlagScope = {},
): Promise<FlagEvaluation> {
  const def = flagDefinition(name);
  const fallback = def.fromVar(env[def.envVar]);
  const context = evaluationContext(scope);

  if (flagProviderKind(env) === "flagship" && env.FLAGS) {
    // The default passed in is always the var, so a binding that answers its
    // default on an error still answers what this instance would do without it.
    const result = await resolve(flagshipProvider(env.FLAGS), def, fallback, context);
    const value = result.errorCode === undefined ? accepted(def, result.value) : undefined;
    if (value !== undefined && result.reason !== "DISABLED") {
      return { value, source: "flagship" };
    }
    // A disabled flag serves Flagship's own default variation, not ours, so it
    // is no value either; but it is not an error, so KV still gets its say.
    if (def.guarded && result.reason !== "DISABLED") return { value: fallback, source: "var" };
  }

  const result = await resolve(kvProvider(env), def, fallback, context);
  if (result.errorCode !== undefined || result.reason === "DEFAULT") {
    if (result.errorCode !== undefined) {
      logger().warn("Could not read a flag from KV; using its env var", {
        flag: name,
        errorCode: result.errorCode,
      });
    }
    return { value: fallback, source: "var" };
  }
  const value = accepted(def, result.value);
  return value !== undefined ? { value, source: "kv" } : { value: fallback, source: "var" };
}

/** The one helper call sites use. */
export const flags = {
  async getBoolean(env: FlagEnv, name: BooleanFlagName, scope: FlagScope = {}): Promise<boolean> {
    return (await evaluateFlag(env, name, scope)).value === true;
  },
  async getString(env: FlagEnv, name: StringFlagName, scope: FlagScope = {}): Promise<string> {
    const { value } = await evaluateFlag(env, name, scope);
    return typeof value === "string" ? value : String(value);
  },
};

/** Tests only: forget the once-per-isolate warning. */
export function resetFlagWarningsForTests(): void {
  warnedNoBinding = false;
}
