---
title: "Organization credentials"
description: "See the API tokens, agents and connected apps that can reach an organization's projects, and revoke one: deleted when it is limited to the org, refused on the org only when it reaches more."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/org-credentials.md"
---

An organization's admins can see which credentials can reach the org's
projects right now, and stop any one of them without removing its owner from
the org. Use it when a laptop is lost, a token leaked, or someone stops working
on the org's projects but stays in the org.

## What is listed

The org's **Settings** page (`/orgs/{slug}/settings`), under **Credentials that
reach {org}**, lists the live credentials of the org's members, its owner
included, that can reach the org's projects:

- API tokens limited to the org or to one of its projects
- account-wide API tokens (they reach every org their owner belongs to)
- agents with their own agent token
- connected apps: MCP connections and CLI sign-ins (OAuth grants). An agent
  created for one MCP connection is listed as that connection, "acts as" the
  agent.
- each member's **legacy API key**, the unnamed account key from before API
  tokens existed. It never expires and has full read and write access wherever
  its owner does. Stratum keeps no record of whether a legacy key is in use, so
  every member's is listed, with the account's creation time as its creation
  time.

For each: the owner's username, the kind, the name (for a connected app, the
name the app registered itself with), its access (read only, or read and
write), when it was created, when it was last used and when it expires. A
credential's value, or any part of it, is never shown.

Not listed: a member's tokens limited to one of their personal projects or to
another org, which can't reach this org; revoked and expired credentials; and
browser sessions. To take away everything a person can do in the org, remove
them from the org.

Through the API the same list is `GET /api/orgs/{slug}/credentials`, and over
MCP the tool `stratum_list_org_credentials`:

```bash
curl https://app.usestratum.dev/api/orgs/acme/credentials \
  -H "Authorization: Bearer $STRATUM_TOKEN"
```

Each credential carries `kind` (`api_token`, `agent`, `oauth_grant` or
`legacy_key`), `id`, `owner`, `name`, `scope`, `createdAt`, `lastUsedAt`
(`null` when not recorded; agents and legacy keys record none), `expiresAt`
(`null` for never), `reach`, `refusedForOrg` and `revocable` (whether you may
revoke it: `false` for the owner's own credentials unless you are the owner).

## Revoking one

Press **Revoke** (or **Refuse on {org}**) next to the credential, or call
`DELETE /api/orgs/{slug}/credentials/{kind}/{id}`, or the MCP tool
`stratum_revoke_org_credential`. What happens depends on how far the credential
reaches, which the list shows as `reach`:

- **Limited to the org** (`reach: "org"`): an API token bound to the org or one
  of its projects is revoked, exactly as if its owner had revoked it. It stops
  working everywhere, which for this token is only the org, and so does any
  workspace remote credential it created. The answer's `outcome` is
  `"revoked"`.
- **Wider than the org** (`reach: "wider"`): an account-wide API token, an
  agent, a connected app or a legacy API key also reaches its owner's personal
  projects and other orgs, which this org has no say over. It is not deleted. It is refused on
  this org's projects only and keeps working everywhere else. The page then
  shows **Refused on {org}** in its row. The answer's `outcome` is
  `"refused_for_org"`. Refusing an agent also refuses the connected apps that
  act as it.

Revoking a credential the org already refuses changes nothing: `outcome` is
`"unchanged"` and nothing is written. A credential that does not reach the org
(another org's, a member's personal one, one already revoked) answers `404`.

A revocation or refusal can't be undone: to get access back, the credential's
owner makes a new credential. For a legacy API key, rotating it in their
account settings makes a new key, which the org doesn't refuse.

Only the org's admins and its owner can list and revoke credentials, as
people: a member who is not an admin gets `403`, anyone else the same `404` as
for an org that does not exist, and an agent token or a connection acting as an
agent gets `401`.

The owner's own credentials are the owner's alone to revoke or refuse. An
admin who is not the owner sees them listed with `revocable: false` and no
button on the page, and revoking one through the API answers `403` with code
`OWNER_CREDENTIAL`. The owner can revoke anyone's credentials, their own
included.

## What a refused credential sees

On the org's projects (the API, the MCP server, git clone and push, workspace
remotes it created) and the org's `/api/orgs/{slug}/` endpoints, a refused
credential gets `403` with code `CREDENTIAL_REFUSED_BY_ORG` and the `org`:

```json
{
  "error": "An admin of the organization 'acme' has stopped this credential from reaching its projects. It still works outside 'acme'. Ask an admin of 'acme' if you need access, and use another credential.",
  "code": "CREDENTIAL_REFUSED_BY_ORG",
  "org": "acme"
}
```

Over git the answer is a plain-text `403` with an
`X-Stratum-Error-Code: CREDENTIAL_REFUSED_BY_ORG` header. Reading the org's
security policy and leaving the org stay open. The org's projects are left out
of the credential's project listings. Only a member's credential sees this;
anyone else gets the route's usual `404`.

The refusals are stored in Cloudflare KV. If Stratum cannot read them, a
credential that could be refused gets `503` with the same code: it is refused
rather than let through. Try again in a moment. Browser sessions are never
refused this way.

## Revoking everything made before single sign-on

When an organization requires single sign-on for its verified domains, the
credentials that people on those domains made before were made outside the
identity provider. The **Require single sign-on** section of the Settings page
counts them (API tokens, agents, connected apps and legacy API keys that reach
the org and that the org doesn't refuse yet, per kind, never by name) and
offers **Revoke them**: as a checkbox, unchecked, when turning the requirement on, and as a
button once it is on. Each is revoked exactly as revoking it from the list
would, recorded with `reason: "sso_required"`, and each owner gets one email
for the batch rather than one per credential. Credentials of members on other
domains are left alone. When an admin who is not the owner revokes them, the
owner's own are left for the owner: they stay counted, and the answer counts
them again as `ownerOnly`. Through the API:
`PUT /api/orgs/{slug}/security` with `"revokeExistingCredentials": true`
beside `"requireSsoForVerifiedDomains": true`, or
`POST /api/orgs/{slug}/security/sso-credentials/revoke` at any time. See
[Organization single sign-on](/reference/authentication/#organization-single-sign-on).

## Audit log and email

Each revocation writes one `org.credential_revoked` entry to the org's audit
log, with the credential's id as its subject, its kind and name, its owner
(`userId`), the `outcome`, and whether it was done on the page or through the
API. The latest revocations also appear on the org's **Activity** page, for
admins.

The credential's owner gets a security email for each revocation, naming the
org and the credential, and saying whether it was revoked or refused on the
org only. It cannot be turned off.

## Changes take effect quickly

A revoked token stops at once. A refusal is stored in Cloudflare KV, which can
take up to a minute to reach every location.
