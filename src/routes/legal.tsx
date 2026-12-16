import { type Context, Hono } from "hono";
import { recordAudit } from "../storage/audit";
import { setUserTermsAcceptance } from "../storage/users";
import type { Env } from "../types";
import { Layout } from "../ui/layout";
import {
  type LegalPageKey,
  TERMS_ACCEPT_PATH,
  currentTermsVersion,
  legalDocument,
  legalPagesEnabled,
  safeReturnPath,
  termsAcceptanceDue,
} from "../ui/legal";
import { renderMarkdown } from "../ui/markdown";
import { createLogger } from "../utils/logger";
import { readFormWithLimit } from "../utils/request-body";

/** The accept form carries one short `return_to` path; 8 KiB is ample. */
const MAX_TERMS_ACCEPT_BODY_BYTES = 8 * 1024;

/**
 * `GET /terms` and `GET /privacy` (SI-261): the Terms of Service and Privacy
 * Policy, rendered from `docs/legal/*.md` with the app's Markdown renderer and
 * sanitizer. Both answer 404 until `LEGAL_PAGES_ENABLED` is `"true"`.
 *
 * `POST /settings/terms/accept` (SI-262): the notice's OK button.
 */
const app = new Hono<{ Bindings: Env }>();

function legalPage(key: LegalPageKey) {
  return (c: Context<{ Bindings: Env }>) => {
    if (!legalPagesEnabled(c.env)) return c.notFound();
    const doc = legalDocument(key);
    const html = renderMarkdown(doc.body, { anchors: true, externalImages: "link" });
    return c.html(
      <Layout title={doc.title}>
        <article class="legal-page">
          <h1>{doc.title}</h1>
          {doc.lastUpdated !== null && (
            <p class="text-muted">
              Last updated <time datetime={doc.lastUpdated}>{doc.lastUpdated}</time>
            </p>
          )}
          {/* renderMarkdown sanitizes its output, as for every README and comment. */}
          <div class="markdown-body" dangerouslySetInnerHTML={{ __html: html }} />
        </article>
      </Layout>,
    );
  };
}

app.get("/terms", legalPage("terms"));
app.get("/privacy", legalPage("privacy"));

/**
 * `POST /settings/terms/accept` — record that the signed-in person accepted
 * the current Terms (SI-262), then send them back to the page they were on.
 *
 * Only a browser session may accept: accepting terms is a person's act, so an
 * API token, agent token or OAuth grant is refused, as is a request with no
 * session at all. The row written is the session's own user, and the version
 * is the bundled terms file's date; nothing in the request names either. The
 * form post is covered by the global `csrfMiddleware`, which checks Origin on
 * every session-authenticated POST. The only field read is `return_to`, and
 * only a same-site path is followed.
 */
app.post(TERMS_ACCEPT_PATH, async (c) => {
  if (!legalPagesEnabled(c.env)) return c.notFound();
  const userId = c.get("userId");
  const logger = createLogger({ path: c.req.path, method: c.req.method, userId });
  if (!userId) return c.redirect("/auth/login", 302);
  if (c.get("authVia") !== "session") {
    logger.warn("Terms acceptance rejected - not a session caller", {});
    return c.json({ error: "Accepting the terms requires a signed-in browser session." }, 403);
  }

  const form = await readFormWithLimit(c, MAX_TERMS_ACCEPT_BODY_BYTES, logger);
  if (form instanceof Response) return form;
  const back = safeReturnPath(form.get("return_to"));

  const version = currentTermsVersion();
  // Nothing to record when the terms carry no date, or this account already
  // accepted this version (a second tab, a double press).
  if (version === null || !termsAcceptanceDue(c.env, c.get("termsVersion"))) {
    return c.redirect(back, 303);
  }

  const saved = await setUserTermsAcceptance(c.env.DB, userId, version, logger);
  if (!saved.success) {
    logger.error("Failed to record terms acceptance", saved.error);
    return c.json({ error: "Could not record that you accepted the terms. Try again." }, 500);
  }
  await recordAudit(c.env.DB, logger, {
    action: "user.terms_accepted",
    actorType: "user",
    actorId: userId,
    detail: { termsVersion: version },
  });
  return c.redirect(back, 303);
});

export { app as legalRouter };
