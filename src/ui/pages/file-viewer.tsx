import { Fragment } from "hono/jsx";
import type { FC } from "hono/jsx";
import { refQuery } from "../components/file-tree";
import { ProjectHeader } from "../components/project-header";
import type { FileContentResult } from "../file-content";
import { highlightCode } from "../highlight";
import { Layout } from "../layout";
import { renderMarkdown } from "../markdown";
import { MAX_RAW_FILE_BYTES, isRasterImagePath, rawFileHref } from "../raw-file";
import { BranchSwitcher } from "./branches";

const extensionToLanguage: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  go: "go",
  rs: "rust",
  md: "markdown",
  json: "json",
  css: "css",
  html: "html",
  htm: "html",
  sh: "shell",
  bash: "shell",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sql: "sql",
  graphql: "graphql",
  gql: "graphql",
  rb: "ruby",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  cpp: "cpp",
  h: "c",
  cs: "csharp",
  php: "php",
  xml: "xml",
  svg: "xml",
};

function languageFromPath(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  return extensionToLanguage[ext] ?? "plaintext";
}

interface BreadcrumbProps {
  namespace: string;
  slug: string;
  filePath: string;
  refName?: string;
}

/**
 * Only the project crumb is a link: there is no user-profile route for the
 * namespace and no directory-listing route for intermediate path segments,
 * so rendering those as links would promise navigation that doesn't exist.
 * That one link still carries `refName`, so the trip back stays on the branch
 * the reader came from.
 */
const Breadcrumb: FC<BreadcrumbProps> = ({ namespace, slug, filePath, refName }) => {
  const segments = filePath.split("/").filter((s) => s.length > 0);
  // Every crumb points back at the repo view; carrying the ref keeps the trip
  // back on the branch the reader came from.
  const repoHref = `/${namespace}/${slug}${refQuery(refName)}`;

  return (
    <div class="file-viewer-breadcrumb">
      <span>{namespace}</span>
      <span class="sep">/</span>
      <a href={repoHref}>{slug}</a>
      {segments.map((segment, i) => {
        const isLast = i === segments.length - 1;
        return (
          <Fragment key={`seg-${i}`}>
            <span class="sep">/</span>
            {isLast ? (
              <span class="file-viewer-breadcrumb-current">{segment}</span>
            ) : (
              <span>{segment}</span>
            )}
          </Fragment>
        );
      })}
    </div>
  );
};

interface FileViewerPageProps {
  project: { namespace: string; slug: string; name: string; visibility?: string };
  path: string;
  content: FileContentResult;
  canWrite?: boolean;
  user?: { id: string; email: string; username: string } | null;
  /** Branch this file was read from, or `undefined` for the default branch —
   * whose links stay bare, see `refQuery`. */
  refName?: string;
  /** The project's default branch, so the switcher can show what `refName:
   * undefined` actually means. */
  defaultBranch?: string;
  /** Branch names for the switcher. Empty hides it — the listing is best-effort
   * and its failure must not take the file view down. */
  branchNames?: string[];
}

function isMarkdownFile(path: string): boolean {
  return /\.(md|markdown|mdown|mkd)$/i.test(path);
}

/**
 * Renders one file's contents.
 *
 * Branch-aware (#181): `refName` is the branch being viewed and is threaded
 * into every generated link so navigation stays on it. It is omitted on the
 * default branch, which keeps pre-existing URLs byte-identical.
 */
export const FileViewerPage: FC<FileViewerPageProps> = ({
  project,
  path,
  content,
  canWrite,
  user,
  refName,
  defaultBranch,
  branchNames = [],
}) => {
  const { namespace, slug } = project;
  const language = languageFromPath(path);
  const fileName = path.split("/").pop() ?? path;
  const currentRef = refName ?? defaultBranch;
  // A Markdown file opens as formatted text, with its source one click away.
  const rendered = isMarkdownFile(path);
  // Switching branches re-requests THIS file on the chosen branch, so each
  // branch in the menu links back to the blob URL rather than to the repo root.
  const blobPath = path.split("/").map(encodeURIComponent).join("/");
  // The file's own bytes (SI-127): an image shows from them, and anything not
  // shown as text can be downloaded from them, unless it is over the raw
  // route's limit (a size the page doesn't know is taken as within it).
  const rawHref = rawFileHref(`/${namespace}/${slug}`, path, refName);
  const notText = content.kind === "binary" || content.kind === "oversize";
  const servable = notText && (content.bytes === undefined || content.bytes <= MAX_RAW_FILE_BYTES);
  const image = servable && isRasterImagePath(path);

  return (
    <Layout title={`${fileName} · ${project.name}`} user={user}>
      <ProjectHeader project={project} active="code" canWrite={canWrite ?? false} />
      <div class="page-header">
        <Breadcrumb namespace={namespace} slug={slug} filePath={path} refName={refName} />
        {currentRef !== undefined && (
          <BranchSwitcher
            action={`/${namespace}/${slug}/blob/${blobPath}`}
            branchNames={branchNames}
            currentRef={currentRef}
            defaultBranch={defaultBranch}
            allBranchesHref={`/${namespace}/${slug}/branches`}
          />
        )}
      </div>

      <div class="card file-viewer-content">
        {content.kind === "content" && rendered && (
          // A Markdown file reads as formatted text, as a README does; its
          // relative links resolve from the file's own directory (SI-13).
          // renderMarkdown() runs marked then sanitize-html — safe to inject
          <div
            class="markdown-body file-viewer-markdown"
            dangerouslySetInnerHTML={{
              __html: renderMarkdown(content.value, {
                links: {
                  repo: `/${namespace}/${slug}`,
                  ref: refName,
                  dir: path.split("/").slice(0, -1).join("/"),
                },
                anchors: true,
              }),
            }}
          />
        )}
        {content.kind === "content" &&
          !rendered &&
          (() => {
            // highlightCode escapes its input; the returned markup is trusted.
            const highlighted = highlightCode(content.value, language);
            return (
              <pre>
                {highlighted !== null ? (
                  <code
                    class={`highlighted language-${language}`}
                    dangerouslySetInnerHTML={{ __html: highlighted }}
                  />
                ) : (
                  <code class={`language-${language}`}>{content.value}</code>
                )}
              </pre>
            );
          })()}
        {image && (
          <div class="file-viewer-image">
            <img src={rawHref} alt={fileName} decoding="async" />
            <a href={rawHref} download={fileName}>
              Download
            </a>
          </div>
        )}
        {content.kind === "binary" && !image && servable && (
          <p class="file-viewer-message">
            Binary file — not shown.{" "}
            <a href={rawHref} download={fileName}>
              Download
            </a>
          </p>
        )}
        {content.kind === "oversize" && !image && servable && (
          <p class="file-viewer-message">
            File too large to display (&gt; 512 KB).{" "}
            <a href={rawHref} download={fileName}>
              Download
            </a>
          </p>
        )}
        {notText && !servable && (
          <p class="file-viewer-message">
            File too large to display or download here (over 10 MB).
          </p>
        )}
      </div>

      {content.kind === "content" && rendered && (
        <details class="card file-viewer-source">
          <summary>Markdown source</summary>
          <pre>
            <code class="language-markdown">{content.value}</code>
          </pre>
        </details>
      )}
    </Layout>
  );
};
