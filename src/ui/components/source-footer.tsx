import type { FC } from "hono/jsx";
import { STRATUM_SOURCE_URL, STRATUM_VERSION } from "../../version";

export { STRATUM_SOURCE_URL };

/**
 * The AGPL-3.0 §13 source offer, rendered in the chrome of every page Stratum
 * serves.
 *
 * §13 asks an operator running a *modified* Stratum to prominently offer that
 * version's Corresponding Source to everyone who interacts with the instance
 * over the network. "Everyone" includes a visitor who never signs in, so this
 * belongs on the standalone auth and OAuth-consent documents as much as on the
 * shared `Layout` — those pages are the only Stratum such a visitor ever sees.
 *
 * Two renderings, one set of facts. Most pages are JSX and use
 * {@link SourceFooter}; a few are built from template strings and use
 * {@link SOURCE_FOOTER_HTML}. They cannot drift on the substance — version,
 * license, license text, source URL — because both are built from the
 * constants below, and `tests/source-offer.test.tsx` asserts
 * every rendering carries all four. That suite also fails if any file in `src/`
 * grows a `</body>` without an offer, which is how the two template-string
 * pages were found in the first place.
 */
/**
 * The full SPDX identifier, not the bare "AGPL-3.0". The repository is
 * AGPL-3.0-**or-later**, and a notice naming only version 3 understates the
 * grant a reader is being given. `tests/source-offer.test.tsx` pins this to
 * package.json's `license` field so the visible notice and the manifest cannot
 * disagree.
 */
export const LICENSE_NAME = "AGPL-3.0-or-later";
export const LICENSE_URL = "https://www.gnu.org/licenses/agpl-3.0.html";

export const SourceFooter: FC = () => (
  <footer class="site-footer">
    <span>stratum v{STRATUM_VERSION}</span>
    <span class="site-footer-sep">·</span>
    <a href={LICENSE_URL} target="_blank" rel="license noopener noreferrer">
      {LICENSE_NAME}
    </a>
    <span class="site-footer-sep">·</span>
    <a href={STRATUM_SOURCE_URL} target="_blank" rel="noopener noreferrer">
      source
    </a>
  </footer>
);

/** The offer as raw HTML, styled by `.site-footer` in the shared stylesheet. */
export const SOURCE_FOOTER_HTML = `<footer class="site-footer"><span>stratum v${STRATUM_VERSION}</span><span class="site-footer-sep">·</span><a href="${LICENSE_URL}" target="_blank" rel="license noopener noreferrer">${LICENSE_NAME}</a><span class="site-footer-sep">·</span><a href="${STRATUM_SOURCE_URL}" target="_blank" rel="noopener noreferrer">source</a></footer>`;
