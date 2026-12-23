/**
 * The one email about a paused webhook (SI-384): sent to the person who
 * created the webhook when Stratum pauses it after repeated failures.
 *
 * ## Who gets one
 *
 * Only the webhook's creator, and only when, at send time, they have change
 * emails turned on in Settings (either kind of SI-344's opt-in), their account
 * is live with a verified address, and they can still write the project (the
 * webhooks page is for writers only). Anyone else, and the creator without
 * the opt-in, sees the pause on the webhooks page instead.
 *
 * ## How often
 *
 * Once per pause: only the delivery whose UPDATE set the webhook inactive gets
 * here (see `pauseWebhookForFailures`), so a burst of failures sends one email.
 * A webhook resumed and paused again is a new pause, and a new email.
 *
 * The email names the receiver's host, never its full URL, which can hold a
 * credential. Best effort: a failure is logged by the error's name and code,
 * never its message, which can quote the address, and nothing is retried.
 */
import { getWebhookPausedEmail } from "../email/templates";
import { getUser } from "../storage/users";
import type { Webhook } from "../storage/webhooks";
import { type Env, type ProjectEntry, projectDisplayName } from "../types";
import { canWriteProject, UNBOUND } from "../utils/authz";
import { errorKind } from "../utils/error-fields";
import type { Logger } from "../utils/logger";
import { getChangeNotificationPrefs, hasVerifiedEmail, publicOrigin } from "./change-notifications";

function receiverHost(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

export async function emailWebhookPaused(
  env: Env,
  webhook: Pick<Webhook, "id" | "url" | "createdBy">,
  project: ProjectEntry | null,
  failedEvents: number,
  logger: Logger,
): Promise<void> {
  const mail = env.EMAIL;
  const from = env.EMAIL_FROM_ADDRESS;
  if (!mail || !from || project === null) return;
  const log = logger.child ? logger.child({ webhookId: webhook.id }) : logger;
  try {
    const creatorId = webhook.createdBy;
    const prefs = await getChangeNotificationPrefs(env, creatorId, log);
    if (prefs === null || !(prefs.reviewBlocking || prefs.merged)) return;

    const user = await getUser(env.DB, creatorId, log);
    if (!user.success || !hasVerifiedEmail(user.data)) {
      log.info("Webhook pause email not sent: no verified address for the creator");
      return;
    }
    // Read now: someone who lost write access since creating the webhook is
    // told nothing more about it.
    if (!(await canWriteProject(env.DB, project, UNBOUND, creatorId))) {
      log.info("Webhook pause email not sent: the creator can no longer write the project");
      return;
    }
    const origin = publicOrigin(env);
    const host = receiverHost(webhook.url);
    if (origin === null || host === null) {
      log.warn("Webhook pause email not sent: APP_URL is not set or the URL has no host");
      return;
    }

    const content = getWebhookPausedEmail({
      projectRef: projectDisplayName(project),
      receiverHost: host,
      failedEvents,
      webhooksUrl: `${origin}/${project.namespace}/${project.slug}/webhooks`,
      settingsUrl: `${origin}/settings#notifications`,
    });
    await mail.send({
      to: user.data.email,
      from: { email: from, name: "Stratum" },
      subject: content.subject,
      text: content.text,
      html: content.html,
    });
    log.info("Webhook pause email sent");
  } catch (error) {
    // The error's name and code only: the mail binding's message can quote
    // the recipient's address (SI-423).
    log.error("Webhook pause email failed", undefined, errorKind(error));
  }
}
