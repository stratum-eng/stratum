import type { Child, FC } from "hono/jsx";
import { StylesheetLinks } from "../stylesheet";
import { SourceFooter } from "./source-footer";

const FAVICON =
  "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%3E%3Crect%20width='32'%20height='32'%20rx='6'%20fill='%230d0d0d'/%3E%3Ctext%20x='16'%20y='23'%20font-family='monospace'%20font-size='20'%20font-weight='700'%20fill='%237ca9f7'%20text-anchor='middle'%3ES%3C/text%3E%3C/svg%3E";

interface AuthShellProps {
  /** The page's own name; " · Stratum" is appended for the document title. */
  title: string;
  /** A page script, placed after the footer so the form above it exists. */
  script?: Child;
  children?: Child;
}

/**
 * The chrome of a signed-out, single-purpose page in the email sign-in flow:
 * the wordmark bar, one centered card, and the source offer. It is what the
 * sign-in page looks like, so a magic link never lands somewhere that reads as
 * a different product. Classes live in `src/ui/css/auth.ts` (`.auth-shell*`);
 * a page puts its heading, copy and form inside, and nothing else.
 */
export const AuthShell: FC<AuthShellProps> = ({ title, script, children }) => (
  <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>{title} · Stratum</title>
      <link rel="icon" href={FAVICON} />
      <StylesheetLinks />
    </head>
    <body class="auth-shell">
      <nav class="nav">
        <a class="nav-brand" href="/">
          stratum
        </a>
      </nav>
      <main class="auth-shell-main">
        <div class="auth-shell-card">{children}</div>
      </main>
      <SourceFooter />
      {script}
    </body>
  </html>
);
