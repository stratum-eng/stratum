---
title: "Organization API token lifetime"
description: "Require every API token that can reach an organization's projects to expire within 30, 90 or 365 days, and see how many existing tokens break the limit."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/org-token-lifetime.md"
---

An organization can limit how long an API token that reaches its projects may
live. When the org sets a maximum token lifetime, every API token that can reach
the org must expire within that many days of being created.

## Setting the limit

Org admins and the owner choose one of: off (the default), 30, 90 or 365 days.
Set it on the org's **Settings** page (`/orgs/{slug}/settings`), under
**Maximum API token lifetime**, or through the API:

```bash
curl -X PUT https://app.usestratum.dev/api/orgs/acme/security \
  -H "Authorization: Bearer $STRATUM_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"maxTokenLifetimeDays": 90}'
```

- `null` (or `"off"`) turns the limit off. Any value other than `30`, `90`,
  `365`, `null` or `"off"` is refused with `400`.
- `GET /api/orgs/{slug}/security` returns the current limit as
  `maxTokenLifetimeDays` (`null` when off). Any member can read it.
- For an admin or the owner, the response also carries `tokenLifetimeImpact`
  while a limit is set: `{ apiTokens, members }`, the number of live API tokens
  held by the org's members that break the limit, and how many members hold
  them. It is a count only. It never names a member or a token. The Settings
  page shows the same count, so admins can ask members to replace their tokens.
  If more than 10,000 tokens reach the org, only the oldest 10,000 are checked
  and the count carries `truncated: true`: the real numbers are then at least
  the ones shown, even when they are `0`. The Settings page says so too.
- The limit is independent of `requireSecondFactor` and `ipAllowlist`. You can
  send any of them alone or together.

A lifetime is measured from the token's creation to its expiry. A 90-day limit
admits a token created with `expiresInDays` of 90 or less, and refuses one with
no expiry or a longer one.

## Creating tokens

A token limited to the org, or to one of its projects, can't be created without
an expiry within the limit. On the Settings page the expiry field shows the
error. Through the API, `POST /api/users/me/tokens` returns `400` with code
`TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT`, the `org` and its `maxTokenLifetimeDays`:

```json
{
  "error": "The organization 'acme' requires API tokens that reach it to expire within 90 days. Set an expiry of 90 days or less.",
  "code": "TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT",
  "org": "acme",
  "maxTokenLifetimeDays": 90
}
```

If Stratum cannot read the org's limit, no token is created: the request
returns `503` with the same code, the `org`, and `maxTokenLifetimeDays` of
`null`. Try again in a moment.

An account-wide token (one not limited to a project or an org) is not refused
when it is created. It also reaches your personal projects and other
organizations, which this org has no say over. If it breaks the limit, it is
refused on this org's projects when it is used (see below), and keeps working
everywhere else. A token limited to a personal project or to another org is
never affected.

## Using tokens

Tokens that already exist are not deleted when a limit is set or lowered. An API
token that breaks the limit, whenever it was created, gets none of the access
the org grants:

- the org's projects: code, changes, reviews, issues, deployments, workspaces,
  over the API, the MCP server and git clone and push
- the org's endpoints under `/api/orgs/{slug}/`, except reading the security
  policy (`GET /api/orgs/{slug}/security`) and leaving the org

Reading the org's public projects stays open, as it does for anyone without an
account. Those requests return `403` with code `TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT`, the
`org` and its `maxTokenLifetimeDays`. Over git the answer is a plain-text `403`
with an `X-Stratum-Error-Code: TOKEN_LIFETIME_EXCEEDS_ORG_LIMIT` header. Only a
member's token sees this; anyone else gets the route's usual `404`. The org's
projects are also left out of the token's project listings. The same token keeps
working on the member's personal projects and on other organizations. Create a
new token with an expiry within the limit at `/settings/tokens` and use that
instead.

If Stratum cannot read the org's limit, a token that could break it is refused
with `503` and the same code, and `maxTokenLifetimeDays` is `null`. Try again.

## What it does not cover

The limit applies to API tokens (`stratum_user_` tokens created at
`/settings/tokens` or `POST /api/users/me/tokens`). It does not apply to:

- browser sessions
- MCP connections and CLI sign-ins (OAuth grants), which already expire
- agent tokens and the legacy account key, which are separate credentials
- workspace remote credentials, which expire within the hour

## Audit log

Every change of the limit writes one `org.token_lifetime_changed` entry to the
org's audit log, with the new limit (`maxTokenLifetimeDays`, `null` for off),
the `previous` one, and whether it was set on the page or through the API.
Saving the value already in force writes nothing. The latest changes also
appear on the org's **Activity** page.

## Changes take effect quickly

The limit is stored in Cloudflare KV, which can take up to a minute to reach
every location. A change applies to every request after that, including
requests from tokens created before it.
