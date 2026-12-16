import { type Context, Hono } from "hono";
import type { Env } from "../types";
import { Layout } from "../ui/layout";
import { type LegalPageKey, legalDocument, legalPagesEnabled } from "../ui/legal";
import { renderMarkdown } from "../ui/markdown";

/**
 * `GET /terms` and `GET /privacy` (SI-261): the Terms of Service and Privacy
 * Policy, rendered from `docs/legal/*.md` with the app's Markdown renderer and
 * sanitizer. Both answer 404 until `LEGAL_PAGES_ENABLED` is `"true"`.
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

export { app as legalRouter };
