/**
 * SI-415: the request schema of `POST /api/workspaces/{name}/commit` in
 * `docs/api/openapi.yml` takes exactly one of three forms, as the route does.
 * The route (`src/routes/workspaces.ts`) refuses with 400:
 *
 * - `upload` beside `diff`, or beside any of `files`, `patch`, `delete`,
 *   `rename` and `mode` with an entry ("send upload alone");
 * - `diff` beside any of those with an entry ("send diff alone");
 * - `diff` without `base`;
 * - a request with no entry in any file-edit field and neither `diff` nor
 *   `upload`.
 *
 * It does not refuse an empty file-edit map or list beside a diff or an
 * upload, and it ignores the other forms' optional fields (`sha256`, `base`,
 * `parts`, `ref`) where they do not apply, so the schema accepts those too.
 *
 * No JSON Schema validator is installed, so this file evaluates the keywords
 * the schema uses itself, and fails on any keyword it does not know, so a
 * schema change cannot pass here by being skipped.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Schema = Record<string, unknown>;

/** Keywords that say nothing about whether a value is valid. */
const ANNOTATIONS = new Set(["title", "description", "format", "example", "examples"]);

/** Every keyword {@link validates} evaluates or knows to skip. */
const KNOWN = new Set([
  ...ANNOTATIONS,
  ...["type", "required", "properties", "additionalProperties", "items"],
  ...["minProperties", "minItems", "minLength", "maxLength", "pattern", "minimum", "enum"],
  ...["anyOf", "oneOf", "allOf", "not"],
]);

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeOf(value) === "object";
}

/** Whether `value` satisfies `schema`, for the keywords this spec uses. */
function validates(schema: Schema, value: unknown): boolean {
  for (const [keyword, arg] of Object.entries(schema)) {
    if (ANNOTATIONS.has(keyword)) continue;
    switch (keyword) {
      case "type": {
        const actual = typeOf(value);
        if (!(actual === arg || (arg === "number" && actual === "integer"))) return false;
        break;
      }
      case "required":
        if (isObject(value) && !(arg as string[]).every((key) => key in value)) return false;
        break;
      case "properties":
        if (isObject(value)) {
          for (const [key, sub] of Object.entries(arg as Record<string, Schema>)) {
            if (key in value && !validates(sub, value[key])) return false;
          }
        }
        break;
      case "additionalProperties":
        if (isObject(value)) {
          const known = Object.keys((schema.properties as Record<string, Schema>) ?? {});
          for (const [key, item] of Object.entries(value)) {
            if (known.includes(key)) continue;
            if (arg === false) return false;
            if (isObject(arg) && !validates(arg, item)) return false;
          }
        }
        break;
      case "items":
        if (Array.isArray(value) && !value.every((item) => validates(arg as Schema, item)))
          return false;
        break;
      case "minProperties":
        if (isObject(value) && Object.keys(value).length < (arg as number)) return false;
        break;
      case "minItems":
        if (Array.isArray(value) && value.length < (arg as number)) return false;
        break;
      case "minLength":
        if (typeof value === "string" && [...value].length < (arg as number)) return false;
        break;
      case "maxLength":
        if (typeof value === "string" && [...value].length > (arg as number)) return false;
        break;
      case "pattern":
        if (typeof value === "string" && !new RegExp(arg as string, "u").test(value)) return false;
        break;
      case "minimum":
        if (typeof value === "number" && value < (arg as number)) return false;
        break;
      case "enum":
        if (!(arg as unknown[]).includes(value)) return false;
        break;
      case "anyOf":
        if (!(arg as Schema[]).some((sub) => validates(sub, value))) return false;
        break;
      case "oneOf":
        if ((arg as Schema[]).filter((sub) => validates(sub, value)).length !== 1) return false;
        break;
      case "allOf":
        if (!(arg as Schema[]).every((sub) => validates(sub, value))) return false;
        break;
      case "not":
        if (validates(arg as Schema, value)) return false;
        break;
      default:
        throw new Error(`the test's evaluator does not know the keyword "${keyword}"`);
    }
  }
  return true;
}

const spec = parse(readFileSync(join(__dirname, "..", "docs/api/openapi.yml"), "utf8")) as {
  paths: Record<string, { post: { requestBody: { content: Record<string, { schema: Schema }> } } }>;
};
const schema =
  spec.paths["/api/workspaces/{name}/commit"]?.post.requestBody.content["application/json"]?.schema;

const projectId = "0b9f4a64-3c6e-4d1a-9a57-2b8f0c7e1d22";
const base = "a".repeat(40);
const sha256 = "b".repeat(64);
const upload = `upl_${"c".repeat(32)}`;
const diff = "diff --git a/a.txt b/a.txt\n";

/** Bodies the route accepts as far as their shape goes. */
const accepted: [string, Record<string, unknown>][] = [
  ["files", { files: { "a.txt": "x" }, message: "m" }],
  ["patch", { patch: { "a.txt": "@@ -1 +1 @@\n-a\n+b\n" }, message: "m" }],
  ["delete", { delete: ["a.txt"], message: "m" }],
  ["rename", { rename: { "a.txt": "b.txt" }, message: "m" }],
  ["mode", { mode: { "a.sh": "100755" }, message: "m" }],
  [
    "files, delete and mode together",
    { files: { "a.txt": "x" }, delete: ["b.txt"], mode: { "a.txt": "100755" }, message: "m" },
  ],
  ["an empty files map beside a delete", { files: {}, delete: ["b.txt"], message: "m" }],
  [
    "file edits with a sha256, which the route ignores there",
    { files: { "a.txt": "x" }, sha256, message: "m" },
  ],
  ["a whole diff", { diff, base, message: "m" }],
  ["a whole diff with its sha256", { diff, base, sha256, message: "m" }],
  [
    "a whole diff beside an empty files map and delete list",
    { diff, base, files: {}, delete: [], message: "m" },
  ],
  ["a diff upload", { upload, parts: 3, sha256, base, message: "m" }],
  [
    "a bundle upload with ref and no message",
    { upload, parts: 1, sha256, ref: "refs/heads/feature" },
  ],
  ["a bundle upload with no ref and no message", { upload, parts: 1, sha256 }],
  ["an upload beside an empty files map", { upload, parts: 1, sha256, files: {} }],
];

/** Bodies the route refuses with 400, and why. */
const refused: [string, Record<string, unknown>][] = [
  ["a diff beside files (send diff alone)", { diff, base, files: { "a.txt": "x" }, message: "m" }],
  [
    "a diff beside a patch (send diff alone)",
    { diff, base, patch: { "a.txt": "@@" }, message: "m" },
  ],
  ["a diff beside a delete (send diff alone)", { diff, base, delete: ["a.txt"], message: "m" }],
  [
    "a diff beside a mode (send diff alone)",
    { diff, base, mode: { "a.sh": "100755" }, message: "m" },
  ],
  ["a diff without base", { diff, message: "m" }],
  [
    "an upload beside a diff (send upload alone)",
    { upload, parts: 1, sha256, diff, base, message: "m" },
  ],
  [
    "an upload beside files (send upload alone)",
    { upload, parts: 1, sha256, files: { "a.txt": "x" } },
  ],
  [
    "an upload beside a rename (send upload alone)",
    { upload, parts: 1, sha256, rename: { "a.txt": "b.txt" } },
  ],
  ["an upload without sha256", { upload, parts: 1 }],
  [
    "files with an empty diff (the route reads any diff as a diff)",
    { files: { "a.txt": "x" }, diff: "", message: "m" },
  ],
  ["only empty file edits", { files: {}, delete: [], message: "m" }],
  ["file edits without a message", { files: { "a.txt": "x" } }],
  ["no projectId", { files: { "a.txt": "x" }, message: "m", projectId: undefined }],
];

describe("the commit request schema (SI-415)", () => {
  it("is in the spec", () => {
    expect(schema).toBeDefined();
  });

  it.each(accepted)("accepts %s", (_name, body) => {
    expect(validates(schema as Schema, { projectId, ...body })).toBe(true);
  });

  it.each(refused)("refuses %s", (_name, body) => {
    const request = JSON.parse(JSON.stringify({ projectId, ...body }));
    expect(validates(schema as Schema, request)).toBe(false);
  });

  it("matches each accepted body to exactly one form", () => {
    const forms = (schema as { oneOf: Schema[] }).oneOf;
    for (const [name, body] of accepted) {
      const matched = forms.filter((form) => validates(form, { projectId, ...body }));
      expect(
        matched.map((form) => form.title),
        name,
      ).toHaveLength(1);
    }
  });

  it("uses only keywords the test's evaluator knows", () => {
    const unknown: string[] = [];
    const walk = (node: Schema, at: string) => {
      for (const [keyword, arg] of Object.entries(node)) {
        if (!KNOWN.has(keyword)) unknown.push(`${at}.${keyword}`);
        if (keyword === "properties") {
          for (const [key, sub] of Object.entries(arg as Record<string, Schema>))
            walk(sub, `${at}.properties.${key}`);
        } else if (["anyOf", "oneOf", "allOf"].includes(keyword)) {
          for (const [i, sub] of (arg as Schema[]).entries()) walk(sub, `${at}.${keyword}[${i}]`);
        } else if (["not", "items", "additionalProperties"].includes(keyword) && isObject(arg)) {
          walk(arg, `${at}.${keyword}`);
        }
      }
    };
    walk(schema as Schema, "schema");
    expect(unknown).toEqual([]);
  });
});
