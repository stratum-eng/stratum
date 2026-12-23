# Organizations API

## List Organizations
`GET /api/orgs`

## Get Organization
`GET /api/orgs/:slug`

Members only (anyone else gets `404`). `ipAllowlist` is included only for the
org's admins and owner; `GET /api/orgs` leaves it out for everyone.

## Create Organization
`POST /api/orgs`

The caller becomes the org's owner and an admin member in the same write; if
that write fails, no org is created.

## SSO Connection (org admins/owner)

- `PUT /api/orgs/:slug/sso` — create or replace the org's OIDC connection
- `GET /api/orgs/:slug/sso` — read the connection (secrets redacted)
- `DELETE /api/orgs/:slug/sso` — delete the connection
- `POST /api/orgs/:slug/sso/verify-domains` — verify email domains via DNS TXT
- `POST /api/orgs/:slug/sso/enable` — enable (requires verified domains)
- `POST /api/orgs/:slug/sso/disable` — disable
- `POST /api/orgs/:slug/sso/scim-token` — rotate the SCIM bearer token

See the [OpenAPI specification](../openapi.yml) for full request/response
shapes, and [Authentication](../authentication.md) for the SCIM token class.

## Security policy

- `GET /api/orgs/:slug/security` — read the policy (any member). For an admin
  or the owner, the response also carries `secondFactorImpact`, and
  `tokenLifetimeImpact` while a maximum token lifetime is set.
- `PUT /api/orgs/:slug/security` — `{ "requireSecondFactor": true }` (admins/owner).
  Each field (`requireSecondFactor`, `ipAllowlist`, `maxTokenLifetimeDays`,
  `requireSsoForVerifiedDomains`) may be sent alone.

With `requireSecondFactor` on, a member's browser session reaches this org's
projects, `/api/orgs/:slug/` endpoints and the org's pages under
`/orgs/:slug/` only if it passed a passkey or recovery-code check, or
signed in through this org's own SSO. Otherwise those requests return
`403 SECOND_FACTOR_REQUIRED`. Two requests stay open to every member's
session: reading the policy (`GET /api/orgs/:slug/security`) and leaving the
org. The policy never affects members' personal
projects, other orgs, or account settings. See
[Passkeys and two-factor sign-in](../../user-guide/passkeys.md). Turning it on
returns `409 ADMIN_SECOND_FACTOR_REQUIRED` until you have a passkey yourself.
API tokens, the legacy key, agent tokens, OAuth grants and workspace remote
credentials are held to the same policy when they are **used**, by how the
session that created them had signed in. Each credential records that. One
created from a session with a second factor meets every org's policy; one
created from a session that signed in through this org's SSO meets this org's;
any other, including every credential created before this was recorded, meets
none. A credential that does not meet the policy gets
`403 SECOND_FACTOR_REQUIRED` on this org's projects (including git clone and
push) and `/api/orgs/:slug/` endpoints, and keeps all of its other access.
Creating it again from a session that meets the policy restores access. See
[Using credentials](../../user-guide/passkeys.md#using-credentials).

`secondFactorImpact` counts the members' live credentials the policy refuses:
`{ members, apiTokens, agents, oauthGrants, accountKeys }`. Read it before
turning the policy on. `accountKeys` is an upper bound, because a disabled
legacy key cannot be told from a live one.

The policy also applies when a credential is created: a session that has not
met it cannot mint an unbound API token, a token bound to this org or its
projects, an agent token, a rotated legacy key, or an OAuth grant (MCP/CLI
consent). Those requests return `403 SECOND_FACTOR_REQUIRED`. Tokens bound to
other targets are unaffected. See
[Creating credentials](../../user-guide/passkeys.md#creating-credentials).

### IP allowlist

- `PUT /api/orgs/:slug/security` — `{ "ipAllowlist": ["203.0.113.0/24", "2001:db8::/32"] }`
  (admins/owner). `[]` removes the restriction.

When the list is non-empty, requests from outside it cannot use the access the
org grants. This covers its projects (including git clone and push), its
`/api/orgs/:slug/` endpoints, and creating projects in it. Every credential is
covered: sessions, API tokens, agent tokens, and OAuth grants. Those requests
return `403 IP_NOT_ALLOWED`, with `org` and the `ip` Stratum saw. A caller who is
not a member gets the usual `404` instead. Anonymous reads of public projects,
the SSO sign-in flow, SCIM, and leaving the org are not restricted. The client
address comes from `CF-Connecting-IP` only, and a request without it is refused.

Entries are IPv4 or IPv6 addresses or CIDR ranges, at most 100. They are returned
in canonical form. Saving a list that excludes your own current address returns
`409 IP_ALLOWLIST_SELF_LOCKOUT`; add `"allowSelfLockout": true` to save it
anyway. Changes are audited as `org.ip_allowlist_changed`. Refusals are audited
as `org.ip_access_denied`, at most once per member per org every 10 minutes. See
[Organization IP allowlists](../../user-guide/org-ip-allowlist.md).

### Maximum API token lifetime

- `PUT /api/orgs/:slug/security` — `{ "maxTokenLifetimeDays": 90 }`
  (admins/owner). One of `30`, `90`, `365`, or `null` (or `"off"`) for no
  limit; anything else is `400`. Stored in KV; a change writes one
  `org.token_lifetime_changed` audit entry.

With a limit set, every API token that can reach the org must expire within
that many days of its creation. Creating a token bound to the org or one of its
projects without such an expiry returns `400 TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT`,
or `503` with the same code and `maxTokenLifetimeDays: null` when the limit
could not be read (no token is created).
An existing token that breaks the limit, account-wide or bound, is refused on
the org's projects (including git clone and push and MCP) and
`/api/orgs/:slug/` endpoints with `403 TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT`,
carrying `org` and `maxTokenLifetimeDays`. Reading the security policy and
leaving the org stay open. A non-member gets the usual `404`. The token keeps
its access everywhere else. OAuth grants, sessions, agent tokens and the legacy
key are not affected.

`tokenLifetimeImpact` counts the members' live API tokens that reach the org and
break the limit: `{ apiTokens, members }`. If more than 10,000 tokens reach the
org, only the oldest 10,000 are checked and `truncated: true` is added: the real
numbers are then at least these, even when they are `0`. Counts only, never
names. See
[Organization API token lifetime](../../user-guide/org-token-lifetime.md).

### Require single sign-on for verified domains

- `PUT /api/orgs/:slug/security` — `{ "requireSsoForVerifiedDomains": true }`
  (admins/owner). A boolean; anything else is `400`. Turning it on needs the
  org's OIDC connection to be enabled with verified domains, otherwise
  `409 SSO_CONNECTION_NOT_ACTIVE` with `connection` set to `none`,
  `unverified` or `disabled`; and it needs the org's **owner** (not the admin
  asking) to have a passkey, otherwise `409 SSO_OWNER_SECOND_FACTOR_REQUIRED`,
  because the owner's break-glass sign-in asks for it. Saving it on again is
  refused the same way while the owner has none, though a requirement already
  on is never turned off for it. A refusal saves nothing in the request.
  Stored in KV, bound to the connection as it is at that moment; a change
  writes one `org.sso_required_changed` audit entry with the old and new
  value. The setting is written before any other field in the same request,
  so a `409` or `500` from it means nothing else was saved either.
- `"revokeExistingCredentials": true`, sent with
  `"requireSsoForVerifiedDomains": true` (alone it is `400`), also revokes
  the credentials that members on the verified domains made before, once
  everything else is saved (see below). The answer then carries
  `ssoCredentialRevocation`. Without it nothing is revoked, and the answer
  carries `ssoCredentialImpact`: what is left.
- `POST /api/orgs/:slug/security/sso-credentials/revoke` (admins/owner, as
  people) — revoke them at any time, whether or not SSO is required yet.
  `409 SSO_CONNECTION_NOT_ACTIVE` without an active connection.

While the connection is active, `GET /api/orgs/:slug/security` gives an admin
`ssoCredentialImpact` and `ssoOwnerHasSecondFactor`:

```json
{
  "requireSsoForVerifiedDomains": false,
  "ssoCredentialImpact": { "apiTokens": 3, "agents": 1, "oauthGrants": 1, "legacyKeys": 3 },
  "ssoOwnerHasSecondFactor": true
}
```

The counts are the live API tokens, agents, OAuth grants and legacy keys
that reach the org (as `GET /api/orgs/:slug/credentials` lists them, so one
legacy key per member), belong to a member, the owner included, whose account
address is on one of the verified domains, and that the org does not refuse
yet. Counts by kind only, never a name or an owner. Revoking does to each
exactly what `DELETE /api/orgs/:slug/credentials/:kind/:id` does (an API
token bound to the org or one of its projects is revoked everywhere; an
account-wide token, an agent, an OAuth grant or a legacy key is refused on
the org's projects only), writes one `org.credential_revoked` audit entry
each with `reason: "sso_required"`, and sends each owner **one** security
email counting what was revoked. At most 100 per call:

```json
{
  "org": "acme",
  "revoked": { "apiTokens": 2, "agents": 1, "oauthGrants": 1, "legacyKeys": 2 },
  "remaining": { "apiTokens": 1, "agents": 0, "oauthGrants": 0, "legacyKeys": 1 },
  "ownerOnly": { "apiTokens": 1, "agents": 0, "oauthGrants": 0, "legacyKeys": 1 },
  "complete": false
}
```

Only the owner may revoke the owner's own credentials. Called by an admin who
is not the owner, the owner's covered credentials are skipped: counted in
`remaining`, and again in `ownerOnly` (absent when there are none), and never
touched. `complete` is false while some are left (call again, or, for
`ownerOnly`, ask the owner) or when a revocation failed part way (`error`
says why; those before it stand). An admin's own
covered credential is revoked too, so an admin calling with one of their own
account-wide tokens loses it on the org from the next request.

While it is on, browser sign-in other than the org's SSO is refused for
addresses on the connection's verified domains, and such accounts' other
browser sessions end on next use (`401 SSO_REQUIRED` for an API call riding
the cookie). API tokens, agent tokens and OAuth grants are not affected
unless revoked as above. The owner keeps a magic-link break-glass that also
asks for their passkey: an owner with none is refused, with no session,
audited as `org.sso_break_glass_refused` and emailed to the owner and every
other admin. A break-glass sign-in that passes is audited as
`org.sso_break_glass_sign_in`, emailed to the owner and every other admin,
and limited to a 12-hour session that can't be refreshed. Disabling or
deleting the connection, changing its domains, or any other change to it
after the setting was turned on, turns the requirement off and audits why
(rotating the SCIM token or saving the same domains keeps it). See
[Organization single sign-on](../authentication.md#organization-single-sign-on).

### Credentials that reach the org

- `GET /api/orgs/:slug/credentials` — the live API tokens, agents and OAuth
  grants (MCP connections, CLI sign-ins) of the org's members, its owner
  included, that can reach the org's projects: API tokens bound to the org or
  one of its projects, account-wide API tokens, agents with their own token,
  and OAuth grants; and every live member's legacy account key
  (`kind: "legacy_key"`, `name: "Legacy API key"`, `scope: "read_write"`,
  `reach: "wider"`, never expiring, `createdAt` the account's creation),
  listed for each member because Stratum can't tell whether one is in use.
  Each with its `kind` (`api_token`, `agent`, `oauth_grant` or `legacy_key`),
  `id`, `owner` (`id`, `username`), `name`, `scope`, `createdAt`,
  `lastUsedAt`, `expiresAt`, `reach`, `refusedForOrg` and `revocable` (false
  for the org owner's own credentials when the caller is not the owner).
  Never a token value, hash or prefix. A legacy key's `id` is derived from the
  key the account holds now, so it changes when the key is rotated or
  disabled. Each kind lists at most 5,000, newest first, counting only live
  credentials that reach the org: expired tokens and grants, and API tokens
  bound to other orgs or personal projects, never use up the cap. When a kind
  has more, or the listing stops reading before it has checked every row of
  a kind, the answer adds `truncated: true`, and the list may be incomplete.
- `DELETE /api/orgs/:slug/credentials/:kind/:id` — revoke one. `reach: org`
  (bound to the org or one of its projects): the token is revoked and stops
  working everywhere (`outcome: "revoked"`). `reach: wider` (an account-wide
  token, an agent, an OAuth grant, a legacy key): it is refused on the org's
  projects only and keeps working elsewhere (`outcome: "refused_for_org"`);
  refusing an agent also refuses the grants that act as it. Already refused:
  `outcome: "unchanged"`, nothing written. A credential that does not reach
  the org, or a legacy key id for a key since rotated, is `404`. The org
  owner's own credential, for anyone but the owner, is
  `403 OWNER_CREDENTIAL`, nothing written. A revocation can't be undone: the
  credential's owner makes a new one (for a legacy key, rotates it). Each
  revocation writes one `org.credential_revoked` audit entry and emails the
  credential's owner.

```json
{
  "outcome": "refused_for_org",
  "changed": true,
  "credential": {
    "kind": "api_token",
    "id": "tok_8f2c…",
    "owner": { "id": "usr_…", "username": "sam" },
    "name": "laptop",
    "scope": "read_write",
    "createdAt": "2026-11-02T09:14:00.000Z",
    "lastUsedAt": "2026-12-22T18:40:00.000Z",
    "expiresAt": null,
    "reach": "wider",
    "refusedForOrg": true,
    "revocable": true
  }
}
```

Both are for org admins and the owner, as people: a member who is not an admin
gets `403`, anyone else the missing-org `404`, and an agent credential `401`.
A refused credential gets `403 CREDENTIAL_REFUSED_BY_ORG` with `org` on the
org's projects (including git and MCP) and `/api/orgs/:slug/` endpoints, except
reading the security policy and leaving the org; `503` with the same code when
the refusals can't be read. The MCP tools are `stratum_list_org_credentials` and
`stratum_revoke_org_credential`. See
[Organization credentials](../../user-guide/org-credentials.md).

## Members and teams

Any member can leave with `DELETE /api/orgs/:slug/members/<own user id>`, even
when the org's second-factor policy or IP allowlist blocks them. The owner cannot leave
(`409 OWNER_CANNOT_LEAVE`). Removing anyone else requires an org admin, and the
owner can't be removed by anyone (`409 OWNER_CANNOT_BE_REMOVED`). The org's last
admin can't leave or be removed either (`409 LAST_ORG_ADMIN`). A removed member
also leaves every team of the org, so adding them back later gives them plain
member access until they are put on a team again. A refused removal changes
nothing.

A removal takes effect on the member's next request. Their API tokens bound to
the org are revoked with the removal (`401` from then on), and the removal's
`org.member.removed` audit entry lists them in `revokedTokenIds` (an empty list
when there were none); adding the person back doesn't bring a revoked token
back. Their other credentials are not revoked: unbound API tokens, tokens bound
to another org or to a project, agents and OAuth grants are refused by the
org's projects as anyone outside the org is (a private project reads as `404`),
and reach the org again only if an admin adds the person back. The invites they
sent for the org that are still open are withdrawn and can't be accepted. What they made in the org's
projects stays: their workspaces keep their work, and from then on only an org
admin can commit to or delete them; their open changes stay visible to the org,
and an admin can still merge or reject them; the webhooks they created keep
delivering, since a webhook belongs to its project (see [Project
webhooks](../../user-guide/getting-started.md#project-webhooks)). The org's
members page (`/orgs/{slug}/members`) lists those webhooks for its admins under
**Webhooks from former members**: each one's project, URL, who created it and
whether it is active. A member the org's identity provider deactivates over
SCIM keeps their place in the org, but every credential they hold is refused
with `401` (see [Authentication](../authentication.md)); nothing is revoked, so
reactivating the account restores them. Their workspaces, changes and webhooks
stay the same way (the members page lists their webhooks too, marked
deactivated), and the invites they sent can't be accepted while their account
is disabled.

Members and teams are managed under `/api/orgs/{slug}/members` and
`/api/orgs/{slug}/teams` by the org's admins: a member who isn't one gets
`403` from those changes, and anyone else the same `404` as a missing org.
Listing the org's teams (`GET /api/orgs/{slug}/teams`) is open to every member. Add and remove a member (by user id, or by username
with `{ "username": "sam" }` and `DELETE /api/orgs/{slug}/members/by-username/sam`;
an unknown username is `404 USER_NOT_FOUND`), change a member's role
(`PATCH /api/orgs/{slug}/members/{uid}` with `{ "role": "admin" }`), create,
list and delete a team, and add and remove a team's members. Only a member of
the org can be added to one of its teams: anyone else, including an id no
account has, is refused with `400 NOT_ORG_MEMBER`. An org always
keeps at least one admin: making the last admin a member is refused with
`409 LAST_ORG_ADMIN`, so make someone else an admin first. Only the owner can
make themselves a member; another admin trying it gets
`409 OWNER_CANNOT_BE_DEMOTED` (making the owner an admin again is open to any
admin). The owner keeps every admin power whatever role their membership
shows, or with no membership at all, here and on every other org admin route:
sending invites included, and the owner's invites stay valid. In the browser, org
admins add people by username and change roles on `/orgs/{slug}/members`, linked from **Settings** under
Organizations. See the
[OpenAPI specification](../openapi.yml) for the exact routes and schemas.

Every add, removal, and role change of a member, and every team created,
deleted, joined, or left, is recorded in the org's audit log below.

Who may call each write route of an org and its projects is listed in one
table, in
[`tests/role-matrix.test.ts`](https://github.com/stratum-eng/stratum/blob/main/tests/role-matrix.test.ts):
for every route, the lowest caller it lets in (org admin, a member with write
through a team, any member, an admin's agent) and the answer everyone else
gets. The test fails when an answer changes or a new write route has no row.
Creating a project (`POST /api/projects`), whose org comes from the request
body, is tested on its own.

## AI review usage (org admins)
`GET /api/orgs/:slug/usage`

This month's AI review count and cost (in UTC), for the org and each of its
projects, as the org's usage page shows them. A review that recorded no
dollars, on a project's own key or a model with no price, is counted in
`notPriced` rather than as free. Only the org's admins, its owner always
among them, can read it. Anyone else, a member included, gets the same `404`
as a missing org.

## Default policy (org admins/owner)

- `GET /api/orgs/:slug/default-policy` — the org's default policy (`content`,
  `setBy`, `setAt`), or `null` when none is set
- `PUT /api/orgs/:slug/default-policy` — `{ "content": "<yaml>" }` sets or changes it
- `DELETE /api/orgs/:slug/default-policy` — removes it

Every project of the org whose repository has no `.stratum/policy.yaml` (or
`stratum.config.json`) on its default branch is evaluated with the org's default
policy. A repository's own file always wins entirely; the two are never merged.
Projects in a personal namespace are not affected, and a default applies only
to its own org's projects. The YAML is checked with the same loader and limits
as a repository's policy file before it is stored (at most 64 KB): an invalid
one is refused with `400 POLICY_INVALID` and the loader's message, and so is one
that declares `deploys`, which belong to one repository. Nothing is stored then.

Org admins only, as people: a plain member gets `403 NOT_ORG_ADMIN`, a
non-member the same `404` as a missing org, and an agent token or an OAuth
connection bound to an agent `403 AGENT_CANNOT_SET_POLICY`. Reading is
admin-only too, because a policy can hold a webhook's literal signing key. In
the browser it is the org's **Settings** page (`/orgs/{slug}/settings`), and
agents connected as a person use the MCP tool `stratum_set_org_default_policy`.
Each set, change and removal is recorded in the audit log below as
`org.default_policy_changed`, with a hash, the size and the evaluator types but
never the policy text, and shows on the org's activity page.

## Audit log (org admins/owner)

- `GET /api/orgs/:slug/audit` — one page of the org's audit trail, newest first
- `GET /api/orgs/:slug/audit/export` — the same entries as an NDJSON download

Plain members get `403`; non-members get the same `404` as a missing org.
A token bound to a project or organization is refused with `403
TOKEN_BINDING_EXCLUDES_ROUTE`, even one bound to this org: reading the audit
log is org administration, so use a session or an unbound token.

**What lands in an org's trail.** Events about the org itself (creation,
member added/removed, role changed, teams and team membership, SSO connection
and SCIM token administration, SCIM provisioning), failed SSO sign-ins against
the org's connection, and events on projects the org owns (forced merges,
dismissed approvals, manual conflict resolutions, webhooks, branches, deploy
secrets, deployment approvals and retries, deletion requests). Account-level
events — a user's own tokens, sessions, agents — belong to no org and appear
only in the instance-wide `GET /api/admin/audit`. Entries recorded before org
scoping shipped carry no org and are likewise instance-only.

**Filters.** `action`, `actor` (actor id), `since` (inclusive) and `until`
(exclusive, both ISO-8601). Malformed values are a `400`, never silently
ignored.

**Pagination.** `limit` (1–500, default 100). The response is
`{ "entries": [...], "nextCursor": "..." }`; pass `nextCursor` back as
`cursor` for the next, older page. It is absent on the last page. Cursors are
keyset-based, so pages stay stable while new events are appended.

```bash
curl -H "Authorization: Bearer $STRATUM_TOKEN" \
  "https://your-instance.workers.dev/api/orgs/acme/audit?action=org.member.role_changed&limit=50"
```

**Export.** `GET /api/orgs/:slug/audit/export` (or `?format=ndjson` on the read
route) streams one JSON entry per line for the window `[since, until)`.
`until` defaults to now and `since` to 30 days earlier; a window longer than
90 days is refused with `400`, so export long periods in consecutive windows.
If storage fails partway through, the download is aborted rather than cut
short, so a file that completes is a complete window.

```bash
curl -H "Authorization: Bearer $STRATUM_TOKEN" -o acme-audit.ndjson \
  "https://your-instance.workers.dev/api/orgs/acme/audit/export?since=2026-10-01T00:00:00Z&until=2026-11-01T00:00:00Z"
```

**Failed sign-ins.** An `auth.failed` entry is written only when the attempt
identifies something real — for an org, an SSO callback that reached its
connection with a valid sign-in state (bad or expired ID token, nonce
mismatch, email outside the verified domains, a disabled account). Repeats
for the same account or connection are collapsed to at most one entry per
minute.

**Who an entry is about.** An entry's `subject` is the thing acted on, never a
person: member and role events carry the org id (team membership events the
team id), and SCIM provisioning events carry the SSO connection id. The member
or provisioned user is named in `detail.userId`. Entries written before this
change carried the user id in `subject`.

**Immutability.** The audit log is append-only: there is no API to edit or
delete an entry, and the database rejects updates and deletes. The single
exception is account erasure, which replaces the erased person's id and email
with `deleted-user` — in the actor, the subject, and any complete value in
`detail` — and changes nothing else. The database accepts every such rewrite
only to the `deleted-user` sentinel, and the subject and detail rewrites only for
an account that is being deleted.
