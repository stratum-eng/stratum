---
title: "Quick start for invited teams"
description: "For a team invited to the hosted instance: sign in, bring a public GitHub repository in, add a policy, and get a verdict on a real pull request in about 15 minutes."
editUrl: "https://github.com/stratum-eng/stratum/edit/main/docs/user-guide/quick-start.md"
---

This page takes a team that was invited to the hosted instance
(`https://app.usestratum.dev`) from nothing to an evaluation verdict on a real
GitHub pull request, in layer mode: your repository stays on GitHub, your team
keeps reviewing there, and your agents open their work through Stratum's gates.
It takes about 15 minutes. For the whole product, see
[Getting started](/guides/getting-started/).

What you need:

- The email address or GitHub account your invite names.
- A GitHub repository you administer. A public one imports directly. A private
  one needs the Stratum GitHub App installed on it, and the installation linked
  to your account at `/github/app/setup` (step 2 installs the App anyway). See
  [Private GitHub repositories](/guides/importing/#private-github-repositories).
- An MCP-capable agent, such as Claude Code. The CLI works too
  ([The CLI](/guides/cli/)).

## 1. Sign in

Sign-up on the hosted instance is invite-only for now. Open
`https://app.usestratum.dev/auth/signup` and sign up with what your invite names:

- **Invited by email:** use the email form, **Continue with GitHub** or
  **Continue with Google**. The address has to match: for Google, it is the
  verified email that account reports; for GitHub, it can be any of the first
  20 emails GitHub has verified on the account, and the new account gets the
  invited address.
- **Invited by GitHub account:** use **Continue with GitHub** with that account.

Pick a username when asked. It becomes your namespace (`@you/...`). Each invite
admits one account. If the page says you haven't been invited, check you used
the identity the invite names, or ask the person who invited you
([Troubleshooting](/guides/troubleshooting/#invite-only-for-now-neither-is-on-the-invite-list)).

## 2. Bring your repository in

Create your team's organization first, so the project goes into it and your
teammates can see it. Teammates who join the organization can't see a project
imported into your own namespace (`@you/...`) until you move it, from the
project's **Settings** page
([Moving a personal import](/guides/importing/#moving-a-personal-import-into-an-organization)).
Until you have a project, your dashboard lists these setup steps (create an
organization, install the Stratum GitHub App, import a repository) with a link
to each, and marks each one **Done** as you finish it.

In the browser, open **Settings** and, under **Organizations**, fill in
**Create an organization**: a slug (1 to 64 letters, numbers, hyphens or
underscores, used as the namespace `@slug/...`) and a display name. You become
its admin and land on its members page, ready to invite your team. A slug that
is taken, or is someone's username, is refused with the reason under the field.
The form works only from a signed-in browser; an agent or API token uses the
API or MCP instead.

Or ask your agent, connected as **Me** (see the [MCP guide](/guides/mcp/)):

```text
Create an organization called Acme with the slug acme.
```

That calls `stratum_create_org`. Over the API it is `POST /api/orgs` with
`{ "name": "Acme", "slug": "acme" }`. You become its admin.

1. On the dashboard, choose **New project**, then **Import from GitHub**. Under
   **Owner**, pick your organization. Paste the repository URL and choose
   **Import project**. The import runs in the background and the project page
   shows its progress, with **Organization** beside its name. Once it's in, the
   project page shows you a **Set up this project** card with what the project
   still needs: the steps below, a first verdict and a teammate. A private
   repository can't be imported until the App is installed and linked, so for
   one, do steps 2 and 3 first
   ([Troubleshooting](/guides/troubleshooting/#invited-teams)).
2. Open `https://app.usestratum.dev/github/app/setup` and choose **Install on
   GitHub**. Install the App on the account or organization that owns the
   repository, and pick the repository. The App reads and writes contents, pull
   requests and commit statuses, so Stratum can open pull requests and post its
   verdict.
3. Back on the same page, work through the remaining steps: **Sign in with
   GitHub**, **Find installations I can link**, then link the installation to
   the organization the project is in. Until you do, the project
   page says **Connect GitHub so Stratum can open pull requests**.

From then on, a push to the repository's default branch on GitHub brings it into
Stratum. Pushes to other branches don't.

## 3. Add a policy

With the organization from step 2 in place, set one **default policy** for it,
and every project you import into it uses that policy until a repository
commits its own. Open the org's **Settings** page (`/orgs/{slug}/settings`,
linked from its members page), paste the policy below under **Default policy**
and choose **Save default policy**. Or ask your agent, connected as **Me**:

```text
Set the acme organization's default policy to the starter policy from the quick start.
```

That calls `stratum_set_org_default_policy`. Over the API it is
`PUT /api/orgs/{slug}/default-policy` with `{ "content": "<the YAML>" }`. Only
org admins can set it, the policy is checked before it is saved, and every
change is in the org's audit log and on its activity page. See
[An organization's default policy](/guides/getting-started/#an-organizations-default-policy).

A repository that needs its own gates commits `.stratum/policy.yaml` on its
default branch instead, and that file then replaces the default entirely for
that repository; the two are never merged. For one repository on its own, or a
project in your personal namespace, commit this on GitHub's default branch:

```yaml
# .stratum/policy.yaml
evaluators:
  - type: diff        # size limits: 20 files and 500 lines by default
  - type: llm         # AI review of the diff
    advisory: true    # it posts findings but never blocks the change
```

The secret scan always runs, with or without a policy. Without a policy file
or an organization default, the default size limits are the only other
evaluator (checks from `.stratum/ci.yaml` still run): the project page says
**No policy file** and
offers this starter to copy, and every verdict says which evaluators ran. For a
project imported from GitHub, the notice adds that in layer mode the file goes
on the GitHub repository's default branch and syncs into Stratum.

To see which gates a change will meet before you open one, open the project's
**Settings**: the **Gates on this project** card lists them in order, from the
same policy the evaluator loads, and its **Policy** line says where that
policy comes from: **This repository's policy file**, **Your organization's
default policy** or **No policy**. Each change's verdict says the same. It
starts with the secret scan, then each
evaluator in the policy, each marked **Blocking** or **Advisory**, with the AI
review's model (or the default model, by name) and its named review checks. A
secret the policy uses is shown by its name, never its value. With no policy
file the card lists the defaults that run and offers the starter policy; with a
file that doesn't parse it shows the error the evaluator reports, word for word.
The card is read-only, and like the rest of project settings it is shown only
to people who can write to the project. A file
that doesn't parse blocks every merge until it is fixed, so check it before you
commit it: `stratum policy check <namespace>/<project>` reads
`.stratum/policy.yaml` and prints each problem with its line, and the MCP tool
`stratum_check_policy` does the same for an agent
([Troubleshooting](/guides/troubleshooting/#invited-teams) covers both messages). The full list of
evaluators is in [Getting started](/guides/getting-started/#3-write-your-evaluation-policy).

## 4. Get a verdict on a pull request

Connect your agent to Stratum. For Claude Code:

```bash
claude mcp add --transport http stratum https://app.usestratum.dev/mcp
```

Settings shows your instance's address and this command under **Connected
applications**; click either to select all of it.

The first tool call opens your browser to sign in and approve access. The page
asks who the agent connects as. Choose **Me** to let it do everything you can,
including merging. Choose **A new agent** to give it an identity of its own,
so its work is marked as the agent's: it can fork, commit, open and promote
changes and file issues, but it can't merge, reject, review or triage issues.
[Connecting as an agent](/guides/mcp/#connecting-as-an-agent) has the details. Then ask
the agent for a small, real change, and to open it through Stratum. The server's
`first-change` prompt gives the agent the whole walk-through; in Claude Code,
run it with your project:

```text
/mcp__stratum__first-change @acme/api
```

It will:

1. Fork a workspace from your project and commit the change to it.
2. Open a change. Your policy's gates run, and the verdict comes back with
   each gate's evidence. You can also read it on the change's page. On
   `app.usestratum.dev` the AI review reports that it did not run for now
   (step 5).
3. Promote the accepted change to GitHub, which opens a pull request. You can do
   this step yourself with **Promote to GitHub** on the change's page.

On the pull request you'll see:

- A comment with the evaluation verdict, edited in place each time the change
  is evaluated again.
- A `stratum/evaluation` commit status. You can make it a required check in
  GitHub's branch protection.
- When the AI review runs (see step 5), its findings as inline review
  comments. They never request changes.

Review and merge on GitHub as usual. To answer review comments, push the fix to
the change's workspace, evaluate the change again, and promote it again. The new
revision goes to the same pull request. Re-running evaluation needs a
connection made as **Me**: one made as an agent gets `AGENT_CANNOT_EVALUATE`,
and then you run it again with **Run evaluations again** on the change's page. Your agent doesn't need a GitHub
credential to see the review: `stratum_get_pr_feedback` reads the pull
request's reviews and comments through Stratum, and marks the ones that came
after the last promotion. More in
[Code review](/guides/code-review/#reviewing-in-github-instead).

A pull request someone opens directly on GitHub is not evaluated. The verdict
comes with changes opened through Stratum.

## 5. AI review and its cost

The AI review runs either on a model the instance pays for, or on your own
provider key:

- **Paid by the instance.** Each instance sets a budget for the review it pays
  for. When a project's budget is used up, the review is not run and says so.
- **Your own key.** When the instance lists a provider (Anthropic or an
  OpenAI-compatible API), a project admin stores the key under **Deploy
  secrets** in the project's settings, named `<PROVIDER>_API_KEY`. The policy's
  `llm` entry then names `provider:` and `model:`. Review on your own key is
  billed by your provider, never counted against the instance's budget. See
  [Bringing your own model key](/guides/getting-started/#bringing-your-own-model-key).

On `app.usestratum.dev` today, neither is open to invited projects yet, so the
AI review reports that it did not run. Because it is advisory in the policy
above, your change still gets its verdict from the other gates.

## 6. Bring your team in

Teammates don't need their own invite from us. Invite each teammate by email to
the organization you created in [step 2](#2-bring-your-repository-in). Inviting
acts as you, so
connect your agent as **Me** on the consent screen (see the
[MCP guide](/guides/mcp/)); a connection that acts as a new agent is refused. Then:

```text
Invite ada@example.com to the acme organization as a member.
```

That calls `stratum_invite_org_member`. Over the API it is
`POST /api/orgs/{slug}/invites` with `{ "email": "...", "role": "member" }`,
or `{ "github": "octocat" }` to invite by GitHub username.
In the browser, open **Settings**, then **Invites** next to your organization
(`/orgs/{slug}/invites`) to invite, see where each invite stands and withdraw
one.

A teammate who joins as a member can read every project but not change one.
To let them, and their agents, open workspaces, commit and open changes,
create a team with write permission and add your teammates: on the members
page (`/orgs/{slug}/members`, **Teams**), or with `POST /api/orgs/{slug}/teams`
and `POST /api/orgs/{slug}/teams/{id}/members`. Until then their agent's
first workspace, commit or change is refused with `PROJECT_READ_ONLY`, which
says so.

To see what everyone did, people and agents alike, open the org's activity
page (`/orgs/{slug}/activity`, linked from the members page and from each
project's **Activity** tab). It lists every change opened, gate result,
review, merge, issue and sync across the org's projects, newest first, with
the project on each line. Filter it by project or by kind of event, and use
**Older** to page back. Any member can open it, and it shows only the projects
they can read, each as that project's own Activity page would: push-mirror
events and failure details stay with the people who can change the project.

- Stratum tries to email every address you invite, after it answers you. The
  answer says only that the email was attempted (`emailed: "queued"`), or that
  this instance has no email set up (`"not_configured"`), not that it arrived,
  so let your teammate know to look for it.
- Someone with no account gets an invite that lets that address sign up, and
  the new account joins the organization with the role you chose.
- You can invite by GitHub username instead of email, for someone who signs in
  with **Continue with GitHub**. Stratum looks the username up on GitHub when
  you send the invite and keeps the account's GitHub id, so the invite still
  works if they rename the account, and not for anyone who takes the old name
  later. Only a GitHub sign-in by that account is admitted, never an email
  sign-up. No email goes out for a GitHub invite, so send them the sign-up
  link yourself. Someone who already has an account linked to that GitHub
  account sees the invite on their dashboard.
- Someone who already has an account joins when they accept: **Join** on
  their dashboard, or by asking their agent to accept the invite
  (`stratum_accept_org_invite`). **Decline** turns it down.
  The answer you get is the same either way, so inviting never shows whether
  an address has an account.
- An invite works for 14 days and only for the address or GitHub account it
  names. An org admin
  lists them with `GET /api/orgs/{slug}/invites` and withdraws one with
  `DELETE /api/orgs/{slug}/invites/{id}`. On the invites page, **Resend** sends
  an open email invite's email again (once a day), and **Renew** reopens an
  expired one for another 14 days.
- An expired invite can't be accepted. For 30 days after it expires, the
  invited person's dashboard shows it as expired, with who to ask for a new
  one, and no **Join** button.
- When someone leaves the organization or is removed from it, the invites they
  sent for it that haven't been used are withdrawn at the same time, and each
  withdrawal is in the audit log. Deleting an account withdraws the invites it
  sent. Invites already accepted stay as they are. An invite stops working the
  moment its sender is no longer in the organization, even one being accepted
  at that moment, and nobody can send an invite for an organization they've left.
  While the sender's account is deactivated (by the organization's identity
  provider, over SCIM), the invites they sent can't be accepted either; they
  work again if the account is reactivated.
- Each organization holds up to `ORG_INVITE_LIMIT` open invites (10 by
  default; 0 turns org invites off), email and GitHub invites together. A withdrawn or declined invite still
  counts for a day; an expired one doesn't.
- While sign-up is invite-only, only an organization whose owner signed up from
  an invite can send them. The exceptions are an organization the instance
  administrator owns, and the instance administrator inviting as an admin of
  any organization.

## 7. Getting help

- [Troubleshooting](/guides/troubleshooting/): symptoms and fixes, by error message.
- [FAQ](/guides/faq/), including the current limitations.
- Open an issue at https://github.com/stratum-eng/stratum/issues with the error
  code, the project path and the change number.
- Report a security problem privately, as described in
  [SECURITY.md](https://github.com/stratum-eng/stratum/blob/main/SECURITY.md).
