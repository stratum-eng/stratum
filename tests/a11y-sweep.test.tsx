/**
 * SI-25 and SI-12: every page passes the static accessibility audit, and every
 * table with more than two columns turns into a stacked list on a phone.
 *
 * The pages come from `tests/helpers/ui-page-sweep.tsx`; a page missing there
 * is a page these checks do not protect.
 */
import { DomUtils, parseDocument } from "htmlparser2";
import { describe, expect, it, vi } from "vitest";
import app from "../src/index";
import type { Env } from "../src/types";
import { CSS } from "../src/ui/styles";
import { auditHtml } from "./helpers/a11y-audit";
import { renderAllPages } from "./helpers/ui-page-sweep";

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
  getUser: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

const pages = renderAllPages();

function routeEnv(): Env {
  return {
    ARTIFACTS: { get: vi.fn(), create: vi.fn() },
    STATE: { get: vi.fn(async () => null), put: vi.fn(async () => undefined) },
    DB: {},
  } as unknown as Env;
}

async function renderRoute(path: string): Promise<string> {
  const res = await app.fetch(new Request(`http://localhost${path}`), routeEnv());
  expect(res.status).toBe(200);
  return res.text();
}

describe("accessibility audit (SI-25)", () => {
  it("renders every page in the sweep", () => {
    expect(pages.length).toBeGreaterThan(25);
    for (const page of pages) expect(page.html, page.name).toContain("<html");
  });

  for (const page of pages) {
    it(`${page.name}: one h1, every control labelled, no dangling references`, () => {
      expect(auditHtml(page.html)).toEqual([]);
    });
  }

  for (const path of ["/auth/login", "/auth/signup"]) {
    it(`${path}: one h1, every control labelled, no dangling references`, async () => {
      expect(auditHtml(await renderRoute(path))).toEqual([]);
    });
  }

  it("names the project in the h1 of a section page, and nowhere else when the page has a title", () => {
    const changes = pages.find((p) => p.name === "changes")?.html ?? "";
    expect(changes).toMatch(/<h1 class="project-crumb-title">.*>api<\/a><\/h1>/);
    const webhooks = pages.find((p) => p.name === "webhooks")?.html ?? "";
    expect(webhooks).toContain('<p class="project-crumb-title">');
    expect(webhooks).toContain("<h1>Webhooks</h1>");
  });

  it("renders README headings below the card's own heading, never as a second h1", () => {
    const repo = pages.find((p) => p.name === "repo")?.html ?? "";
    expect(repo).toMatch(/<h3[^>]*>api<\/h3>/);
    expect(repo.match(/<h1\b/g)).toHaveLength(1);
  });

  it("flags what it is meant to catch", () => {
    const findings = auditHtml(
      "<html><body><h1>a</h1><h1>b</h1>" +
        '<input type="search" name="q" placeholder="Search">' +
        '<label for="missing">Name</label>' +
        '<input type="hidden" name="t"><button type="submit">Go</button>' +
        '<label>Wrapped <input name="ok"></label>' +
        '<select aria-label="Pick"></select></body></html>',
    );
    expect(findings.map((f) => f.rule).sort()).toEqual([
      "control-name",
      "dangling-reference",
      "h1-count",
    ]);
  });
});

describe("target size and contrast (SI-25)", () => {
  it("draws checkboxes and radios at 20px with 2px around them: a 24px target", () => {
    expect(CSS).toContain("--control-check: 1.25rem;");
    expect(CSS).toMatch(
      /:where\(input\[type="checkbox"\], input\[type="radio"\]\) \{\s*width: var\(--control-check\); height: var\(--control-check\);\s*margin: var\(--space-0-5\);/,
    );
  });

  it("leaves no rule that shrinks a visible checkbox below that", async () => {
    const login = await renderRoute("/auth/login");
    const signup = await renderRoute("/auth/signup");
    const stylesheets = [CSS, login, signup];
    for (const css of stylesheets) {
      for (const match of css.matchAll(/([^{}]*(?:checkbox|radio)[^{}]*)\{([^}]*)\}/g)) {
        const [, selector = "", body = ""] = match;
        const width = /(?:^|[;\s])width:\s*([^;]+)/.exec(body)?.[1]?.trim();
        if (width === undefined) continue;
        // A toggle that is drawn by its label is 1px and visually hidden.
        if (width === "1px") continue;
        // A Markdown task list's boxes are disabled: read-only marks, not targets.
        if (selector.includes(".markdown-body")) continue;
        expect(width, selector.trim()).toBe("var(--control-check)");
      }
    }
  });

  it("draws the sign-up page from the shared stylesheet, with no page-local styles", async () => {
    const signup = await renderRoute("/auth/signup");
    expect(signup).not.toContain("<style");
    expect(signup).not.toContain(" style=");
    for (const rule of [".auth-shell-help {", ".auth-shell-divider {"]) {
      const body = CSS.slice(CSS.indexOf(rule)).slice(0, CSS.slice(CSS.indexOf(rule)).indexOf("}"));
      expect(body, rule).toContain("color: var(--text-muted);");
    }
  });
});

describe("tables on phones (SI-12)", () => {
  /** Tables that stay tables on a phone, each scrolling in its own box. */
  const SCROLLS_ON_PURPOSE = new Set([
    // Diffs keep their columns (DESIGN.md › Code and diffs).
    "diff-split",
  ]);

  it("stacks every table with more than two columns, with one primary cell per row", () => {
    const failures: string[] = [];
    for (const page of pages) {
      const doc = parseDocument(page.html);
      for (const table of DomUtils.getElementsByTagName("table", doc)) {
        const classes = (table.attribs.class ?? "").split(/\s+/);
        if (classes.some((c) => SCROLLS_ON_PURPOSE.has(c))) continue;
        if (DomUtils.getElementsByTagName("th", table).length <= 2) continue;
        if (!classes.includes("table-stack")) {
          failures.push(`${page.name}: <table class="${classes.join(" ")}"> does not stack`);
          continue;
        }
        for (const body of DomUtils.getElementsByTagName("tbody", table)) {
          for (const row of DomUtils.getElementsByTagName("tr", body)) {
            const primaries = DomUtils.getElementsByTagName("td", row).filter((td) =>
              (td.attribs.class ?? "").split(/\s+/).includes("cell-primary"),
            );
            if (primaries.length !== 1) {
              failures.push(`${page.name}: a row has ${primaries.length} primary cells`);
            }
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("puts the evaluator's reason on a line of its own, and aligns tall rows to the top", () => {
    const html = pages.find((p) => p.name === "change-detail")?.html ?? "";
    expect(html).toContain('<table class="table table-stack evidence-table">');
    expect(html).toContain('<td class="cell-primary">LLM review</td>');
    expect(html).toContain('data-label="Score"');
    expect(html).toContain('<td class="cell-block">The cache key ignores the base commit');
    expect(CSS).toContain(".table:has(.cell-block) td { vertical-align: top; }");
  });

  it("only labels a meta cell when it has a value to label", () => {
    const settings = pages.find((p) => p.name === "settings-with-credentials")?.html ?? "";
    expect(settings).toContain(">No expiry</td>");
    expect(settings).not.toContain('data-label="Expires">No expiry');
    expect(settings).toContain('data-label="Connected"');
  });
});
