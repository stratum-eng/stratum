import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { ProjectHeader } from "../src/ui/components/project-header";
import { Layout } from "../src/ui/layout";
import { headingSlug, renderMarkdown, unnestLinks } from "../src/ui/markdown";
import { FileViewerPage } from "../src/ui/pages/file-viewer";
import { IssueDetailPage } from "../src/ui/pages/issues";
import { CSS } from "../src/ui/styles";

// SI-13: one sanitized renderer for every piece of Markdown, with GitHub's
// alerts and task lists, and relative links resolved against the repo.
// SI-14: the project header on a phone.

const README = { repo: "/@acme/app", dir: "" };

describe("renderMarkdown: GitHub alerts", () => {
  it.each([
    ["NOTE", "note", "Note"],
    ["TIP", "tip", "Tip"],
    ["IMPORTANT", "important", "Important"],
    ["WARNING", "warning", "Warning"],
    ["CAUTION", "caution", "Caution"],
  ])("renders > [!%s] as a titled callout", (marker, type, title) => {
    const html = renderMarkdown(`> [!${marker}]\n> Read **this** first.`);
    expect(html).toContain(`<div class="md-alert md-alert-${type}">`);
    expect(html).toContain(`<p class="md-alert-title">${title}</p>`);
    expect(html).toContain("<p>Read <strong>this</strong> first.</p>");
    expect(html).not.toContain(`[!${marker}]`);
    expect(html).not.toContain("<blockquote>");
  });

  it("accepts a lowercase marker and an alert with no body", () => {
    expect(renderMarkdown("> [!warning]")).toContain('<p class="md-alert-title">Warning</p>');
  });

  it("leaves an ordinary quote, or a marker that is not on the first line, a quote", () => {
    expect(renderMarkdown("> just a quote")).toContain("<blockquote>");
    const late = renderMarkdown("> first line\n> [!NOTE]");
    expect(late).toContain("<blockquote>");
    expect(late).not.toContain("md-alert");
  });

  it("cannot be used to smuggle other classes onto a div", () => {
    const html = renderMarkdown('<div class="md-alert evil nav-menu-toggle">x</div>');
    expect(html).toContain('<div class="md-alert">');
    expect(html).not.toContain("evil");
  });
});

describe("renderMarkdown: task lists", () => {
  it("keeps each item's state as a disabled checkbox", () => {
    const html = renderMarkdown("- [x] shipped\n- [ ] not yet");
    expect(html).toContain('<li><input type="checkbox" disabled checked /> shipped</li>');
    expect(html).toContain('<li><input type="checkbox" disabled /> not yet</li>');
  });

  it("drops any other input, and cannot be made interactive", () => {
    const html = renderMarkdown(
      '<input type="text" name="q" value="x"><input type="checkbox" name="c" onclick="alert(1)">',
    );
    expect(html).not.toContain('type="text"');
    expect(html).not.toContain("name=");
    expect(html).not.toContain("onclick");
    expect(html.trim()).toBe('<p><input type="checkbox" disabled /></p>');
  });
});

describe("renderMarkdown: relative links (README)", () => {
  it("opens a file on the blob route and keeps absolute URLs as written", () => {
    const html = renderMarkdown(
      "[roadmap](ROADMAP.md) [api](docs/api/errors.md) [site](https://example.com/x) [mail](mailto:a@b.co)",
      { links: README },
    );
    expect(html).toContain('<a href="/@acme/app/blob/ROADMAP.md">roadmap</a>');
    expect(html).toContain('<a href="/@acme/app/blob/docs/api/errors.md">api</a>');
    expect(html).toContain(
      '<a href="https://example.com/x" rel="noopener noreferrer" target="_blank">site</a>',
    );
    expect(html).toContain('<a href="mailto:a@b.co">mail</a>');
  });

  it("carries the branch being browsed", () => {
    const html = renderMarkdown("[x](docs/x.md)", { links: { ...README, ref: "release/2.x" } });
    expect(html).toContain('href="/@acme/app/blob/docs/x.md?ref=release%2F2.x"');
  });

  it("resolves ./, ../ and /path from the file's own directory, never above the root", () => {
    const ctx = { repo: "/@acme/app", dir: "docs/guide" };
    const html = renderMarkdown(
      "[a](./a.md) [b](../b.md) [c](/c.md) [d](../../../../d.md) [e](sub/my%20file.md)",
      { links: ctx },
    );
    expect(html).toContain('href="/@acme/app/blob/docs/guide/a.md"');
    expect(html).toContain('href="/@acme/app/blob/docs/b.md"');
    expect(html).toContain('href="/@acme/app/blob/c.md"');
    expect(html).toContain('href="/@acme/app/blob/d.md"');
    expect(html).toContain('href="/@acme/app/blob/docs/guide/sub/my%20file.md"');
  });

  it("points a heading link in another Markdown file at its prefixed anchor", () => {
    const html = renderMarkdown("[npm](ROADMAP.md#Publish-to-npm) [line](src/a.ts#L10)", {
      links: README,
    });
    expect(html).toContain('href="/@acme/app/blob/ROADMAP.md#md-publish-to-npm"');
    expect(html).toContain('href="/@acme/app/blob/src/a.ts#L10"');
  });

  it("opens a directory's README, or the file tree when it has none", () => {
    const files = new Set(["cli/README.md", "cli/src/index.ts", "website/astro.config.mjs"]);
    const html = renderMarkdown("[cli](cli) [site](website/) [root](./)", {
      links: { ...README, files },
    });
    expect(html).toContain('<a href="/@acme/app/blob/cli/README.md">cli</a>');
    expect(html).toContain('<a href="/@acme/app">site</a>');
    expect(html).toContain('<a href="/@acme/app">root</a>');
  });

  it("shows a repo raster image from the raw route, and links any other repo image to its file (SI-127)", () => {
    const html = renderMarkdown(
      '![Architecture](docs/arch.png) ![](img/logo.svg) <img src="x.png" width="120"> ![Shot](<../shots/a b.JPG> "Home")',
      {
        links: README,
      },
    );
    expect(html).toContain(
      '<img src="/@acme/app/raw/docs/arch.png" alt="Architecture" loading="lazy" decoding="async" />',
    );
    expect(html).toContain(
      '<img src="/@acme/app/raw/x.png" alt="" width="120" loading="lazy" decoding="async" />',
    );
    expect(html).toContain(
      '<img src="/@acme/app/raw/shots/a%20b.JPG" alt="Shot" title="Home" loading="lazy" decoding="async" />',
    );
    // An SVG is never served inline, so it stays a link to its file page.
    expect(html).toContain('<a href="/@acme/app/blob/img/logo.svg">logo.svg</a>');
    expect(html).not.toContain("raw/img/logo.svg");
  });

  it("serves a repo image from the branch being browsed", () => {
    const html = renderMarkdown("![Logo](logo.png)", {
      links: { ...README, ref: "release/2.x" },
    });
    expect(html).toContain('src="/@acme/app/raw/logo.png?ref=release%2F2.x"');
  });

  it("leaves an image hosted elsewhere as written", () => {
    const html = renderMarkdown("![Badge](https://img.example/b.png)", { links: README });
    expect(html).toContain('<img src="https://img.example/b.png" alt="Badge" />');
  });

  it("keeps a badge's own link when its image is in the repo, with no nested link", () => {
    const html = renderMarkdown(
      "[![CI](badges/ci.svg)](https://ci.example/run) [![Logo](logo.png)](https://example.com)",
      {
        links: README,
      },
    );
    // A repo SVG inside a link is the link's text: a nested link would lose the outer one.
    expect(html).toContain(
      '<a href="https://ci.example/run" rel="noopener noreferrer" target="_blank">CI</a>',
    );
    expect(html).not.toContain("badges/ci.svg");
    // A repo raster image inside a link shows as itself, inside the outer link.
    expect(html).toContain(
      '<a href="https://example.com" rel="noopener noreferrer" target="_blank"><img src="/@acme/app/raw/logo.png" alt="Logo" loading="lazy" decoding="async" /></a>',
    );
  });

  it("points a heading link at the repo root to the README's prefixed anchor", () => {
    const html = renderMarkdown("[go](./#Quick-Start)", { links: README });
    expect(html).toContain('<a href="/@acme/app#md-quick-start">go</a>');
  });

  it("still never lets a javascript: destination through", () => {
    const html = renderMarkdown("[x](javascript:alert(1)) [y](JaVaScRiPt:alert(1))", {
      links: README,
    });
    expect(html).not.toMatch(/javascript:/i);
  });
});

describe("renderMarkdown: heading anchors", () => {
  it("gives headings prefixed, de-duplicated ids and rewrites #links to them", () => {
    const html = renderMarkdown(
      "## Quick start\n## Quick start\n\n[go](#quick-start) [again](#Quick-Start-1)",
      {
        links: README,
        anchors: true,
      },
    );
    expect(html).toContain('<h2 id="md-quick-start">Quick start</h2>');
    expect(html).toContain('<h2 id="md-quick-start-1">Quick start</h2>');
    expect(html).toContain('<a href="#md-quick-start">go</a>');
    expect(html).toContain('<a href="#md-quick-start-1">again</a>');
  });

  it("never gives two headings one id, even when a heading looks like a suffix", () => {
    const html = renderMarkdown("## Setup\n## Setup\n## Setup-1\n## Setup", { anchors: true });
    const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(["md-setup", "md-setup-1", "md-setup-1-1", "md-setup-2"]);
  });

  it("adds no ids unless asked, so two comments on a page cannot repeat one", () => {
    expect(renderMarkdown("## Quick start")).toBe("<h2>Quick start</h2>\n");
  });

  it("keeps only the renderer's own ids", () => {
    const html = renderMarkdown('<h2 id="nav-menu">x</h2><h3 id="md-ok">y</h3>');
    expect(html).toContain("<h2>x</h2>");
    expect(html).toContain('<h3 id="md-ok">y</h3>');
  });

  it("scopes ids and #links to one text, so several texts on a page keep theirs (SI-126)", () => {
    const body = renderMarkdown("## Setup\n\n[see](#setup)", { anchorScope: "issue" });
    const comment = renderMarkdown("## Setup\n\n[see](#setup)", { anchorScope: "icm_1" });
    expect(body).toContain('<h2 id="md-issue-setup">Setup</h2>');
    expect(body).toContain('<a href="#md-issue-setup">see</a>');
    expect(comment).toContain('<h2 id="md-icm_1-setup">Setup</h2>');
    expect(comment).toContain('<a href="#md-icm_1-setup">see</a>');
  });

  it("lets scoped text keep only ids under its own scope", () => {
    const html = renderMarkdown(
      '<h2 id="md-issue-setup">x</h2><h3 id="md-other-y">y</h3><h4 id="nav-menu">z</h4>',
      { anchorScope: "icm_2" },
    );
    expect(html).toContain("<h2>x</h2>");
    expect(html).toContain("<h3>y</h3>");
    expect(html).toContain("<h4>z</h4>");
  });

  it("drops anything but letters, digits, _ and - from a scope", () => {
    const html = renderMarkdown("## A", { anchorScope: 'a"b c<d>' });
    expect(html).toContain('<h2 id="md-abcd-a">A</h2>');
  });

  it("keeps anchors on when a scope sanitizes to nothing", () => {
    const html = renderMarkdown("## A\n\n[a](#a)", { anchorScope: "!!!" });
    expect(html).toContain('<h2 id="md-a">A</h2>');
    expect(html).toContain('<a href="#md-a">a</a>');
  });

  it("slugs like GitHub", () => {
    expect(headingSlug("Hello, World! `x`")).toBe("hello-world-x");
    expect(headingSlug("Why Stratum?")).toBe("why-stratum");
    expect(headingSlug("Ünïcode café")).toBe("ünïcode-café");
  });
});

describe("renderMarkdown: text written on the site", () => {
  it("resolves bare relative links from the repo root but leaves site paths alone", () => {
    const html = renderMarkdown("[guide](docs/guide.md) [change](/changes/chg_1) [top](#x)", {
      links: { repo: "/@acme/app" },
    });
    expect(html).toContain('href="/@acme/app/blob/docs/guide.md"');
    expect(html).toContain('href="/changes/chg_1"');
    expect(html).toContain('href="#x"');
  });
});

// SI-49: an image from another site in a description or comment made every
// viewer's browser fetch it, telling that site who looked (a tracking pixel).
describe("renderMarkdown: images from other sites in text written on the site", () => {
  it("links one instead of loading it, with or without repo context", () => {
    for (const options of [{}, { links: { repo: "/@acme/app" } }, { headingOffset: 2 }]) {
      const html = renderMarkdown("![Screenshot](https://tracker.example/p.png)", options);
      expect(html).not.toContain("<img");
      expect(html).toContain(
        '<a href="https://tracker.example/p.png" rel="noopener noreferrer" target="_blank">Screenshot</a>',
      );
    }
  });

  it("names the site when there is no alt text, and catches raw HTML images too", () => {
    const html = renderMarkdown('![](https://a.example/x.gif) <img src="//b.example/y.png">');
    expect(html).not.toContain("<img");
    expect(html).toContain(">Image from a.example</a>");
    expect(html).toContain('href="//b.example/y.png"');
    expect(html).toContain(">Image from b.example</a>");
  });

  it("keeps a badge's own link, with no image and no nested link", () => {
    const html = renderMarkdown("[![CI](https://ci.example/badge.svg)](https://ci.example/run)");
    expect(html).not.toContain("<img");
    expect(html).toContain(
      '<a href="https://ci.example/run" rel="noopener noreferrer" target="_blank">CI</a>',
    );
    expect(html.match(/<a /g)).toHaveLength(1);
  });

  it("keeps a raw HTML badge's own link, with the image's words inside it (SI-156)", () => {
    const html = renderMarkdown(
      '<a href="https://ci.example/run"><img src="https://ci.example/badge.svg" alt="CI"></a>',
    );
    expect(html).not.toContain("<img");
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain(
      '<a href="https://ci.example/run" rel="noopener noreferrer" target="_blank">CI</a>',
    );
  });

  it("leaves links that are not nested as they are", () => {
    expect(unnestLinks('<a href="/a">a</a> and <a href="/b">b</a>')).toBe(
      '<a href="/a">a</a> and <a href="/b">b</a>',
    );
    expect(unnestLinks('<a href="/a">x <a href="/b">y</a> z</a>')).toBe('<a href="/a">x y z</a>');
  });

  it("still shows images stored in the repo, and drops a script-scheme source", () => {
    const html = renderMarkdown('![Arch](docs/arch.png) <img src="javascript:alert(1)">', {
      links: { repo: "/@acme/app" },
    });
    expect(html).toContain('<img src="/@acme/app/raw/docs/arch.png" alt="Arch"');
    expect(html).not.toContain("javascript:");
  });

  it("shows them in a repo file, and when asked to", () => {
    expect(renderMarkdown("![B](https://img.example/b.png)", { links: README })).toContain(
      '<img src="https://img.example/b.png" alt="B" />',
    );
    expect(renderMarkdown("![B](https://img.example/b.png)", { externalImages: "show" })).toContain(
      '<img src="https://img.example/b.png" alt="B" />',
    );
  });
});

const project = { name: "app", namespace: "@acme", slug: "app" };

describe("IssueDetailPage renders Markdown (SI-13)", () => {
  const html = renderToString(
    <IssueDetailPage
      project={project}
      issue={{
        id: "iss_1",
        project: "app",
        number: 4,
        title: "Promote fails",
        body: "Run `npm test` first.\n\n```sh\nnpm ci\n```\n\n**Fix:** see [deploy](docs/deploy.md).",
        status: "open",
        authorType: "user",
        authorId: "u1",
        createdAt: "2026-11-12T10:00:00.000Z",
        updatedAt: "2026-11-12T10:00:00.000Z",
      }}
      labels={[]}
      comments={[
        {
          id: "c1",
          issueId: "iss_1",
          authorType: "agent",
          authorId: "a1",
          body: "- [x] reproduced\n\n# Heading",
          createdAt: "2026-11-13T10:00:00.000Z",
        },
      ]}
      commentPage={0}
      commentsHasNext={false}
      authors={{ u1: "@jordan", a1: "@bot" }}
      canWrite={false}
    />,
  );

  it("shows formatted text, not raw syntax in a <pre>", () => {
    expect(html).not.toContain("issue-body-text");
    expect(html).toContain("<code>npm test</code>");
    expect(html).toContain('<pre><code class="language-sh">npm ci\n</code></pre>');
    expect(html).toContain("<strong>Fix:</strong>");
    expect(html).not.toContain("**Fix:**");
  });

  it("gives the body and each comment their own heading anchors (SI-126)", () => {
    const page = renderToString(
      <IssueDetailPage
        project={project}
        issue={{
          id: "iss_2",
          project: "app",
          number: 5,
          title: "Anchors",
          body: "## Plan\n\nSee [the plan](#plan).",
          status: "open",
          authorType: "user",
          authorId: "u1",
          createdAt: "2026-11-12T10:00:00.000Z",
          updatedAt: "2026-11-12T10:00:00.000Z",
        }}
        labels={[]}
        comments={[
          {
            id: "icm_a",
            issueId: "iss_2",
            authorType: "user",
            authorId: "u1",
            body: "# Plan\n\n[mine](#plan)",
            createdAt: "2026-11-13T10:00:00.000Z",
          },
          {
            id: "icm_b",
            issueId: "iss_2",
            authorType: "user",
            authorId: "u1",
            body: "# Plan",
            createdAt: "2026-11-13T11:00:00.000Z",
          },
        ]}
        commentPage={0}
        commentsHasNext={false}
        authors={{ u1: "@jordan" }}
        canWrite={false}
      />,
    );
    expect(page).toContain('id="md-issue-plan"');
    expect(page).toContain('<a href="#md-issue-plan">the plan</a>');
    expect(page).toContain('id="md-icm_a-plan"');
    expect(page).toContain('<a href="#md-icm_a-plan">mine</a>');
    expect(page).toContain('id="md-icm_b-plan"');
    const ids = [...page.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("opens relative links in the project's files", () => {
    expect(html).toContain('<a href="/@acme/app/blob/docs/deploy.md">deploy</a>');
  });

  it("renders comments the same way, under the page's own headings", () => {
    expect(html).toContain('<input type="checkbox" disabled checked /> reproduced');
    expect(html).toContain('<h3 id="md-c1-heading">Heading</h3>');
    expect(html).not.toMatch(/<h1[^>]*>Heading/);
  });

  it("dates the issue and its comments with the shared formatter", () => {
    expect(html).toContain(
      '<time datetime="2026-11-12T10:00:00.000Z" title="Nov 12, 2026, 10:00 UTC">',
    );
    expect(html).not.toMatch(/\d{1,2}\/\d{1,2}\/\d{4}/);
  });
});

describe("FileViewerPage renders Markdown files", () => {
  const html = renderToString(
    <FileViewerPage
      project={project}
      path="docs/guide/start.md"
      content={{ kind: "content", value: "# Start\n\nSee [the API](../api.md#Auth)." }}
      refName="dev"
      defaultBranch="main"
    />,
  );

  it("shows the rendered text, links resolved from the file's directory", () => {
    expect(html).toContain('<h1 id="md-start">Start</h1>');
    expect(html).toContain('href="/@acme/app/blob/docs/api.md?ref=dev#md-auth"');
  });

  it("keeps the source one disclosure away", () => {
    expect(html).toContain(
      '<details class="card file-viewer-source"><summary>Markdown source</summary>',
    );
    expect(html).toContain("# Start");
  });

  it("leaves other files alone", () => {
    const code = renderToString(
      <FileViewerPage
        project={project}
        path="src/a.ts"
        content={{ kind: "content", value: "x" }}
      />,
    );
    expect(code).not.toContain("file-viewer-source");
    expect(code).not.toContain("markdown-body");
  });
});

describe("ProjectHeader on a phone (SI-14)", () => {
  const header = (active: Parameters<typeof ProjectHeader>[0]["active"], canWrite = true) =>
    renderToString(<ProjectHeader project={project} active={active} canWrite={canWrite} />);

  it("keeps the first four tabs and puts the rest under More", () => {
    const html = header("code");
    for (const tab of ["code", "changes", "issues", "activity"]) {
      expect(html).toMatch(new RegExp(`class="project-tab[^"]*" data-ph="project-tab-${tab}"`));
      expect(html).not.toMatch(new RegExp(`project-tab-overflow" data-ph="project-tab-${tab}"`));
    }
    expect(html).toContain('<details class="menu project-tabs-more">');
    expect(html).toContain('<summary class="project-tab project-tabs-more-summary">More');
    for (const tab of ["branches", "tags", "deployments", "settings"]) {
      expect(html).toContain(`<a class="menu-item" href="/@acme/app/${tab}">`);
    }
  });

  it("shows an active tab from the overflow in the fourth place", () => {
    const html = header("deployments");
    expect(html).toContain(
      'class="project-tab project-tab-active" data-ph="project-tab-deployments" aria-current="page"',
    );
    expect(html).toContain(
      'class="project-tab project-tab-overflow" data-ph="project-tab-activity"',
    );
    expect(html).toContain('<a class="menu-item" href="/@acme/app/activity">Activity</a>');
    expect(html).not.toContain('<a class="menu-item" href="/@acme/app/deployments">');
  });

  it("hides the menu above 640px and the overflow below it, with no hidden scroller", () => {
    expect(CSS).toMatch(/\.project-tabs \.project-tabs-more \{ display: none; \}/);
    expect(CSS).toMatch(/\.project-tab-overflow \{ display: none; \}/);
    expect(CSS).not.toMatch(/\.project-tabs::-webkit-scrollbar/);
    expect(CSS).toMatch(/\.project-tab \{ min-height: var\(--control-h-touch\)/);
  });

  it("moves the fourth tab into More below 390px, keeping the active tab", () => {
    const html = header("activity");
    // Activity is active, so on the narrowest phones Issues makes way for it.
    expect(html).toContain(
      'class="project-tab project-tab-overflow-narrow" data-ph="project-tab-issues"',
    );
    expect(html).toContain(
      '<li class="menu-item-narrow"><a class="menu-item" href="/@acme/app/issues">Issues</a></li>',
    );
    expect(html).toContain('class="project-tab project-tab-active" data-ph="project-tab-activity"');
    expect(CSS).toMatch(
      /@media \(max-width: 389px\) \{\s*\.project-tab-overflow-narrow \{ display: none; \}\s*\.project-tabs-more \.menu-item-narrow \{ display: list-item; \}/,
    );
    expect(CSS).toMatch(/\.project-tabs-more \.menu-item-narrow \{ display: none; \}/);
  });

  it("keeps the menu glyph visible in forced-colors mode", () => {
    expect(CSS).toMatch(
      /@media \(forced-colors: active\) \{\s*\.nav-menu-button,\s*\.nav-menu-button::before,\s*\.nav-menu-button::after \{ forced-color-adjust: none; \}/,
    );
  });

  it("makes the phone menu toggle a 44px icon button named Menu", () => {
    const html = renderToString(
      <Layout title="x" user={{ id: "u", email: "u@x.co", username: "u" }}>
        <p>x</p>
      </Layout>,
    );
    // The words stay as the button's accessible name; the lines are drawn in CSS.
    expect(html).toMatch(
      /<label for="nav-menu" class="nav-menu-button"><span class="nav-menu-open">[Mm]enu<\/span>/,
    );
    expect(CSS).toMatch(/\.nav-menu-open,\s*\.nav-menu-close \{\s*position: absolute;/);
    expect(CSS).toMatch(/\.nav-menu-button::before \{ transform: translateY\(-6px\); \}/);
    expect(CSS).toMatch(/width: var\(--control-h-touch\);\s*height: var\(--control-h-touch\);/);
    expect(CSS).toMatch(
      /@media \(hover: hover\) \{\s*\.nav-menu-button:hover \{ background-color:/,
    );
  });
});
