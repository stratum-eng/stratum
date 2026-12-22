import { type Context, Hono } from "hono";
import { enforceSameOrigin } from "../middleware/csrf";
import { turnOffChangeNotification } from "../services/change-notifications";
import {
  type ChangeNotificationKind,
  UNSUBSCRIBE_PATH,
  verifyUnsubscribe,
} from "../services/unsubscribe-links";
import { recordAudit } from "../storage/audit";
import { getUser } from "../storage/users";
import type { Env } from "../types";
import { Layout } from "../ui/layout";
import { createLogger, type Logger } from "../utils/logger";
import { readFormWithLimit } from "../utils/request-body";

/**
 * `GET` and `POST /notifications/unsubscribe` (SI-344): the link at the foot of
 * an opt-in change email. No sign-in: the link's signature is the authority,
 * and it can do exactly one thing, turn one kind of email off for one person.
 *
 * The GET only shows what the link would do and a button. Mail scanners and
 * link previewers follow links in mail, and a GET that changed a setting would
 * turn the email off before its reader saw it. The POST checks the link again
 * and turns the kind off; repeating it changes nothing.
 *
 * A link that is malformed, tampered with or expired gets the same plain page,
 * which says only that the link doesn't work and where the setting lives.
 */
const app = new Hono<{ Bindings: Env }>();

/** The form carries four short fields. */
const MAX_UNSUBSCRIBE_BODY_BYTES = 2 * 1024;

const KIND_TEXT: Record<ChangeNotificationKind, string> = {
  review_blocking: "when the AI review on one of your changes finds a blocking problem",
  merged: "when one of your changes' pull requests merges on GitHub",
};

function NotWorkingPage() {
  return (
    <Layout title="Link not working">
      <div class="page-header">
        <h1>This link doesn&rsquo;t work</h1>
      </div>
      <div class="card">
        <p class="settings-help">
          It may have expired, or been copied incompletely. Your email settings are unchanged. You
          can turn notification emails off in <a href="/settings#notifications">Settings</a>.
        </p>
      </div>
    </Layout>
  );
}

function refuse(c: Context<{ Bindings: Env }>, logger: Logger, why: string) {
  logger.info("Unsubscribe link refused", { why });
  return c.html(<NotWorkingPage />, 400);
}

/** The link's own fields, never anything else from the request. */
function linkFields(read: (name: string) => string | undefined | null) {
  return {
    u: read("u") ?? undefined,
    k: read("k") ?? undefined,
    e: read("e") ?? undefined,
    s: read("s") ?? undefined,
  };
}

app.get(UNSUBSCRIBE_PATH, async (c) => {
  const logger = createLogger({ path: c.req.path, method: c.req.method });
  const fields = linkFields((name) => c.req.query(name));
  const check = await verifyUnsubscribe(c.env.DEPLOY_SECRET_KEY, fields);
  if (!check.valid) return refuse(c, logger, check.why);
  return c.html(
    <Layout title="Turn off these emails">
      <div class="page-header">
        <h1>Turn off these emails?</h1>
      </div>
      <div class="card">
        <p class="settings-help">
          Stratum will stop emailing you {KIND_TEXT[check.kind]}. Other emails are unchanged, and
          you can turn this back on in <a href="/settings#notifications">Settings</a>.
        </p>
        <form method="post" action={UNSUBSCRIBE_PATH} class="settings-form">
          <input type="hidden" name="u" value={fields.u} />
          <input type="hidden" name="k" value={fields.k} />
          <input type="hidden" name="e" value={fields.e} />
          <input type="hidden" name="s" value={fields.s} />
          <button type="submit" class="btn btn-primary">
            Turn off
          </button>
        </form>
      </div>
    </Layout>,
  );
});

app.post(UNSUBSCRIBE_PATH, async (c) => {
  const logger = createLogger({ path: c.req.path, method: c.req.method });
  // Signed-in callers are already held to this by `csrfMiddleware`; anyone
  // else is too, so only the confirm page above can post here.
  const crossSite = enforceSameOrigin(c, logger);
  if (crossSite) return crossSite;
  const form = await readFormWithLimit(c, MAX_UNSUBSCRIBE_BODY_BYTES, logger);
  if (form instanceof Response) return form;
  const check = await verifyUnsubscribe(
    c.env.DEPLOY_SECRET_KEY,
    linkFields((name) => form.get(name)),
  );
  if (!check.valid) return refuse(c, logger, check.why);

  // A link for an account that is gone does nothing.
  const user = await getUser(c.env.DB, check.userId, logger);
  if (!user.success) return refuse(c, logger, "no_account");
  const saved = await turnOffChangeNotification(c.env.STATE, check.userId, check.kind, logger);
  if (!saved) {
    return c.html(
      <Layout title="Try again">
        <div class="page-header">
          <h1>That didn&rsquo;t save</h1>
        </div>
        <div class="card card-error">
          <p class="settings-help">
            Your email settings could not be changed just now. Go back and try again, or turn the
            email off in <a href="/settings#notifications">Settings</a>.
          </p>
        </div>
      </Layout>,
      500,
    );
  }
  await recordAudit(c.env.DB, logger, {
    action: "notifications.unsubscribed",
    actorType: "user",
    actorId: check.userId,
    detail: { kind: check.kind, via: "email_link" },
  });
  return c.html(
    <Layout title="Emails turned off">
      <div class="page-header">
        <h1>Emails turned off</h1>
      </div>
      <div class="card card-success">
        <p class="settings-help">
          Stratum won&rsquo;t email you {KIND_TEXT[check.kind]}. You can turn it back on in{" "}
          <a href="/settings#notifications">Settings</a>.
        </p>
      </div>
    </Layout>,
  );
});

export { app as notificationUnsubscribeRouter };
