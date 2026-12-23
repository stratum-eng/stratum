/**
 * Email Templates for Stratum
 *
 * Provides HTML and plain text email templates for various auth flows.
 */

import { escapeHtml } from "../utils/html";

export interface MagicLinkEmailData {
  magicLink: string;
  email: string;
}

/**
 * Validate URL scheme to prevent javascript: and other dangerous protocols
 * Only allows http: and https: schemes
 */
function validateUrl(url: string): { isValid: boolean; safeUrl: string } {
  try {
    const parsed = new URL(url);
    const allowedSchemes = ["http:", "https:"];

    if (!allowedSchemes.includes(parsed.protocol)) {
      console.warn(`Invalid URL scheme detected: ${parsed.protocol}`);
      return { isValid: false, safeUrl: "#" };
    }

    return { isValid: true, safeUrl: url };
  } catch {
    // Invalid URL format
    console.warn(`Invalid URL format: ${url}`);
    return { isValid: false, safeUrl: "#" };
  }
}

/**
 * Magic link email template with Stratum branding
 */
export function getMagicLinkEmail(data: MagicLinkEmailData): {
  subject: string;
  text: string;
  html: string;
} {
  const { magicLink, email } = data;

  // Validate URL scheme to prevent javascript: and other dangerous protocols
  const { isValid, safeUrl: validatedMagicLink } = validateUrl(magicLink);
  if (!isValid) {
    console.warn("Invalid magic link URL detected, using fallback");
  }

  // Escape values for HTML to prevent XSS
  const safeMagicLink = escapeHtml(validatedMagicLink);
  const safeEmail = escapeHtml(email);

  const subject = "Sign in to Stratum";

  const text = `Hi there,

Click the link below to sign in to Stratum:

${magicLink}

This link will expire in 15 minutes and can only be used once.

If you didn't request this sign-in link, you can safely ignore this email. No one will be able to access your account without this link.

--
Stratum
Your code management platform`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <title>${subject}</title>
  <style>
    /* Reset styles */
    body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
    img { -ms-interpolation-mode: bicubic; }
    
    /* Reset */
    body { margin: 0; padding: 0; width: 100% !important; height: 100% !important; }
    
    /* Responsive */
    @media screen and (max-width: 600px) {
      .container { width: 100% !important; max-width: 100% !important; }
      .content { padding: 20px !important; }
      .button { width: 100% !important; }
    }
    
    /* Dark mode support */
    @media (prefers-color-scheme: dark) {
      .email-wrapper { background-color: #1a1a1a !important; }
      .email-content { background-color: #0f0f0f !important; }
      .text-primary { color: #e5e5e5 !important; }
      .text-secondary { color: #a0a0a0 !important; }
      .button { background-color: #3b82f6 !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: #0f0f0f;" bgcolor="#0f0f0f">
  <!-- Preview text -->
  <div style="display: none; max-height: 0; overflow: hidden;">
    Sign in to Stratum - Click the magic link to access your account
  </div>
  
  <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" class="email-wrapper">
    <tr>
      <td align="center" style="padding: 40px 20px;">
        <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="600" class="container" style="max-width: 600px; width: 100%;">
          
          <!-- Header with Logo -->
          <tr>
            <td align="center" style="padding-bottom: 30px;">
              <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td style="font-size: 28px; font-weight: 700; color: #e5e5e5; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; letter-spacing: -0.5px;">
                    stratum
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          
          <!-- Main Content Card -->
          <tr>
            <td class="email-content" style="background-color: #1a1a1a; border-radius: 12px; overflow: hidden; border: 1px solid #333;">
              <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
                <tr>
                  <td class="content" style="padding: 40px;">
                    
                    <!-- Greeting -->
                    <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
                      <tr>
                        <td class="text-primary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 20px; font-weight: 600; color: #e5e5e5; padding-bottom: 16px;">
                          Hi there,
                        </td>
                      </tr>
                      <tr>
                        <td class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 32px;">
                          Click the button below to sign in to your Stratum account. This link will expire in <strong style="color: #e5e5e5;">15 minutes</strong> and can only be used once.
                        </td>
                      </tr>
                    </table>
                    
                    <!-- CTA Button -->
                    <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
                      <tr>
                        <td align="center" style="padding-bottom: 32px;">
                          <table role="presentation" cellspacing="0" cellpadding="0" border="0" class="button-wrapper">
                            <tr>
                              <td class="button" style="background-color: #3b82f6; border-radius: 8px; text-align: center;">
                                <a href="${safeMagicLink}" style="display: inline-block; padding: 16px 32px; color: #ffffff; text-decoration: none; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; font-weight: 600; border-radius: 8px;">
                                  Sign in to Stratum
                                </a>
                              </td>
                            </tr>
                          </table>
                        </td>
                      </tr>
                    </table>
                    
                    <!-- Fallback Link -->
                    <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
                      <tr>
                        <td class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; line-height: 1.5; color: #808080; padding-bottom: 16px;">
                          If the button doesn't work, copy and paste this link into your browser:
                        </td>
                      </tr>
                      <tr>
                        <td style="padding-bottom: 32px; word-break: break-all;">
                          <a href="${safeMagicLink}" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; color: #3b82f6; text-decoration: underline;">
                            ${safeMagicLink}
                          </a>
                        </td>
                      </tr>
                    </table>
                    
                    <!-- Security Note -->
                    <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%" style="background-color: #2a1f1f; border-radius: 8px; border-left: 4px solid #ef4444;">
                      <tr>
                        <td style="padding: 16px;">
                          <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
                            <tr>
                              <td style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; line-height: 1.5; color: #fca5a5;">
                                <strong style="color: #ef4444;">Didn't request this?</strong><br>
                                If you didn't request this sign-in link, you can safely ignore this email. No one will be able to access your account without this link.
                              </td>
                            </tr>
                          </table>
                        </td>
                      </tr>
                    </table>
                    
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          
          <!-- Footer -->
          <tr>
            <td align="center" style="padding-top: 30px;">
              <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; color: #666; text-align: center;">
                    <strong style="color: #888;">Stratum</strong><br>
                    Your code management platform
                  </td>
                </tr>
                <tr>
                  <td style="padding-top: 16px; text-align: center;">
                    <span style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 12px; color: #555;">
                      Sent to ${safeEmail}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, text, html };
}

/** Fixed, never taken from a request or env value: it goes into mail we send. */
const QUICK_START_URL = "https://docs.usestratum.dev/guides/quick-start/";

export interface InviteCodesEmailData {
  email: string;
  codes: string[];
  /** Origin for building share links, e.g. https://usestratum.dev */
  shareBaseUrl?: string;
}

/**
 * Beta-program email delivering a newly admitted user their personal referral
 * codes to share. Sent after account creation when the closed-beta gate is on.
 */
export function getInviteCodesEmail(data: InviteCodesEmailData): {
  subject: string;
  text: string;
  html: string;
} {
  const { codes } = data;
  const base = (data.shareBaseUrl ?? "").replace(/\/$/, "");
  const subject = "Your Stratum invite codes";

  const shareLine = (code: string) => (base ? `${base}/?ref=${code}` : code);

  const text = `Welcome to the Stratum beta!

To get a first verdict on a GitHub pull request, follow the quick start: ${QUICK_START_URL}

You have ${codes.length} invite codes to share. Each lets one person join:

${codes.map((c) => `  ${c}${base ? `   (${shareLine(c)})` : ""}`).join("\n")}

Share a link and you'll see who joins from it.

--
Stratum
Your code management platform`;

  const rows = codes
    .map(
      (code) => `
      <tr>
        <td style="padding: 10px 14px; border: 1px solid #333; border-radius: 8px; font-family: 'SFMono-Regular', Menlo, monospace; font-size: 18px; letter-spacing: 2px; color: #e5e5e5; background-color: #0f0f0f;">
          ${escapeHtml(code)}
        </td>
      </tr>
      <tr><td style="height: 10px;"></td></tr>`,
    )
    .join("");

  const body = `
    <div class="text-primary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 20px; font-weight: 600; color: #e5e5e5; padding-bottom: 16px;">
      Welcome to the Stratum beta
    </div>
    <div class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 24px;">
      To get a first verdict on a GitHub pull request, follow the <a href="${escapeHtml(QUICK_START_URL)}" style="color: #e5e5e5;">quick start</a>: ${escapeHtml(QUICK_START_URL)}
    </div>
    <div class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 24px;">
      You've got <strong style="color: #e5e5e5;">${codes.length} invite codes</strong> to share. Each one lets a friend join the beta${base ? ` &mdash; share <code style="color:#e5e5e5;">${escapeHtml(base)}/?ref=CODE</code>` : ""}.
    </div>
    <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
      ${rows}
    </table>`;

  return { subject, text, html: wrapEmail({ title: subject, body }) };
}

export interface UsageThresholdEmailData {
  /** The meter key, e.g. `llm_tokens_month`. */
  meter: string;
  used: number;
  limit: number;
  /** The threshold that was crossed, as a percentage. */
  percent: number;
  /** 'YYYY-MM' UTC. */
  period: string;
  /** ISO 8601 instant the period rolls over and the allowance refills. */
  resetsAt: string;
  /**
   * Whether limits BIND on this instance (`enforcementBinding`), as opposed to
   * merely existing. Through the observe-only month nothing is refused, and a
   * mail saying evaluations "stop passing" would be describing a wall that is
   * not there — so the consequence sentence is chosen from this, never assumed.
   */
  enforcing: boolean;
}

/** Human wording for a meter key. Falls back to the key so a new meter still sends. */
function meterTitle(meter: string): string {
  switch (meter) {
    case "llm_tokens_month":
      return "AI review tokens";
    case "sandbox_ms_month":
      return "sandbox time";
    case "deploys_month":
      return "deployments";
    default:
      return meter;
  }
}

/**
 * "You have used 80% of X" — sent once per (subject, period, meter, threshold,
 * limit) when a usage meter crosses its warning threshold.
 *
 * Written as a heads-up rather than a warning, because it arrives while nothing
 * is blocked yet: it names what is running out, when it refills, and the two
 * ways to avoid meeting the wall. Sent only when the cloud entitlements service
 * is configured — a self-hoster has no limits to be warned about — and what it
 * promises will happen at 100% depends on {@link UsageThresholdEmailData.enforcing},
 * because through the observe-only month the answer is "nothing".
 */
export function getUsageThresholdEmail(data: UsageThresholdEmailData): {
  subject: string;
  text: string;
  html: string;
} {
  const { used, limit, percent, period, resetsAt, enforcing } = data;
  const title = meterTitle(data.meter);
  const subject = `You've used ${percent}% of your Stratum ${title}`;
  // Two true sentences rather than one convenient one; see `enforcing`.
  const consequence = enforcing
    ? "Nothing is blocked yet. When the allowance runs out, evaluations that need it stop\npassing until it refills."
    : "Nothing is refused: this account's allowances are being measured, not enforced,\nand you will be told before that changes.";

  const text = `Heads up — this month's ${title} on your Stratum account is ${percent}% used.

Used: ${used.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} (${period})
Refills: ${resetsAt}

${consequence} If you expect to need more this month you can either
raise your plan limits or point the llm evaluator at your own provider key with
\`provider:\` in .stratum/policy.yaml.

--
Stratum
Your code management platform`;

  const body = `
    <div class="text-primary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 20px; font-weight: 600; color: #e5e5e5; padding-bottom: 16px;">
      ${escapeHtml(String(percent))}% of your ${escapeHtml(title)} is used
    </div>
    <div class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 16px;">
      You've used <strong style="color: #e5e5e5;">${escapeHtml(used.toLocaleString("en-US"))}</strong>
      of <strong style="color: #e5e5e5;">${escapeHtml(limit.toLocaleString("en-US"))}</strong>
      for ${escapeHtml(period)}. The allowance refills at ${escapeHtml(resetsAt)}.
    </div>
    <div class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; line-height: 1.6; color: #a0a0a0;">
      ${
        enforcing
          ? "Nothing is blocked yet. When the allowance runs out, evaluations that need it stop passing until it refills."
          : "Nothing is refused: this account's allowances are being measured, not enforced, and you will be told before that changes."
      }
      If you expect to need more this month, raise your plan
      limits, or point the <code style="color:#e5e5e5;">llm</code> evaluator at your own
      provider key with <code style="color:#e5e5e5;">provider:</code> in
      <code style="color:#e5e5e5;">.stratum/policy.yaml</code>.
    </div>`;

  return { subject, text, html: wrapEmail({ title: subject, body }) };
}

/**
 * Generic email template wrapper with Stratum branding
 * TODO: Use this for future email templates (notifications, invites, etc.)
 * Currently exported but unused - will be used when adding new email types
 */
export function wrapEmail(content: { title: string; body: string }): string {
  const { title, body } = content;

  // Escape title to prevent XSS (body is expected to be safe HTML)
  const safeTitle = escapeHtml(title);
  // Note: body is intentionally NOT escaped - callers must provide safe HTML

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
  <style>
    @media screen and (max-width: 600px) {
      .container { width: 100% !important; }
    }
    @media (prefers-color-scheme: dark) {
      .email-wrapper { background-color: #1a1a1a !important; }
      .email-content { background-color: #0f0f0f !important; }
      .text-primary { color: #e5e5e5 !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 0; background-color: #0f0f0f;" bgcolor="#0f0f0f">
  <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="100%">
    <tr>
      <td align="center" style="padding: 40px 20px;">
        <table role="presentation" cellspacing="0" cellpadding="0" border="0" width="600" class="container" style="max-width: 600px; width: 100%;">
          <tr>
            <td align="center" style="padding-bottom: 30px; font-size: 28px; font-weight: 700; color: #e5e5e5; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
              stratum
            </td>
          </tr>
          <tr>
            <td style="background-color: #1a1a1a; border-radius: 12px; border: 1px solid #333; padding: 40px;">
              ${body}
            </td>
          </tr>
          <tr>
            <td align="center" style="padding-top: 30px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; color: #666;">
              <strong style="color: #888;">Stratum</strong><br>
              Your code management platform
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export interface AgentSignupEmailData {
  /** The approval link (a magic link with the `agent-signup` intent). */
  approveLink: string;
  email: string;
  username: string;
  /** The name the agent gave itself. Validated to a plain charset upstream; escaped here regardless. */
  agentName: string;
  /** ISO country code the request came from, when known. */
  requestedFrom?: string;
}

/**
 * Sent when an agent asks for an account on someone's behalf. The person at
 * the address approves by following the link, which creates the account and
 * hands the agent a token; ignoring the email leaves nothing behind.
 *
 * The copy says plainly that an agent asked, names it, and states what
 * approving does and does not grant, because the recipient may not have
 * started this themselves.
 */
export function getAgentSignupEmail(data: AgentSignupEmailData): {
  subject: string;
  text: string;
  html: string;
} {
  const { approveLink, email, username, agentName, requestedFrom } = data;
  const { safeUrl } = validateUrl(approveLink);
  // The agent's name stays out of the subject: it is requester-chosen text, and
  // a subject line is where a phishing string does the most work.
  const subject = "Approve your new Stratum account";
  const fromLine = requestedFrom ? ` The request came from ${requestedFrom}.` : "";

  const text = `Hi there,

An AI agent calling itself "${agentName}" asked to create a Stratum account for ${email}, with the username @${username}.${fromLine}

If you set this up, approve it here. You'll be asked for the code your agent showed you:

${approveLink}

If no agent of yours showed you a code, do not approve: someone else asked for this account.

Approving creates your account, signs you in, and gives "${agentName}" its own agent token under your account. The agent can work on your projects, but it can never approve a change: reviews are for humans only. You can revoke it any time from Settings.

This link expires in 15 minutes and can only be used once. If you didn't expect this, ignore this email and no account will be created.

--
Stratum
Your code management platform`;

  const body = `
    <div class="text-primary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 20px; font-weight: 600; color: #e5e5e5; padding-bottom: 16px;">
      An agent asked to create your Stratum account
    </div>
    <div class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 24px;">
      An AI agent calling itself <strong style="color: #e5e5e5;">${escapeHtml(agentName)}</strong> asked to create an account for
      <strong style="color: #e5e5e5;">${escapeHtml(email)}</strong> with the username
      <strong style="color: #e5e5e5;">@${escapeHtml(username)}</strong>.${requestedFrom ? ` The request came from ${escapeHtml(requestedFrom)}.` : ""}
    </div>
    <div class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 24px;">
      You'll be asked for the code your agent showed you. <strong style="color: #e5e5e5;">If no agent of yours showed you a code, do not approve</strong>: someone else asked for this account.
    </div>
    <table role="presentation" cellspacing="0" cellpadding="0" border="0">
      <tr>
        <td style="border-radius: 8px; background-color: #e5e5e5;">
          <a href="${escapeHtml(safeUrl)}" class="button" style="display: inline-block; padding: 12px 28px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; font-weight: 600; color: #0f0f0f; text-decoration: none; border-radius: 8px;">
            Approve and create account
          </a>
        </td>
      </tr>
    </table>
    <div class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; line-height: 1.6; color: #a0a0a0; padding-top: 24px;">
      Approving creates your account, signs you in, and gives the agent its own token under your account.
      It can work on your projects but can never approve a change &mdash; reviews are for humans only.
      You can revoke it any time from Settings.
    </div>
    <div class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; line-height: 1.6; color: #a0a0a0; padding-top: 16px;">
      This link expires in 15 minutes and can only be used once. If you didn't expect this, ignore this email and no account will be created.
    </div>`;

  return { subject, text, html: wrapEmail({ title: subject, body }) };
}

export interface PromotionWaitingEmailData {
  /** The change's title, or its workspace when it has none: the author's words. */
  changeTitle: string;
  /** "@namespace/slug". */
  projectRef: string;
  /** The change page, where the person promotes it. */
  changeUrl: string;
  reason: "github_workflows" | "protected_config";
  /** The 24-hour reminder rather than the first notice. */
  reminder: boolean;
}

/** Why only a person may promote, in one plain sentence. */
export function promotionWaitReasonText(reason: PromotionWaitingEmailData["reason"]): string {
  return reason === "github_workflows"
    ? "It changes the repository's GitHub workflows (.github/), which run with the repository's secrets as soon as a pull request opens, so only a person signed in to Stratum can promote it."
    : "It changes the project's merge-protection config, so only a person signed in to Stratum can promote it.";
}

/**
 * "A change is waiting on you to promote it" (SI-54): sent when an agent, or an
 * API connection acting for this person, was refused promoting a change only a
 * person may promote, and once more a day later if it still waits. Nothing is
 * blocked by the mail itself: it names the change, why it needs a person and
 * where to promote it.
 */
export function getPromotionWaitingEmail(data: PromotionWaitingEmailData): {
  subject: string;
  text: string;
  html: string;
} {
  const { changeTitle, projectRef, changeUrl, reason, reminder } = data;
  const subject = reminder
    ? `Still waiting on you to promote: ${changeTitle}`
    : `Waiting on you to promote: ${changeTitle}`;
  const lead = reminder
    ? `This change in ${projectRef} has been waiting a day for a person to promote it.`
    : `An agent or API connection acting for you tried to promote this change in ${projectRef}, and only a person can.`;
  const why = promotionWaitReasonText(reason);

  const text = `${lead}

${changeTitle}

${why}

Review and promote it: ${changeUrl}

--
Stratum
Your code management platform`;

  const font = "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;";
  const body = `
    <div class="text-primary" style="${font} font-size: 20px; font-weight: 600; color: #e5e5e5; padding-bottom: 16px;">
      ${escapeHtml(changeTitle)}
    </div>
    <div class="text-secondary" style="${font} font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 16px;">
      ${escapeHtml(lead)} ${escapeHtml(why)}
    </div>
    <div style="padding-top: 8px;">
      <a href="${escapeHtml(changeUrl)}" style="${font} display: inline-block; background: #7ca9f7; color: #0a0a0a; font-size: 16px; font-weight: 600; text-decoration: none; padding: 12px 20px; border-radius: 6px;">Review and promote</a>
    </div>`;

  return { subject, text, html: wrapEmail({ title: subject, body }) };
}

export interface ChangeNotificationEmailData {
  kind: "review_blocking" | "merged";
  /** The change's title, or its workspace when it has none: the author's words. */
  changeTitle: string;
  /** "@namespace/slug". */
  projectRef: string;
  /** The change page. */
  changeUrl: string;
  /** For `review_blocking`: how many blocking findings the review reported. */
  blockingCount?: number;
  /** For `review_blocking`: the commit the review read. */
  sha?: string;
  /** For `merged`: the GitHub login that merged the pull request, when known. */
  mergedBy?: string;
  /** Turns this kind off in one click; absent when the instance can't sign one. */
  unsubscribeUrl?: string;
  /** The Settings section where both kinds are switched on and off. */
  settingsUrl: string;
}

/** One line of at most `max` characters, with control characters and runs of space collapsed. */
function oneLine(value: string, max: number): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point.
  const flat = value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}\u2026` : flat;
}

/**
 * The two opt-in change notifications (SI-344): the AI review found blocking
 * problems, or the change's pull request merged on GitHub. Sent only to the
 * change's owner, only when they turned that kind on in Settings. The findings
 * themselves stay on the change page: the mail names the change, how many, and
 * where to read them, so nothing the model wrote about the code leaves Stratum
 * in an email.
 */
export function getChangeNotificationEmail(data: ChangeNotificationEmailData): {
  subject: string;
  text: string;
  html: string;
} {
  const title = oneLine(data.changeTitle, 120);
  const projectRef = oneLine(data.projectRef, 120);
  const changeUrl = validateUrl(data.changeUrl).safeUrl;
  const settingsUrl = validateUrl(data.settingsUrl).safeUrl;
  const unsubscribeUrl =
    data.unsubscribeUrl !== undefined ? validateUrl(data.unsubscribeUrl).safeUrl : undefined;

  let subject: string;
  let lead: string;
  let action: string;
  let why: string;
  if (data.kind === "review_blocking") {
    const count = Math.max(1, Math.floor(data.blockingCount ?? 1));
    const problems = count === 1 ? "1 blocking problem" : `${count} blocking problems`;
    const at = data.sha !== undefined ? ` at ${oneLine(data.sha, 40).slice(0, 7)}` : "";
    subject = `AI review found ${problems}: ${title}`;
    lead = `The AI review of this change in ${projectRef}${at} found ${problems}.`;
    action = "Read the review";
    why = "You get this email because you turned on emails for blocking AI review findings.";
  } else {
    const by = data.mergedBy !== undefined ? ` by @${oneLine(data.mergedBy, 39)}` : "";
    subject = `Merged on GitHub: ${title}`;
    lead = `The pull request for this change in ${projectRef} merged on GitHub${by}.`;
    action = "Open the change";
    why = "You get this email because you turned on emails for changes merged on GitHub.";
  }
  const stop =
    unsubscribeUrl !== undefined
      ? `Turn these emails off: ${unsubscribeUrl}`
      : `Turn these emails off in Settings: ${settingsUrl}`;

  const text = `${lead}

${title}

${action}: ${changeUrl}

${why}
${stop}
All notification settings: ${settingsUrl}

--
Stratum
Your code management platform`;

  const font = "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;";
  const stopLink =
    unsubscribeUrl !== undefined
      ? `<a href="${escapeHtml(unsubscribeUrl)}" style="color: #a0a0a0;">Turn these emails off</a>`
      : `<a href="${escapeHtml(settingsUrl)}" style="color: #a0a0a0;">Turn these emails off in Settings</a>`;
  const body = `
    <div class="text-primary" style="${font} font-size: 20px; font-weight: 600; color: #e5e5e5; padding-bottom: 16px;">
      ${escapeHtml(title)}
    </div>
    <div class="text-secondary" style="${font} font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 16px;">
      ${escapeHtml(lead)}
    </div>
    <div style="padding-top: 8px;">
      <a href="${escapeHtml(changeUrl)}" style="${font} display: inline-block; background: #7ca9f7; color: #0a0a0a; font-size: 16px; font-weight: 600; text-decoration: none; padding: 12px 20px; border-radius: 6px;">${escapeHtml(action)}</a>
    </div>
    <div class="text-secondary" style="${font} font-size: 14px; line-height: 1.6; color: #a0a0a0; padding-top: 24px;">
      ${escapeHtml(why)} ${stopLink} &middot;
      <a href="${escapeHtml(settingsUrl)}" style="color: #a0a0a0;">All notification settings</a>
    </div>`;

  return { subject, text, html: wrapEmail({ title: subject, body }) };
}

export interface WebhookPausedEmailData {
  /** "@namespace/slug". */
  projectRef: string;
  /**
   * The receiver's host only. The full URL can carry a credential in its path
   * or query (many chat and CI receivers work that way), so it never goes in
   * an email.
   */
  receiverHost: string;
  /** How many events in a row failed. */
  failedEvents: number;
  /** The project's webhooks page, where the Resume button is. */
  webhooksUrl: string;
  /** The Settings section where change emails are switched off. */
  settingsUrl: string;
}

/**
 * "Your webhook was paused" (SI-384): Stratum stopped delivering to a webhook
 * after too many events in a row failed to reach it. Sent once, to the person
 * who created the webhook, only when they have change emails turned on.
 */
export function getWebhookPausedEmail(data: WebhookPausedEmailData): {
  subject: string;
  text: string;
  html: string;
} {
  const projectRef = oneLine(data.projectRef, 120);
  const host = oneLine(data.receiverHost, 253);
  const count = Math.max(1, Math.floor(data.failedEvents));
  const webhooksUrl = validateUrl(data.webhooksUrl).safeUrl;
  const settingsUrl = validateUrl(data.settingsUrl).safeUrl;
  const subject = `Webhook paused after repeated failures: ${projectRef}`;
  const lead = `Stratum paused the webhook to ${host} in ${projectRef} after ${count} events in a row could not be delivered, retries included. Nothing more is sent to it until you resume it.`;
  const why =
    "You get this email because you created this webhook and turned on change emails in Settings.";

  const text = `${lead}

Check the receiver, then resume the webhook: ${webhooksUrl}

${why}
Turn these emails off in Settings: ${settingsUrl}

--
Stratum
Your code management platform`;

  const font = "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;";
  const body = `
    <div class="text-primary" style="${font} font-size: 20px; font-weight: 600; color: #e5e5e5; padding-bottom: 16px;">
      Webhook paused: ${escapeHtml(host)}
    </div>
    <div class="text-secondary" style="${font} font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 16px;">
      ${escapeHtml(lead)}
    </div>
    <div style="padding-top: 8px;">
      <a href="${escapeHtml(webhooksUrl)}" style="${font} display: inline-block; background: #7ca9f7; color: #0a0a0a; font-size: 16px; font-weight: 600; text-decoration: none; padding: 12px 20px; border-radius: 6px;">Open webhooks</a>
    </div>
    <div class="text-secondary" style="${font} font-size: 14px; line-height: 1.6; color: #a0a0a0; padding-top: 24px;">
      ${escapeHtml(why)}
      <a href="${escapeHtml(settingsUrl)}" style="color: #a0a0a0;">Turn these emails off in Settings</a>
    </div>`;

  return { subject, text, html: wrapEmail({ title: subject, body }) };
}

export interface SignupInviteEmailData {
  /** The invited address: sign-up admits only this one. */
  email: string;
  /** Where to sign up: this instance's origin and `/auth/signup`. */
  signupUrl: string;
  /**
   * For an org admin's invite (SI-239): the org's slug and the inviter's
   * username, both limited to name characters by their own validation, so the
   * mail can't carry text or links someone typed into a display name.
   */
  org?: { slug: string; invitedBy: string };
}

/**
 * Sent when an admin adds an email address to the sign-up invite list
 * (SI-222). It carries no token or code: the sign-up page still checks the
 * invite list, so the link alone admits no one else. The admin's note is left
 * out, since it is written for the admin, not the person invited.
 */
export function getSignupInviteEmail(data: SignupInviteEmailData): {
  subject: string;
  text: string;
  html: string;
} {
  const { email } = data;
  const { isValid, safeUrl } = validateUrl(data.signupUrl);
  // The GitHub App setup page on the same instance (SI-227), where the install
  // link is. Built from the sign-up URL's origin, never from anything else.
  const setupUrl = isValid ? new URL("/github/app/setup", safeUrl).toString() : undefined;
  const org = data.org;
  const subject = org
    ? `@${org.invitedBy} invited you to ${org.slug} on Stratum`
    : "You're invited to Stratum";
  const lead = org
    ? `@${org.invitedBy} invited you to join the ${org.slug} organization on Stratum.`
    : "You've been invited to Stratum.";

  const text = `Hi there,

${lead} Sign up with this email address (${email}), or with the GitHub account linked to it:

${safeUrl}

Then the quick start for invited teams walks you to a first review of a GitHub pull request:

${QUICK_START_URL}
${
  setupUrl
    ? `
To connect your GitHub repository, install the Stratum GitHub App from:

${setupUrl}
`
    : ""
}
If you weren't expecting this, you can ignore this email.

--
Stratum
Your code management platform`;

  const paragraph =
    "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 24px;";
  const body = `
    <div class="text-primary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 20px; font-weight: 600; color: #e5e5e5; padding-bottom: 16px;">
      ${escapeHtml(org ? `Join ${org.slug} on Stratum` : "You're invited to Stratum")}
    </div>
    <div class="text-secondary" style="${paragraph}">
      ${org ? `${escapeHtml(lead)} ` : ""}Sign up with <strong style="color: #e5e5e5;">${escapeHtml(email)}</strong>, or with the GitHub account linked to it.
    </div>
    <table role="presentation" cellspacing="0" cellpadding="0" border="0">
      <tr>
        <td style="border-radius: 8px; background-color: #e5e5e5;">
          <a href="${escapeHtml(safeUrl)}" class="button" style="display: inline-block; padding: 12px 28px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; font-weight: 600; color: #0f0f0f; text-decoration: none; border-radius: 8px;">
            Sign up
          </a>
        </td>
      </tr>
    </table>
    <div class="text-secondary" style="${paragraph} padding-top: 24px;">
      Then the <a href="${escapeHtml(QUICK_START_URL)}" style="color: #e5e5e5;">quick start for invited teams</a> walks you to a first review of a GitHub pull request.
    </div>${
      setupUrl
        ? `
    <div class="text-secondary" style="${paragraph}">
      To connect your GitHub repository, install the Stratum GitHub App from the <a href="${escapeHtml(setupUrl)}" style="color: #e5e5e5;">GitHub App setup page</a>.
    </div>`
        : ""
    }
    <div class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; line-height: 1.6; color: #a0a0a0;">
      If you weren't expecting this, you can ignore this email.
    </div>`;

  return { subject, text, html: wrapEmail({ title: subject, body }) };
}

export interface OrgInviteForAccountEmailData {
  /** The org's slug. */
  orgSlug: string;
  /** The username of the admin who sent the invite. */
  invitedBy: string;
  /** The instance's dashboard, where the invite waits with Join and Decline (SI-246). */
  dashboardUrl: string;
}

/**
 * Sent when an org admin's invite (SI-239) names an address that already has
 * a Stratum account. Nobody is put in an org without saying yes: the account
 * joins only when its owner accepts. Names only the org's slug and the admin's
 * username, which their own validation limits to name characters.
 */
export function getOrgInviteForAccountEmail(data: OrgInviteForAccountEmailData): {
  subject: string;
  text: string;
  html: string;
} {
  const { orgSlug, invitedBy, dashboardUrl } = data;
  const subject = `@${invitedBy} invited you to ${orgSlug} on Stratum`;
  const lead = `@${invitedBy} invited your Stratum account to join the ${orgSlug} organization.`;
  const accept = `To join, sign in and choose Join on your dashboard: ${dashboardUrl}`;
  const agent = `Or ask your agent to accept the invite to ${orgSlug} (the stratum_accept_org_invite MCP tool). The invite works for 14 days. If you don't know this organization, ignore this email or choose Decline.`;
  const text = `Hi there,

${lead}

${accept}

${agent}

--
Stratum
Your code management platform`;

  const paragraph =
    "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 24px;";
  const body = `
    <div class="text-primary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 20px; font-weight: 600; color: #e5e5e5; padding-bottom: 16px;">
      ${escapeHtml(`Join ${orgSlug} on Stratum`)}
    </div>
    <div class="text-secondary" style="${paragraph}">
      ${escapeHtml(lead)}
    </div>
    <table role="presentation" cellspacing="0" cellpadding="0" border="0">
      <tr>
        <td style="border-radius: 8px; background-color: #e5e5e5;">
          <a href="${escapeHtml(dashboardUrl)}" class="button" style="display: inline-block; padding: 12px 28px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 16px; font-weight: 600; color: #0f0f0f; text-decoration: none; border-radius: 8px;">
            Open your dashboard
          </a>
        </td>
      </tr>
    </table>
    <div class="text-secondary" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; line-height: 1.6; color: #a0a0a0; padding-top: 24px;">
      ${escapeHtml(agent)}
    </div>`;

  return { subject, text, html: wrapEmail({ title: subject, body }) };
}

/**
 * What a security notice (SI-387) is about. Each kind is rate-limited on its
 * own, and every value in it is either the account owner's own label (a token
 * or passkey name), a client's self-reported name, or a fixed vocabulary. None
 * is ever a secret: a notice names a credential, it never carries one.
 */
export type SecurityNoticeEvent =
  | {
      kind: "api_token";
      /** The token's name, as its creator typed it. */
      tokenName: string;
      /** `read` or `read_write`. */
      scope: string;
      /** ISO time it expires; absent when it never does. */
      expiresAt?: string;
      /** The one project or org it is limited to, when it is (#323). */
      limitedTo?: string;
    }
  | { kind: "account_key" }
  | {
      kind: "oauth_app";
      /** The client's self-registered name: free text chosen by whoever registered it. */
      clientName: string;
      /** The space-separated scopes the user allowed. */
      scope: string;
      /** True when it acts as one of the user's agents rather than as the user. */
      asAgent?: boolean;
    }
  | { kind: "passkey_added"; passkeyName: string }
  | { kind: "passkey_removed"; passkeyName?: string }
  | { kind: "two_factor_off"; passkeyName?: string }
  | { kind: "recovery_codes" }
  /**
   * The owner of an org that requires SSO signed in by magic link instead
   * (SI-411 break-glass). Sent every time, outside the per-kind rate limit.
   * `refused` when the sign-in was refused because the owner has no second
   * factor to pass (SI-440): no session was made.
   */
  | { kind: "sso_break_glass"; orgSlug: string; refused?: "no_second_factor" }
  /**
   * Sent to every OTHER admin of that org when its owner signs in by
   * break-glass (SI-411), every time: the owner's mailbox alone should not be
   * the only place a break-glass sign-in is seen. Its one link is the org's
   * activity page.
   */
  | {
      kind: "sso_break_glass_admin";
      orgSlug: string;
      ownerUsername: string;
      /** The owner's break-glass sign-in was refused: no second factor (SI-440). */
      refused?: "no_second_factor";
    }
  /**
   * An org admin revoked one of the account's credentials for that org
   * (SI-439): deleted it when it was limited to the org or one of its
   * projects, or refused it on the org's projects only when it reaches more.
   * Sent every time, outside the per-kind rate limit: each one is an admin's
   * deliberate act on the account's credential.
   */
  | {
      kind: "org_credential_revoked";
      orgSlug: string;
      credentialKind: "api_token" | "agent" | "oauth_grant" | "legacy_key";
      /** The token's or agent's name, the OAuth client's self-registered name,
       * or "Legacy API key". */
      credentialName: string;
      outcome: "revoked" | "refused_for_org";
    }
  /**
   * An org admin, requiring single sign-on for the org's verified domains,
   * revoked the credentials the account had made for that org outside the
   * identity provider (SI-440). One email per account for the whole batch,
   * counting each kind (never naming one), sent every time.
   */
  | {
      kind: "org_sso_credentials_revoked";
      orgSlug: string;
      apiTokens: number;
      agents: number;
      oauthGrants: number;
      /** The legacy account key (SI-443): 0 or 1. */
      legacyKeys: number;
    };

export type SecurityNoticeKind = SecurityNoticeEvent["kind"];

/** The browser families a notice may name. Anything else reads as "Other". */
export const SECURITY_NOTICE_BROWSERS = ["Chrome", "Edge", "Firefox", "Safari", "Other"] as const;
export type SecurityNoticeBrowser = (typeof SECURITY_NOTICE_BROWSERS)[number];

export interface SecurityNoticeEmailData {
  event: SecurityNoticeEvent;
  /** ISO time the action happened. Shown in UTC. */
  occurredAt: string;
  /** Two-letter country of the request's IP, when known. Never the IP itself. */
  country?: string;
  /** Coarse browser family from the request's User-Agent, when there was one. */
  browser?: SecurityNoticeBrowser;
  /** Where this credential or setting is reviewed and revoked. */
  reviewUrl: string;
  /** The account's security page: sessions, passkeys, recovery codes. */
  securityUrl: string;
  /** How many more of the same kind happened since the last email of this kind. */
  moreCount?: number;
}

interface SecurityNoticeCopy {
  subject: string;
  lead: string;
  facts: Array<[string, string]>;
  action: string;
  more: (count: number) => string;
  /**
   * Set for a notice about someone else's action, sent to an org admin: its
   * closing lines replace the account-security ones, and it has no link to
   * the recipient's own security page.
   */
  aboutOrg?: { ifUnexpected: string; why: string };
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? `1 more ${one}` : `${count} more ${many}`;
}

/** `2026-12-22 10:04 UTC`, or the input made safe when it is not a time. */
function utcMinute(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return oneLine(iso, 40);
  return `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function utcDay(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return oneLine(iso, 40);
  return new Date(time).toISOString().slice(0, 10);
}

function tokenAccess(scope: string): string {
  if (scope === "read") return "Read only";
  if (scope === "read_write") return "Read and write";
  return oneLine(scope, 80);
}

function securityNoticeCopy(event: SecurityNoticeEvent): SecurityNoticeCopy {
  switch (event.kind) {
    case "api_token": {
      const facts: Array<[string, string]> = [
        ["Token name", oneLine(event.tokenName, 100)],
        ["Access", tokenAccess(event.scope)],
      ];
      if (event.limitedTo !== undefined) facts.push(["Limited to", oneLine(event.limitedTo, 120)]);
      facts.push(["Expires", event.expiresAt !== undefined ? utcDay(event.expiresAt) : "Never"]);
      return {
        subject: "A new API token was created on your Stratum account",
        lead: "An API token was created on your Stratum account. Anyone holding it can use Stratum as you, within its access, until it expires or is revoked.",
        facts,
        action: "Review or revoke your API tokens",
        more: (n) => plural(n, "API token was created", "API tokens were created"),
      };
    }
    case "account_key":
      return {
        subject: "Your Stratum account API key was replaced",
        lead: "A new account API key was issued for your Stratum account, and the previous one stopped working. The account key has full access and does not expire.",
        facts: [],
        action: "Review your API keys",
        more: (n) =>
          plural(n, "new account API key was issued", "new account API keys were issued"),
      };
    case "oauth_app": {
      const facts: Array<[string, string]> = [
        ["Application", oneLine(event.clientName, 100)],
        ["Access", oneLine(event.scope, 200) || "Read only"],
        ["Acts as", event.asAgent === true ? "One of your agents" : "You"],
      ];
      return {
        subject: "An application was connected to your Stratum account",
        lead: "An application or agent was allowed to use your Stratum account over OAuth (for example an MCP client). It keeps that access until you disconnect it.",
        facts,
        action: "Review connected applications",
        more: (n) => plural(n, "application was connected", "applications were connected"),
      };
    }
    case "passkey_added":
      return {
        subject: "A passkey was added to your Stratum account",
        lead: "A passkey was added to your Stratum account. It can now be used as the second factor when you sign in.",
        facts: [["Passkey name", oneLine(event.passkeyName, 64)]],
        action: "Review your passkeys",
        more: (n) => plural(n, "passkey was added", "passkeys were added"),
      };
    case "passkey_removed":
      return {
        subject: "A passkey was removed from your Stratum account",
        lead: "A passkey was removed from your Stratum account. It can no longer be used to sign in.",
        facts:
          event.passkeyName !== undefined ? [["Passkey name", oneLine(event.passkeyName, 64)]] : [],
        action: "Review your passkeys",
        more: (n) => plural(n, "passkey was removed", "passkeys were removed"),
      };
    case "two_factor_off":
      return {
        subject: "Two-factor sign-in was turned off on your Stratum account",
        lead: "The last passkey on your Stratum account was removed, so signing in no longer asks for a second factor, and your recovery codes were deleted.",
        facts:
          event.passkeyName !== undefined
            ? [["Removed passkey", oneLine(event.passkeyName, 64)]]
            : [],
        action: "Add a passkey",
        more: (n) =>
          plural(
            n,
            "time two-factor sign-in was turned off",
            "times two-factor sign-in was turned off",
          ),
      };
    case "sso_break_glass":
      if (event.refused === "no_second_factor") {
        return {
          subject: "A sign-in to your Stratum account without single sign-on was refused",
          lead: "Someone used an email link to sign in to your Stratum account, bypassing the single sign-on your organization requires. It was refused: as the organization's owner you can do this when its identity provider is down, but only with a passkey, and your account has none. If this was you, sign in through the identity provider and add a passkey. If it was not, someone may be able to read your email: secure your mailbox.",
          facts: [["Organization", oneLine(event.orgSlug, 64)]],
          action: "Add a passkey",
          more: (n) =>
            plural(
              n,
              "refused sign-in without single sign-on",
              "refused sign-ins without single sign-on",
            ),
        };
      }
      return {
        subject: "Your Stratum account signed in without single sign-on",
        lead: "Your Stratum account signed in with an email link, bypassing the single sign-on your organization requires. As the organization's owner you can do this when its identity provider is down; every such sign-in is recorded in the organization's audit log.",
        facts: [["Organization", oneLine(event.orgSlug, 64)]],
        action: "Review your sessions",
        more: (n) => plural(n, "sign-in without single sign-on", "sign-ins without single sign-on"),
      };
    case "sso_break_glass_admin":
      if (event.refused === "no_second_factor") {
        return {
          subject: "A sign-in as your organization's owner without single sign-on was refused",
          lead: "Someone used an email link to sign in as the owner of an organization you administer on Stratum, bypassing the single sign-on the organization requires. It was refused because the owner has no passkey, which that sign-in needs. The attempt is recorded in the organization's audit log.",
          facts: [
            ["Organization", oneLine(event.orgSlug, 64)],
            ["Owner", oneLine(event.ownerUsername, 64)],
          ],
          action: "Review the organization's activity",
          more: (n) =>
            plural(
              n,
              "refused sign-in without single sign-on",
              "refused sign-ins without single sign-on",
            ),
          aboutOrg: {
            ifUnexpected:
              "If you did not expect this, ask the owner whether it was them: someone may be able to read the owner's email.",
            why: "Stratum sends this email to every admin of an organization that requires single sign-on whenever a sign-in as its owner without it is tried. It cannot be turned off.",
          },
        };
      }
      return {
        subject: "Your organization's owner signed in without single sign-on",
        lead: "The owner of an organization you administer on Stratum signed in with an email link, bypassing the single sign-on the organization requires. The owner can do this when the identity provider is down; every such sign-in is recorded in the organization's audit log.",
        facts: [
          ["Organization", oneLine(event.orgSlug, 64)],
          ["Owner", oneLine(event.ownerUsername, 64)],
        ],
        action: "Review the organization's activity",
        more: (n) => plural(n, "sign-in without single sign-on", "sign-ins without single sign-on"),
        aboutOrg: {
          ifUnexpected:
            "If you did not expect this, ask the owner whether it was them, and check the organization's activity.",
          why: "Stratum sends this email to every admin of an organization that requires single sign-on whenever its owner signs in without it. It cannot be turned off.",
        },
      };
    case "org_credential_revoked": {
      const what =
        event.credentialKind === "api_token"
          ? "API token"
          : event.credentialKind === "agent"
            ? "agent"
            : event.credentialKind === "legacy_key"
              ? "legacy API key"
              : "connected application";
      const lead =
        event.outcome === "revoked"
          ? "An admin of an organization you belong to on Stratum revoked one of your credentials. It was limited to that organization, so it no longer works anywhere."
          : `An admin of an organization you belong to on Stratum stopped one of your credentials from reaching that organization's projects. It still works everywhere else, such as your personal projects and other organizations.`;
      return {
        subject:
          event.outcome === "revoked"
            ? "An organization admin revoked one of your Stratum credentials"
            : "An organization admin stopped one of your Stratum credentials",
        lead,
        facts: [
          ["Organization", oneLine(event.orgSlug, 64)],
          [what.charAt(0).toUpperCase() + what.slice(1), oneLine(event.credentialName, 100)],
          [
            "What changed",
            event.outcome === "revoked" ? "Revoked" : "Refused on the organization's projects",
          ],
        ],
        action:
          event.credentialKind === "oauth_grant"
            ? "Review connected applications"
            : event.credentialKind === "agent"
              ? "Review your agents"
              : event.credentialKind === "legacy_key"
                ? "Review your legacy API key"
                : "Review your API tokens",
        more: (n) => plural(n, "credential was revoked", "credentials were revoked"),
        aboutOrg: {
          ifUnexpected:
            "If you need this access, create a new credential and ask the organization's admins. If you think the credential was taken from you, revoke it in your settings and review your account's sessions, passkeys and tokens.",
          why: "Stratum sends this email whenever an organization admin revokes one of your credentials. It cannot be turned off.",
        },
      };
    }
    case "org_sso_credentials_revoked":
      return {
        subject: "An organization now requires single sign-on and stopped your Stratum credentials",
        lead: "An admin of an organization you belong to on Stratum required single sign-on for your email address, and revoked the credentials you had made for it outside its identity provider. Those limited to that organization no longer work anywhere; the others (account-wide API tokens, agents, connected applications, your legacy API key) no longer reach its projects but still work everywhere else, such as your personal projects and other organizations.",
        facts: [
          ["Organization", oneLine(event.orgSlug, 64)],
          ["API tokens", String(event.apiTokens)],
          ["Agents", String(event.agents)],
          ["Connected applications", String(event.oauthGrants)],
          ...(event.legacyKeys > 0
            ? [["Legacy API key", "Refused on the organization's projects"] as [string, string]]
            : []),
        ],
        action: "Review your API tokens",
        more: (n) =>
          plural(n, "batch of credentials was revoked", "batches of credentials were revoked"),
        aboutOrg: {
          ifUnexpected:
            "If you need this access, sign in through the organization's identity provider and create a new credential. If you think a credential was taken from you, revoke it in your settings and review your account's sessions, passkeys and tokens.",
          why: "Stratum sends this email whenever an organization admin revokes your credentials. It cannot be turned off.",
        },
      };
    case "recovery_codes":
      return {
        subject: "New recovery codes were generated for your Stratum account",
        lead: "A new set of recovery codes was generated for your Stratum account. The previous codes no longer work. The codes themselves are only ever shown on the page that generated them.",
        facts: [],
        action: "Review your security settings",
        more: (n) =>
          plural(
            n,
            "new set of recovery codes was generated",
            "new sets of recovery codes were generated",
          ),
      };
  }
}

/**
 * A security notice (SI-387): a credential was added to the account, or a
 * security setting was turned off. Sent to the account's own address for every
 * account. It is not one of the opt-in emails, so it has no unsubscribe link,
 * but it says where to review the account.
 *
 * It names what happened, when (UTC), and the request's country and browser
 * family when known. It never holds a token, code, secret or IP address, and
 * every value from a person or a client is flattened to one line (text and
 * subject) and escaped (HTML). The subject holds no such value at all.
 */
export function getSecurityNoticeEmail(data: SecurityNoticeEmailData): {
  subject: string;
  text: string;
  html: string;
} {
  const copy = securityNoticeCopy(data.event);
  const subject = oneLine(copy.subject, 120);
  const reviewUrl = validateUrl(data.reviewUrl).safeUrl;
  const securityUrl = validateUrl(data.securityUrl).safeUrl;

  const facts: Array<[string, string]> = [...copy.facts, ["When", utcMinute(data.occurredAt)]];
  const country =
    data.country !== undefined && /^[A-Z]{2}$/.test(data.country) && data.country !== "XX"
      ? data.country
      : undefined;
  if (country !== undefined) facts.push(["Country (from the IP address)", country]);
  const browser =
    data.browser !== undefined && SECURITY_NOTICE_BROWSERS.includes(data.browser)
      ? data.browser
      : undefined;
  if (browser !== undefined) facts.push(["Browser", browser]);

  const moreCount =
    data.moreCount !== undefined && Number.isFinite(data.moreCount)
      ? Math.max(0, Math.floor(data.moreCount))
      : 0;
  const more =
    moreCount > 0 ? `Since the last email about this, ${copy.more(moreCount)} as well.` : "";

  const ifNotYou =
    copy.aboutOrg?.ifUnexpected ??
    "If this was you, there is nothing to do. If it was not, revoke it now, then review your account's sessions, passkeys and tokens.";
  const why =
    copy.aboutOrg?.why ??
    "Stratum sends this email for every account whenever a credential is added or a security setting is turned off. It cannot be turned off.";
  // A notice about the org links only to the org's activity page.
  const securityLine = copy.aboutOrg ? "" : `\nReview your account's security: ${securityUrl}`;
  const securityLink = copy.aboutOrg
    ? ""
    : `
      <a href="${escapeHtml(securityUrl)}" style="color: #a0a0a0;">Review your account's security</a>.`;

  const text = `${copy.lead}

${facts.map(([label, value]) => `${label}: ${value}`).join("\n")}
${more ? `\n${more}\n` : ""}
${copy.action}: ${reviewUrl}

${ifNotYou}${securityLine}

${why}

--
Stratum
Your code management platform`;

  const font = "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;";
  const rows = facts
    .map(
      ([label, value]) =>
        `<tr><td style="${font} font-size: 14px; color: #a0a0a0; padding: 4px 16px 4px 0; vertical-align: top;">${escapeHtml(label)}</td><td style="${font} font-size: 14px; color: #e5e5e5; padding: 4px 0;">${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  const body = `
    <div class="text-primary" style="${font} font-size: 20px; font-weight: 600; color: #e5e5e5; padding-bottom: 16px;">
      ${escapeHtml(subject)}
    </div>
    <div class="text-secondary" style="${font} font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 16px;">
      ${escapeHtml(copy.lead)}
    </div>
    <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="padding-bottom: 16px;">${rows}</table>
    ${
      more
        ? `<div class="text-secondary" style="${font} font-size: 16px; line-height: 1.6; color: #a0a0a0; padding-bottom: 16px;">${escapeHtml(more)}</div>`
        : ""
    }
    <div style="padding-top: 8px;">
      <a href="${escapeHtml(reviewUrl)}" style="${font} display: inline-block; background: #7ca9f7; color: #0a0a0a; font-size: 16px; font-weight: 600; text-decoration: none; padding: 12px 20px; border-radius: 6px;">${escapeHtml(copy.action)}</a>
    </div>
    <div class="text-secondary" style="${font} font-size: 14px; line-height: 1.6; color: #a0a0a0; padding-top: 24px;">
      ${escapeHtml(ifNotYou)}${securityLink}
    </div>
    <div class="text-secondary" style="${font} font-size: 13px; line-height: 1.6; color: #888; padding-top: 16px;">
      ${escapeHtml(why)}
    </div>`;

  return { subject, text, html: wrapEmail({ title: subject, body }) };
}
