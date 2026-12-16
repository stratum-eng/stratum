import { tryGetContext } from "hono/context-storage";
import type { FC } from "hono/jsx";
import { type UsageBannerNotice, usedPercent } from "../billing/usage-banner";
import { meterTitle } from "../billing/usage-report";
import type { Env } from "../types";
import { SourceFooter } from "./components/source-footer";
import { LEGAL_PATHS, TERMS_ACCEPT_PATH, termsAcceptanceDue } from "./legal";
import { StylesheetLinks } from "./stylesheet";

/**
 * A closed union rather than a free string: the header renders exactly these
 * links, so a page cannot claim an "active" link that does not exist, and
 * adding a link means adding it here where the compiler lists every caller.
 */
export type NavItem = "new" | "settings" | "awaiting";

interface LayoutProps {
  title: string;
  user?:
    | { id: string; email: string; username: string; displayName?: string | undefined }
    | null
    | undefined;
  /** Auto-reload the page every N seconds (status polling without client JS). */
  refreshSeconds?: number;
  /**
   * Set by the page, not derived from the request path: the layout does not
   * see the URL, and a page under /new/import is still "new" to the reader.
   */
  active?: NavItem;
  /**
   * The 80% usage warning, when this account has crossed one (PRD §8).
   *
   * A prop rather than something the layout fetches: the layout is a pure
   * component with no request context, and the route that renders a page is
   * the only place that can decide whether one KV read is worth taking. Pages
   * that do not thread it simply do not warn.
   */
  usageNotice?: UsageBannerNotice | null | undefined;
  /**
   * How many changes wait on this person (SI-299), for the account menu's
   * "Awaiting you" link. A prop for the same reason as `usageNotice`: only the
   * pages that already read it (the dashboard and the list itself) pass it, so
   * no other page pays for the read. Absent, the link shows with no count.
   */
  awaitingCount?: number | undefined;
  children?: unknown;
}

/**
 * "You are near a limit", shown where a user is already looking.
 *
 * A page nobody visits warns nobody, which is why this lives in the shared
 * chrome and not on `/settings/usage` alone. It has no dismiss control on
 * purpose: dismissal is state, state without script means a cookie or a POST,
 * and the notice is true until the period rolls over anyway.
 *
 * The last sentence turns on whether limits actually BIND
 * (`enforcementBinding`), not on whether billing is configured. Through the
 * observe-only month the instance has allowances and refuses nothing, and a
 * banner promising a refusal that cannot happen teaches people to disbelieve
 * the one that eventually does.
 */
const UsageBanner: FC<{ notice: UsageBannerNotice }> = ({ notice }) => (
  // `<output>` rather than a div with role="status": it is the semantic element
  // for exactly this, which is what Biome's useSemanticElements asks for, and it
  // carries the same implicit ARIA role to a screen reader.
  <output class="usage-banner">
    <span>
      You have used {usedPercent(notice)}% of this account's monthly{" "}
      {meterTitle(notice.meter).toLowerCase()} allowance for {notice.period} (
      {notice.used.toLocaleString("en-US")} of {notice.limit.toLocaleString("en-US")}).{" "}
      {notice.enforcing
        ? "Work that needs it is refused once it runs out."
        : "Nothing is refused yet — this instance is measuring usage, not enforcing it."}
    </span>
    <a href="/settings/usage">View usage</a>
  </output>
);

/**
 * "Please read the Terms", shown to a signed-in person whose account has not
 * accepted the current version (SI-262): accounts made before the terms were
 * recorded, by a door that shows no terms, or before the terms were last
 * updated. It blocks nothing; OK posts to {@link TERMS_ACCEPT_PATH}, which
 * records the version and sends the browser back here, and the notice is gone
 * from then on.
 *
 * Read from the request rather than threaded as a prop, like the footer's
 * legal links: the version the account accepted rides on the `users` row the
 * auth middleware already loads, so this costs no query. It shows only when
 * the page is rendered for the session's own user, never for a token caller.
 */
const TermsNotice: FC<{ userId: string }> = ({ userId }) => {
  const c = tryGetContext<{ Bindings: Env }>();
  if (!c) return null;
  if (c.get("authVia") !== "session" || c.get("userId") !== userId) return null;
  if (!termsAcceptanceDue(c.env, c.get("termsVersion"))) return null;
  // Back to this page after OK, when it is one a GET can return to.
  const url = new URL(c.req.url);
  const returnTo = c.req.method === "GET" ? `${url.pathname}${url.search}` : "/";
  return (
    <section class="terms-notice" aria-label="Terms of Service">
      <p>
        {c.get("termsVersion") ? "Our Terms of Service have changed. " : ""}
        Please read the <a href={LEGAL_PATHS.terms}>Terms of Service</a>. Choosing OK records that
        you accept them.
      </p>
      <form method="post" action={TERMS_ACCEPT_PATH} class="terms-notice-form">
        <input type="hidden" name="return_to" value={returnTo} />
        <button type="submit" class="btn btn-primary btn-sm" data-ph="terms-notice-ok">
          OK
        </button>
      </form>
    </section>
  );
};

/** The page chrome shared by every server-rendered page: header nav, main column, footer, and the CSP-nonced scripts. */
export const Layout: FC<LayoutProps> = ({
  title,
  user,
  refreshSeconds,
  active,
  usageNotice,
  awaitingCount,
  children,
}) => {
  const current = (item: NavItem) => (active === item ? "page" : undefined);
  return (
    <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        {refreshSeconds !== undefined && (
          <meta http-equiv="refresh" content={String(refreshSeconds)} />
        )}
        <title>{title} · Stratum</title>
        <link
          rel="icon"
          href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%3E%3Crect%20width='32'%20height='32'%20rx='6'%20fill='%230d0d0d'/%3E%3Ctext%20x='16'%20y='23'%20font-family='monospace'%20font-size='20'%20font-weight='700'%20fill='%237ca9f7'%20text-anchor='middle'%3ES%3C/text%3E%3C/svg%3E"
        />
        <StylesheetLinks />
      </head>
      <body>
        {/*
          `data-ph` is the click identifier browser analytics reports (see
          src/analytics/web-snippet.ts). The value must be a literal written
          here — never interpolated from a project, file or user name — and
          only `[a-z][a-z0-9-]*` is accepted; anything else is dropped before
          it leaves the browser rather than trusted.
        */}
        <nav class="nav">
          <a class="nav-brand" href="/" data-ph="nav-home">
            stratum
          </a>
          {user && (
            <>
              {/*
                A checkbox, not a button: the phone menu's open/closed state
                has to live somewhere with no client script, and :checked is
                the only state CSS can read. The label is the visible button;
                on phones the input is visually hidden but kept in the tab
                order, and at wider widths both are display:none.
              */}
              <input type="checkbox" id="nav-menu" class="nav-menu-toggle" />
              <label for="nav-menu" class="nav-menu-button">
                <span class="nav-menu-open">Menu</span>
                <span class="nav-menu-close">Close</span>
              </label>
            </>
          )}
          <div class="nav-auth">
            {user ? (
              <>
                <a
                  href="/new"
                  class="nav-auth-link"
                  data-ph="nav-new-project"
                  aria-current={current("new")}
                >
                  New project
                </a>
                {/*
                  The account menu: who is signed in, and the things that belong
                  to that account, collapsed under the name so logout no longer
                  sits in the bar at link weight. A <details> disclosure rather
                  than an ARIA menu button: it opens and closes with no client
                  script (this layout has no CSP nonce to run one with, and the
                  UI works without JS), and the browser gives it keyboard
                  handling and its expanded state for free. Its items are plain
                  links and a form, so they are announced as what they are. It
                  does not close on an outside click — that needs script — but
                  every item navigates, which closes it.
                */}
                <details class="nav-user-menu">
                  <summary
                    class={
                      active === "settings" || active === "awaiting"
                        ? "nav-user nav-user-current"
                        : "nav-user"
                    }
                    data-ph="nav-user-menu"
                  >
                    <span class="nav-user-name" title={`@${user.username}`}>
                      {user.displayName ?? user.username ?? user.email}
                    </span>
                    <span class="visually-hidden"> — account menu</span>
                  </summary>
                  <div class="nav-user-panel">
                    <p class="nav-user-handle">Signed in as @{user.username}</p>
                    <a
                      href="/awaiting"
                      class="nav-auth-link"
                      data-ph="nav-awaiting"
                      aria-current={current("awaiting")}
                    >
                      Awaiting you
                      {awaitingCount !== undefined && awaitingCount > 0 && (
                        <span class="badge badge-warning badge-count">
                          {awaitingCount}
                          <span class="visually-hidden">
                            {awaitingCount === 1 ? " change" : " changes"}
                          </span>
                        </span>
                      )}
                    </a>
                    <a href="/settings#account" class="nav-auth-link" data-ph="nav-profile">
                      Profile
                    </a>
                    <a
                      href="/settings"
                      class="nav-auth-link"
                      data-ph="nav-settings"
                      aria-current={current("settings")}
                    >
                      Settings
                    </a>
                    <form method="post" action="/auth/logout" class="nav-logout-form">
                      <button type="submit" class="nav-auth-link" data-ph="nav-logout">
                        Log out
                      </button>
                    </form>
                  </div>
                </details>
              </>
            ) : (
              <a href="/auth/login" class="nav-auth-link" data-ph="nav-sign-in">
                Sign in
              </a>
            )}
          </div>
        </nav>
        <main class="main">
          {user && <TermsNotice userId={user.id} />}
          {usageNotice && <UsageBanner notice={usageNotice} />}
          {children}
        </main>
        <SourceFooter />
      </body>
    </html>
  );
};
