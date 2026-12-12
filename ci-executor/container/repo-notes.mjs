#!/usr/bin/env node
// A map of a repository at one commit, for the agent reviewer (SI-105).
//
//   repo-notes.mjs <ref>      prints Markdown on stdout
//
// Deterministic: the same commit always gives the same bytes. That is the
// point. The reviewer's prompt starts with this map, so every review of a
// change against the same base starts with the same text, and the model
// provider can serve it from its prompt cache instead of charging for it as
// fresh input each time. It is rebuilt from the base commit on every job, so
// it changes when the default branch does and never goes stale.
//
// It is a map, not documentation: the directories, how many files each holds,
// the files contributors are told to read, and for each source file the first
// line of its leading doc comment. The reviewer is told to trust it for
// structure only and to read the code for anything it reports.
//
// It reads the repository through git alone and runs nothing from it.
import { spawnSync } from "node:child_process";

const MAX_OUTPUT_CHARS = 40_000;
const MAX_SUMMARIZED_FILES = 600;
const MAX_HEAD_BYTES = 4_096;
const SOURCE = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|sql)$/;
const GUIDES = [
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  "README.md",
  "docs/design/DESIGN.md",
  ".stratum/review.md",
];
const SKIP = /(^|\/)(node_modules|dist|build|vendor|\.git)\/|(^|\/)package-lock\.json$|\.min\.js$|(^|\/)generated\//;

function git(args, input) {
  const result = spawnSync("git", args, {
    input,
    maxBuffer: 256 * 1024 * 1024,
    encoding: input === undefined ? "utf8" : "buffer",
  });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed`);
  return result.stdout;
}

/** The first line of a file's leading comment, if it opens with one. */
export function leadingSummary(text) {
  const lines = text.split("\n").slice(0, 40);
  let i = 0;
  while (i < lines.length && (lines[i].startsWith("#!") || lines[i].trim() === "")) i++;
  const first = lines[i]?.trim() ?? "";
  let candidate = "";
  if (first.startsWith("/**") || first.startsWith("/*")) {
    candidate = first.replace(/^\/\*\*?/, "").replace(/\*\/$/, "").trim();
    for (let j = i + 1; candidate === "" && j < lines.length; j++) {
      const line = lines[j].trim();
      if (line.startsWith("*/")) break;
      candidate = line.replace(/^\*\s?/, "").trim();
    }
  } else if (first.startsWith("//") || first.startsWith("#") || first.startsWith("--")) {
    candidate = first.replace(/^(\/\/|#|--)\s?/, "").trim();
  } else if (first.startsWith('"""')) {
    candidate = first.replace(/^"""/, "").replace(/"""$/, "").trim();
  }
  return candidate.replace(/\s+/g, " ").slice(0, 160);
}

/** Read many blobs at once: `git cat-file --batch`, each cut to its first bytes. */
function heads(ref, paths) {
  if (paths.length === 0) return new Map();
  const out = git(["cat-file", "--batch"], Buffer.from(paths.map((p) => `${ref}:${p}\n`).join("")));
  const result = new Map();
  let at = 0;
  for (const path of paths) {
    const newline = out.indexOf(10, at);
    if (newline < 0) break;
    const header = out.subarray(at, newline).toString("utf8");
    at = newline + 1;
    const size = Number(header.split(" ")[2]);
    if (!Number.isFinite(size)) continue;
    result.set(path, out.subarray(at, at + Math.min(size, MAX_HEAD_BYTES)).toString("utf8"));
    at += size + 1;
  }
  return result;
}

export function buildNotes(ref) {
  const files = git(["ls-tree", "-r", "--name-only", ref])
    .split("\n")
    .filter((path) => path !== "" && !SKIP.test(path))
    .sort();
  const lines = ["# Repository map", ""];

  const byDir = new Map();
  for (const path of files) {
    const parts = path.split("/");
    const dir = parts.length === 1 ? "." : parts.length === 2 ? parts[0] : `${parts[0]}/${parts[1]}`;
    byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
  }
  lines.push("## Directories (files in each)", "");
  for (const [dir, count] of [...byDir.entries()].sort()) lines.push(`- ${dir}/ (${count})`);

  const guides = GUIDES.filter((path) => files.includes(path));
  if (guides.length > 0) {
    lines.push("", "## Read first", "", ...guides.map((path) => `- ${path}`));
  }

  // Tests are left out of the summaries: they are many, and their names say enough.
  const sources = files
    .filter((path) => SOURCE.test(path) && !/(^|\/)tests?\/|\.(test|spec)\./.test(path))
    .slice(0, MAX_SUMMARIZED_FILES);
  const texts = heads(ref, sources);
  lines.push("", "## Source files", "");
  for (const path of sources) {
    const summary = leadingSummary(texts.get(path) ?? "");
    lines.push(summary === "" ? `- ${path}` : `- ${path}: ${summary}`);
  }

  let text = `${lines.join("\n")}\n`;
  if (text.length > MAX_OUTPUT_CHARS) {
    text = `${text.slice(0, text.lastIndexOf("\n", MAX_OUTPUT_CHARS))}\n- … (map cut at ${MAX_OUTPUT_CHARS} characters)\n`;
  }
  return text;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop());
if (isMain) {
  const ref = process.argv[2];
  if (!ref) {
    process.stderr.write("usage: repo-notes.mjs <ref>\n");
    process.exit(2);
  }
  process.stdout.write(buildNotes(ref));
}
