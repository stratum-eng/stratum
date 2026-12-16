/**
 * Posts what a dispatched Claude Code review found (SI-235): the
 * `post_dispatched_review` job of `.github/workflows/claude-review.yml` runs it
 * with a write token, from main, on a machine the model never touched.
 *
 * The workshop (its own repository since SI-235) starts that review from its
 * merge pass and finds the run by the name `reviewRunName` gives, so the
 * workflow's `run-name` and this function must agree. The credential helpers
 * here are the same as the workshop's, kept as a copy so this repository needs
 * nothing from the workshop's.
 */

/**
 * Credential shapes an agent's words must never carry out of its machine: Claude
 * (the subscription's OAuth token included), Stratum, GitHub and bearer tokens (the
 * scheme name in any case, as HTTP allows).
 * An agent reads text anyone can write, so a prompt injection could have it put
 * a secret from its environment into a review or a report; GitHub masks secrets
 * in logs, not in what the API posts.
 */
export const CREDENTIAL_PATTERN =
  /(sk-ant-[A-Za-z0-9_-]{8,}|stratum_(?:user|agent|scim)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|[Bb][Ee][Aa][Rr][Ee][Rr]\s+[A-Za-z0-9._~+/=-]{20,})/g;

// Characters that hide inside a token without showing: soft hyphens, zero-width
// and direction marks, as code points (single ones and inclusive ranges).
const HIDDEN_CODE_POINTS = [
  [0x00ad],
  [0x180e],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0xfeff],
];
const HIDDEN_CHARACTERS = new RegExp(
  `[${HIDDEN_CODE_POINTS.map((range) => range.map((point) => String.fromCodePoint(point)).join("-")).join("")}]+`,
  "g",
);
// A token spelled out one character at a time: "s k - a n t ...".
const SPACED_OUT = /(?:[A-Za-z0-9_-][ \t\r\n]+){7,}[A-Za-z0-9_-](?![A-Za-z0-9_-])/g;
const BASE64_RUN = /[A-Za-z0-9+/_-]{16,}={0,2}/g;
const HEX_RUN = /(?:[0-9A-Fa-f]{2}){12,}/g;
const PERCENT_RUN = /(?:%[0-9A-Fa-f]{2})+/g;
const MAX_VIEWS = 400;
const MAX_VIEW_LENGTH = 1_000_000;

/**
 * The text as written, plus what it reads as with hidden characters taken out,
 * with a run spelled out one character at a time joined up, and with its
 * percent-encoded, hex and base64 runs decoded, two rounds deep (an
 * encoding of an encoding). A credential check looks at every view, so a token
 * that was split by spaces or encoded is still seen.
 */
export function decodedViews(value) {
  if (typeof value !== "string" || value === "") return [];
  const views = [value];
  const seen = new Set(views);
  const add = (view) => {
    if (!view || view.length > MAX_VIEW_LENGTH || seen.has(view) || views.length >= MAX_VIEWS)
      return;
    seen.add(view);
    views.push(view);
  };
  for (let round = 0; round < 2; round++) {
    for (const view of views.slice()) {
      add(view.replace(HIDDEN_CHARACTERS, ""));
      add(view.replace(SPACED_OUT, (run) => run.replace(/[ \t\r\n]+/g, "")));
      // Each run of valid %XX escapes on its own, so a stray malformed escape
      // elsewhere in the text can't stop the rest from being decoded.
      add(
        view.replace(PERCENT_RUN, (run) =>
          Buffer.from(run.replace(/%/g, ""), "hex").toString("latin1"),
        ),
      );
      for (const run of view.match(HEX_RUN) ?? []) add(Buffer.from(run, "hex").toString("latin1"));
      for (const run of view.match(BASE64_RUN) ?? []) {
        add(Buffer.from(run, "base64").toString("latin1"));
        add(Buffer.from(run, "base64url").toString("latin1"));
      }
    }
  }
  return views;
}

/** Does this text carry something shaped like a credential, as written or decoded? */
export function looksLikeCredential(value) {
  const pattern = new RegExp(CREDENTIAL_PATTERN.source);
  return decodedViews(value).some((view) => pattern.test(view));
}

/** The text with every credential-shaped run replaced by `[redacted]`. */
export function redactCredentials(value) {
  return typeof value === "string" ? value.replace(CREDENTIAL_PATTERN, "[redacted]") : value;
}

/**
 * Agent text about to be posted: credential-shaped runs redacted, and the whole
 * text withheld if one is still there once decoded (split by spaces, or encoded),
 * since that can't be cut out cleanly.
 */
export function redactForPosting(value) {
  if (typeof value !== "string") return value;
  const redacted = redactCredentials(value);
  return looksLikeCredential(redacted)
    ? "[withheld: it held something shaped like a credential once decoded]"
    : redacted;
}

/** The dispatched Claude Code review's run name, so a later pass can find it. */
export function reviewRunName(prNumber, headSha) {
  return `Claude Code review PR #${prNumber} @ ${headSha}`;
}

export const REVIEW_HEADER = "Claude Code review";

/**
 * The GitHub review for a dispatched Claude Code review's findings: one inline
 * comment each, as the pull_request review would have posted them. Findings
 * without a usable path or line are dropped from the inline set and listed in
 * the body instead.
 */
export function reviewPayload(findings, headSha) {
  const inline = [];
  const loose = [];
  for (const finding of Array.isArray(findings) ? findings : []) {
    const body = String(finding?.body ?? "").trim();
    if (!body) continue;
    const path = typeof finding.path === "string" ? finding.path.trim() : "";
    const line = Number(finding.line);
    if (!path || !Number.isInteger(line) || line <= 0) {
      loose.push(body);
      continue;
    }
    const comment = { path, line, side: "RIGHT", body };
    const start = Number(finding.start_line);
    if (Number.isInteger(start) && start > 0 && start < line) {
      comment.start_line = start;
      comment.start_side = "RIGHT";
    }
    inline.push(comment);
  }
  const count = inline.length + loose.length;
  const lines = [
    `### ${REVIEW_HEADER}`,
    "",
    count === 0
      ? "No issues found. Checked for bugs and AGENTS.md compliance."
      : `Found ${count} issue(s) on ${headSha.slice(0, 7)}.`,
    ...(loose.length > 0 ? ["", ...loose.map((body) => `- ${body}`)] : []),
    "",
    "Dispatched by the workshop after it marked this pull request ready; posted by the workflow, not the Claude app.",
  ];
  return { count, loose: loose.length, comments: inline, body: lines.join("\n") };
}

/**
 * @param {{ github: any, context: any, core: any }} args The github-script globals.
 */
export async function postDispatchedReview({ github, context, core }) {
  const { owner, repo } = context.repo;
  const pull_number = Number(process.env.PR_NUMBER);
  const sha = process.env.HEAD_SHA ?? "";
  // No readable findings is a failed review, never an empty one: the run fails,
  // and the merge pass starts the review again or leaves the PR for a person.
  let findings;
  let reviewed = false;
  try {
    const parsed = JSON.parse(process.env.REVIEW ?? "");
    findings = parsed.findings;
    reviewed = parsed.reviewed === true;
  } catch {
    findings = undefined;
  }
  if (!Array.isArray(findings)) {
    throw new Error("The review returned no readable findings; failing the run.");
  }
  // A review that decided not to review returns no findings too: that must not
  // read as "no issues found", or the pull request merges unreviewed.
  if (!reviewed) {
    throw new Error("The review says it didn't review the pull request; failing the run.");
  }
  // A finding with no text can't be posted, and dropping it would read as a
  // cleaner review than the one returned, so the run fails instead.
  if (findings.some((finding) => typeof finding?.body !== "string" || finding.body.trim() === "")) {
    throw new Error("The review returned a finding with no text; failing the run.");
  }
  // A finding is model output over code anyone could have written: post nothing
  // shaped like a credential, in its text or in its path (a path GitHub can't
  // place is printed in a comment).
  const payload = reviewPayload(
    findings.map((finding) =>
      finding && typeof finding === "object"
        ? {
            ...finding,
            body: redactForPosting(String(finding.body ?? "")),
            path: typeof finding.path === "string" ? redactForPosting(finding.path) : finding.path,
          }
        : finding,
    ),
    sha,
  );
  if (payload.count === 0) {
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: pull_number,
      body: payload.body,
    });
    return;
  }
  try {
    await github.rest.pulls.createReview({
      owner,
      repo,
      pull_number,
      commit_id: sha,
      event: "COMMENT",
      body: payload.body,
      comments: payload.comments,
    });
  } catch (error) {
    // A line outside the diff makes GitHub refuse the whole review. Post each
    // finding as its own review instead, so every one GitHub can place is still
    // an inline thread (which holds the merge until it is resolved), and list the
    // rest in one comment so none is lost.
    core.warning(`Inline review refused (${error.message}); posting the findings one by one.`);
    const unplaced = [];
    for (const comment of payload.comments) {
      try {
        await github.rest.pulls.createReview({
          owner,
          repo,
          pull_number,
          commit_id: sha,
          event: "COMMENT",
          comments: [comment],
        });
      } catch {
        unplaced.push(`- \`${comment.path}:${comment.line}\` ${comment.body}`);
      }
    }
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: pull_number,
      body: unplaced.length
        ? `${payload.body}\n\nGitHub couldn't place these on a line of the diff:\n${unplaced.join("\n")}`
        : payload.body,
    });
    if (unplaced.length > 0) failUnplaced(unplaced.length);
  }
  if (payload.loose > 0) failUnplaced(payload.loose);
}

/**
 * A finding that isn't an inline thread can't hold the merge, so the run fails:
 * the merge pass then retries the review once and leaves the PR for a person.
 */
function failUnplaced(count) {
  throw new Error(
    `${count} finding(s) couldn't be placed on a line of the diff, so they can't hold the merge; failing the run.`,
  );
}
