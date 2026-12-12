import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { FileViewerPage } from "../src/ui/pages/file-viewer";

const project = { namespace: "@user", slug: "repo", name: "My Repo" };
const user = null;

describe("FileViewerPage", () => {
  it("renders breadcrumb with namespace and slug linking to repo root", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="src/index.ts"
        content={{ kind: "content", value: "export {}" }}
        user={user}
      />,
    );
    expect(html).toContain('href="/@user/repo"');
    expect(html).toContain("@user");
    expect(html).toContain("repo");
  });

  it("renders breadcrumb segments for nested path", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="src/utils/helpers.ts"
        content={{ kind: "content", value: "" }}
        user={user}
      />,
    );
    expect(html).toContain("src");
    expect(html).toContain("utils");
    expect(html).toContain("helpers.ts");
  });

  it("renders file content in pre/code with correct language class", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="src/index.ts"
        content={{ kind: "content", value: "const x = 1;" }}
        user={user}
      />,
    );
    expect(html).toContain("language-typescript");
    // Content is now server-side highlighted into token spans.
    expect(html).toContain('<span class="tok-keyword">const</span>');
    expect(html).toContain('<span class="tok-number">1</span>');
  });

  it("HTML-escapes file content — XSS test", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="evil.ts"
        content={{ kind: "content", value: "<script>alert(1)</script>" }}
        user={user}
      />,
    );
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("renders binary message without a code block, with a download link", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="dist/app.wasm"
        content={{ kind: "binary" }}
        user={user}
      />,
    );
    expect(html).toContain("Binary file");
    expect(html).toContain(
      '<a href="/@user/repo/raw/dist/app.wasm" download="app.wasm">Download</a>',
    );
    expect(html).not.toContain("<code");
  });

  it("shows an image file as itself, from the raw route on the branch being viewed (SI-127)", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="docs/arch diagram.png"
        content={{ kind: "binary" }}
        user={user}
        refName="release/2.x"
      />,
    );
    expect(html).toContain('class="file-viewer-image"');
    expect(html).toContain('src="/@user/repo/raw/docs/arch%20diagram.png?ref=release%2F2.x"');
    expect(html).toContain('alt="arch diagram.png"');
    // A Download link stays beside the image, which also covers a file named
    // like an image whose bytes are not one (the raw route sends it as a download).
    expect(html).toContain('download="arch diagram.png">Download</a>');
    expect(html).not.toContain("Binary file");
  });

  it("offers neither image nor download for a file over the raw route's limit", () => {
    for (const [path, kind] of [
      ["photo.jpg", "binary"],
      ["photo.jpg", "oversize"],
      ["big.csv", "oversize"],
    ] as const) {
      const html = renderToString(
        <FileViewerPage
          project={project}
          path={path}
          content={{ kind, bytes: 11 * 1024 * 1024 }}
          user={user}
        />,
      );
      expect(html, `${path} ${kind}`).toContain("over 10 MB");
      expect(html).not.toContain("/raw/");
    }
  });

  it("shows a large image too, which is never shown as text", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="shot.jpg"
        content={{ kind: "oversize" }}
        user={user}
      />,
    );
    expect(html).toContain('src="/@user/repo/raw/shot.jpg"');
    expect(html).not.toContain("512 KB");
  });

  it("renders oversize message without a code block, with a download link", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="big.csv"
        content={{ kind: "oversize" }}
        user={user}
      />,
    );
    expect(html).toContain("512 KB");
    expect(html).toContain('<a href="/@user/repo/raw/big.csv" download="big.csv">Download</a>');
    expect(html).not.toContain("<code");
  });

  it("uses language-plaintext for unknown extensions", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="Makefile"
        content={{ kind: "content", value: "build:" }}
        user={user}
      />,
    );
    expect(html).toContain('class="language-plaintext"');
  });

  it("maps .ts extension to typescript", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="index.ts"
        content={{ kind: "content", value: "" }}
        user={user}
      />,
    );
    expect(html).toContain("language-typescript");
  });

  it("maps .py extension to python", () => {
    const html = renderToString(
      <FileViewerPage
        project={project}
        path="main.py"
        content={{ kind: "content", value: "" }}
        user={user}
      />,
    );
    expect(html).toContain("language-python");
  });
});
