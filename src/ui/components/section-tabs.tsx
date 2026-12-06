import type { FC } from "hono/jsx";

export interface SectionTab {
  key: string;
  label: string;
  href: string;
}

interface SectionTabsProps {
  tabs: ReadonlyArray<SectionTab>;
  /** Names the navigation for assistive technology ("Settings sections"). */
  label: string;
}

/**
 * Underlined text tabs that never scroll out of sight (DESIGN.md "Tabs"), for
 * jump links to the sections of one page.
 *
 * Every tab is rendered twice: once in the row and once in a "More" `<details>`
 * menu. The stylesheet (`.section-tabs`) shows the whole row when it fits and,
 * on narrower screens, only the first few, revealing exactly the menu entries
 * the row hides. No script: the browser owns the menu's open state and its
 * keyboard handling. There is no current tab: these are links within one page,
 * not pages of their own.
 */
export const SectionTabs: FC<SectionTabsProps> = ({ tabs, label }) => (
  <nav class="section-tabs" aria-label={label}>
    <ul class="section-tabs-row">
      {tabs.map((tab) => (
        <li key={tab.key}>
          <a class="section-tab" href={tab.href}>
            {tab.label}
          </a>
        </li>
      ))}
    </ul>
    <details class="section-tabs-more">
      <summary class="section-tab">
        More <span class="menu-chevron" aria-hidden="true" />
      </summary>
      <ul class="menu-panel section-tabs-panel">
        {tabs.map((tab) => (
          <li key={tab.key}>
            <a class="menu-item" href={tab.href}>
              {tab.label}
            </a>
          </li>
        ))}
      </ul>
    </details>
  </nav>
);
