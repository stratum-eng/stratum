# Feature flags

Runtime feature flags (SI-264) are on/off switches, or small typed choices, that change
without a deploy and can apply to one org or one project. They sit behind the
[OpenFeature](https://openfeature.dev) provider interface. An instance with
`FLAG_PROVIDER = "flagship"` and a `FLAGS` binding reads them from Cloudflare Flagship;
every other instance (today that is all of them, production included, until the
production wiring lands) reads them from Stratum's own KV store. Every flag falls back to its
env var last, so an instance that stores no flag value behaves exactly as it did when
the flag was only a var.

The code is `src/flags.ts` (the registry and the one helper call sites use),
`src/flag-providers/` (the KV provider and the Flagship REST seam) and
`src/storage/flag-store.ts` (the KV keys).

## Flag or var?

A **flag** is a switch: it turns behaviour on or off, or picks one of a few modes, and
someone may reasonably want to flip it at 3 a.m. or for one invited team.

A **var** is configuration: URLs, ids, prices, budgets, timeouts, model names. It stays
in `wrangler.toml` (or a secret) and changes with a deploy.

`DEV_LOGIN_ENABLED` is a deploy-time var and must never become a flag: nothing that
opens a login backdoor may be flippable at runtime.

The flags today, each keyed by the kebab case of the var it replaced:

| Flag | Var (fallback) | Type | Values |
|------|----------------|------|--------|
| `repo-do-enabled` | `REPO_DO_ENABLED` | boolean | var `"true"` is on |
| `git-push-gated-enabled` | `GIT_PUSH_GATED_ENABLED` | boolean | var `"true"` is on |
| `browser-analytics` | `BROWSER_ANALYTICS` | boolean | var `"on"` is on |
| `async-review` | `ASYNC_REVIEW` | string | `off`, `advisory`, `all` |
| `signup-mode` | `SIGNUP_MODE` | string, guarded | `open`, `invite-only` |
| `beta-gate` | `BETA_GATE` | boolean, guarded | var `"1"` is on |
| `entitlements-enforce` | `ENTITLEMENTS_ENFORCE` | boolean | var `"1"` is on |
| `ci-checks-paused-projects` | `CI_CHECKS_PAUSED_PROJECTS` | string | project ids or `<namespace>/<slug>`, comma or space separated |

A flag's var is parsed exactly as the code parsed it before it was a flag, so
`BROWSER_ANALYTICS = "ON"` is still off.

## Reading a flag

Call sites use the helper and nothing else, never a provider, the KV keys or the
`FLAGS` binding:

```ts
import { flags, projectFlagScope } from "../flags";

const gated = await flags.getBoolean(env, "git-push-gated-enabled", projectFlagScope(project));
const mode = await flags.getString(env, "async-review");
```

A flag read is async. Pass the org and project when the call site has them
(`projectFlagScope` builds both from a project entry); pass nothing when it has
neither. The evaluation context is `targetingKey` = the org slug, plus `org` and
`project` (`<org>/<slug>`, lower case, no `@`) attributes.

## Fallback order

1. **Flagship**, when `FLAG_PROVIDER = "flagship"` and a `FLAGS` binding is present.
   The default passed to the binding is always the flag's var value. A result with any
   `errorCode`, or with reason `DISABLED`, is no value: a disabled Flagship flag serves
   its own default variation, not ours.
2. **KV**: the flag's keys in the `STATE` namespace (see [KV key layout](#kv-key-layout)),
   with a per-project override winning over a per-org override, which wins over the
   instance-wide value. Reads are cached per isolate for 30 seconds, per key.
3. **The env var.**

`FLAG_PROVIDER = "flagship"` without a `FLAGS` binding logs one warning per isolate
and reads KV.

**Sign-up fails safe.** `signup-mode` and `beta-gate` decide who may create an
account. For them, any provider error (a Flagship `errorCode`, a failed or malformed
KV read, a value the flag does not accept) goes straight to the env var, skipping KV,
so a provider value can only open sign-up wider than the var says when it came from a
successful read.

## Changing a flag

The instance administrator (`ADMIN_EMAIL`, signed in with a browser session) uses
`/admin/flags`, or `GET`/`PUT /api/admin/flags[/:name]` from that same session. Agent
credentials, API tokens and the admin API key are refused: a flip is always a person.
The API body is `{ "value": <boolean or string, or null to unset>, "org"?: "<org>",
"project"?: "<org>/<slug>", "confirm"?: "<flag name>" }`.

- `signup-mode` and `beta-gate` need their name typed (`confirm`) to change.
- `repo-do-enabled` cannot be switched on where the `REPO_OBJECTS` bucket is not
  bound: the merge fast path would throw at merge time.
- Every flip writes an audit row, `flag.changed`, with the flag, the value before and
  after, the scope, the provider that took it and who made it.

Where a flip goes:

- **KV provider**: to KV. Per-org and per-project overrides are set here too.
- **Flagship with a `FLAGSHIP_API_TOKEN` secret** (and `CLOUDFLARE_ACCOUNT_ID` and
  `FLAGSHIP_APP_ID` vars): Stratum sets the flag's default variation through the
  Flagship REST API (`PUT /accounts/{account_id}/flagship/apps/{app_id}/flags/{key}`,
  creating the flag or the variation when missing, enabling it and keeping its rules),
  reads the flag back to check it (see below), then mirrors the value to KV. Per-org
  and per-project overrides under Flagship are edited in Flagship's dashboard.
- **Flagship without the token**: the page is read-only and says flags change in the
  Flagship dashboard. Use an app-scoped token with Flagship App Write.

A flip takes up to about 30 seconds to reach every request, under either provider.

### Two flips at the same moment (SI-267)

- **KV**: each scope is its own key, so a flip writes only its own scope's key. Two
  flips of one flag at different scopes (say instance-wide and one org) both survive,
  also on a flag that still has a pre-SI-267 document (see
  [KV key layout](#kv-key-layout)). Two flips of the *same* scope are
  last-writer-wins, as KV is.
- **Flagship**: its API has no PATCH and no precondition (no version, ETag or
  `If-Match`; a flag carries only `updated_at` and `updated_by`), and a PUT replaces the
  whole flag, so a flip sends back the rules it read. After the PUT Stratum reads the
  flag again. If its rules are no longer the ones the flip read and sent, or it no
  longer serves the flipped value by default (a dashboard tab saved an older copy over
  it), or it cannot be read back, the flip still counts but the administrator gets a
  plain warning to check the flag in the Flagship dashboard: on the page, and as
  `warning` in the API's response. The audit row carries `flagshipCheck`
  (`rules-changed`, `value-replaced` or `unverified`). A dashboard edit that reaches
  Flagship inside the one round trip between the flip's read and its PUT is replaced by
  the PUT and cannot be detected afterwards; Flagship's change history
  (`wrangler flagship flags changelog`) shows it.

## KV key layout

In the `STATE` namespace, one key per scope of a flag, each holding
`{ "value": <boolean or string> }` (override keys also carry the value as KV metadata,
so listing them needs no read per key):

| Key | Scope |
|-----|-------|
| `flag:<name>` | everyone (the instance-wide value) |
| `flag:<name>:org:<org>` | one org; `<org>` is the slug, lower case, no `@` |
| `flag:<name>:project:<org>/<slug>` | one project |

`<name>` comes only from the registry. `<org>` and `<slug>` come only from validated
identifiers (`isFlagOrg`, `isFlagProject` in `src/storage/flag-store.ts`: lower case
letters, digits, `-`, and `_` in a project slug), which can hold neither `:` nor `/`, so
two scopes can never share a key.

An evaluation reads `flag:<name>`, plus the org key and the project key when the call
site passes them: at most three reads, each cached, and never a KV list. The admin page
lists a flag's overrides by the `flag:<name>:` prefix.

**Before SI-267** a flag was one document under `flag:<name>`:
`{ "value": v, "orgs": { "<org>": v }, "projects": { "<org>/<slug>": v } }`. There is
no migration step: such a document's overrides stay where they are and are read as a
fallback, applying when their scope has no key of its own (a scope's own key always
wins). Nothing ever copies a legacy override into a per-scope key: KV has no
compare-and-set, so such a copy could land after a flip of that scope made at the same
moment and overwrite it with the old value. Nothing set before SI-267 is lost.

- **An org or project flip** writes only that scope's key.
- **Unsetting an org or project** deletes its key, except when the legacy document
  names that scope: then the key gets a tombstone, `{ "unset": true }` (with
  `{ "unset": true }` as its metadata), so the legacy value cannot come back. A
  tombstone reads as "no override here, and ignore the legacy value for this scope".
  The admin page and `GET /api/admin/flags` do not list tombstones. Setting the scope
  again replaces it.
- **An instance-wide flip** rewrites `flag:<name>` with the new value and the legacy
  overrides it held, carried along unchanged: it never adds to or removes from them, so
  it neither drops nor brings back a scope. Unsetting the instance-wide value keeps the
  document with its legacy overrides and no `value`.

## Production on Flagship

1. Create a Flagship app and add the binding to the production environment in
   `wrangler.toml`: `[[env.production.flagship]] binding = "FLAGS"`, `app_id = "..."`.
2. Create each flag in the app with the same key and type as the registry, and the
   production value as its default variation. A flag Flagship does not have answers
   `FLAG_NOT_FOUND` and falls through to KV, then the var, so creating them can come
   after the switch.
3. Set `FLAG_PROVIDER = "flagship"` in `[env.production.vars]`. Optionally set the
   `FLAGSHIP_API_TOKEN` secret and `FLAGSHIP_APP_ID` var so `/admin/flags` can write.

## Switching production back to KV

Unset `FLAG_PROVIDER` (or set it to `kv`) and deploy. Every flip made through
`/admin/flags` under Flagship was mirrored to KV, so KV already holds those values.
Values changed only in Flagship's dashboard, and per-org rules made there, are not in
KV: set them again on `/admin/flags` after switching.

## Adding a flag

1. Add an entry to `FLAG_DEFINITIONS` in `src/flags.ts`: its kebab-case name, its var,
   its type, `fromVar` (the var's exact current meaning), and for a string flag the
   values it accepts. Mark it `guarded` only if it decides who may sign up.
2. Add the var's name to `FlagVar`, and keep the var's type in `src/types.ts`.
3. Replace each read of the var with `flags.getBoolean` or `flags.getString`,
   threading `await` and passing the org and project where the call site has them.
4. Point the var's comment in `wrangler.toml` at this page.
5. Under Flagship, create the flag in the app.
