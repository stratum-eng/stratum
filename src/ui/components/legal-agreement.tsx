import type { FC } from "hono/jsx";
import { LEGAL_PATHS } from "../legal";

/**
 * The line under a sign-up form that names the Terms and Privacy Policy
 * (SI-261). A page renders it only while the legal pages are switched on, so
 * it never links to a page that answers 404.
 */
export const LegalAgreement: FC = () => (
  <p class="auth-shell-alt">
    By signing up you agree to the <a href={LEGAL_PATHS.terms}>Terms</a> and{" "}
    <a href={LEGAL_PATHS.privacy}>Privacy Policy</a>.
  </p>
);
