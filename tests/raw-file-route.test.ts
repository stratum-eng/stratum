import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { readFileBytesNative } from "../src/storage/artifacts-reads";
import { resolveBranchRef } from "../src/storage/git-ops";
import type { Env, ProjectEntry } from "../src/types";
import {
  MAX_RAW_FILE_BYTES,
  RAW_FILE_CSP,
  etagMatches,
  isRasterImagePath,
  rawFileEtag,
  rawFileHeaders,
} from "../src/ui/raw-file";
import { err } from "../src/utils/result";

// The raw file route (SI-127): a repository file's bytes, served from the app's
// origin so that a README image can show, and so that nothing in a repo can
// ever run there. The repo read is mocked at the storage boundary.

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "mock-token" })),
    resolveBranchRef: vi.fn(
      async (_remote: string, _token: string, _logger: unknown, name: string) => ({
        success: true,
        data: { name, oid: "b".repeat(40) },
      }),
    ),
  };
});

vi.mock("../src/storage/artifacts-reads", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/artifacts-reads")>();
  return { ...actual, readFileBytesNative: vi.fn() };
});

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
  getUser: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const HTML = new TextEncoder().encode("<html><script>alert(document.cookie)</script></html>");
const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);

function makeKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace;
}

function makeEnv(): Env {
  return { ARTIFACTS: {} as Env["ARTIFACTS"], STATE: makeKV(), DB: {} as D1Database } as Env;
}

async function seedProject(env: Env, overrides: Partial<ProjectEntry> = {}): Promise<void> {
  const project: ProjectEntry = {
    id: "proj_1",
    name: "repo",
    slug: "repo",
    namespace: "@owner",
    ownerId: "user_test",
    ownerType: "user",
    remote: "https://acct.artifacts.cloudflare.net/git/@owner/repo.git",
    createdAt: new Date().toISOString(),
    visibility: "public",
    ...overrides,
  };
  await env.STATE.put(`project:${project.namespace}:${project.slug}`, JSON.stringify(project));
}

function serves(data: Uint8Array) {
  vi.mocked(readFileBytesNative).mockResolvedValue({
    success: true,
    data: { kind: "bytes", data },
  });
}

async function get(env: Env, path: string, headers?: HeadersInit): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`, { headers }), env);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("UI GET /:namespace/:slug/raw/*", () => {
  it("serves a repo image as its image type, with nothing in it able to run", async () => {
    const env = makeEnv();
    await seedProject(env);
    serves(PNG);

    const res = await get(env, "/@owner/repo/raw/docs/logo.png");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    // The app's own page policy is replaced, not added to.
    expect(res.headers.get("Content-Security-Policy")).toBe(RAW_FILE_CSP);
    // Stored, but revalidated on every use, so the access check always runs.
    expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(res.headers.get("ETag")).toBe(await rawFileEtag(PNG));
    expect(res.headers.get("Content-Disposition")).toBeNull();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect(vi.mocked(readFileBytesNative)).toHaveBeenCalledWith(
      env.ARTIFACTS,
      expect.any(String),
      "docs/logo.png",
      expect.anything(),
      "main",
      MAX_RAW_FILE_BYTES,
    );
  });

  it("answers 304 when a public file hasn't changed, after the access check", async () => {
    const env = makeEnv();
    await seedProject(env);
    serves(PNG);
    const etag = await rawFileEtag(PNG);

    const unchanged = await get(env, "/@owner/repo/raw/docs/logo.png", { "If-None-Match": etag });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("ETag")).toBe(etag);
    expect(unchanged.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect((await unchanged.arrayBuffer()).byteLength).toBe(0);

    const changed = await get(env, "/@owner/repo/raw/docs/logo.png", {
      "If-None-Match": '"stale"',
    });
    expect(changed.status).toBe(200);
    expect(new Uint8Array(await changed.arrayBuffer())).toEqual(PNG);
  });

  it("revalidating a file of a project made private is refused, not answered 304", async () => {
    const env = makeEnv();
    await seedProject(env, { visibility: "private" });
    serves(PNG);

    const res = await get(env, "/@owner/repo/raw/docs/logo.png", {
      "If-None-Match": await rawFileEtag(PNG),
    });

    expect(res.status).toBe(404);
    expect(vi.mocked(readFileBytesNative)).not.toHaveBeenCalled();
  });

  it("reads a name with a space, as the Markdown renderer encodes it", async () => {
    const env = makeEnv();
    await seedProject(env);
    serves(PNG);

    expect((await get(env, "/@owner/repo/raw/shots/a%20b.JPG")).status).toBe(200);
    expect(vi.mocked(readFileBytesNative).mock.calls[0]?.[2]).toBe("shots/a b.JPG");
  });

  it("reads a name with a reserved character, which the path keeps encoded", async () => {
    const env = makeEnv();
    await seedProject(env);
    serves(PNG);

    expect((await get(env, "/@owner/repo/raw/a%23b%3F.png")).status).toBe(200);
    expect(vi.mocked(readFileBytesNative).mock.calls[0]?.[2]).toBe("a#b?.png");
  });

  it("answers 503 when the file can't be read now, without falling back to a clone", async () => {
    const env = makeEnv();
    await seedProject(env);
    const { AppError } = await import("../src/utils/errors");
    vi.mocked(readFileBytesNative).mockResolvedValueOnce({
      success: false,
      error: new AppError("down", "EXTERNAL_SERVICE_ERROR", 502),
    });

    expect((await get(env, "/@owner/repo/raw/logo.png")).status).toBe(503);
  });

  it("downloads an SVG or an HTML file instead of rendering it", async () => {
    const env = makeEnv();
    await seedProject(env);

    for (const [path, bytes, name] of [
      ["/@owner/repo/raw/img/logo.svg", SVG, "logo.svg"],
      ["/@owner/repo/raw/site/index.html", HTML, "index.html"],
      ["/@owner/repo/raw/app.js", HTML, "app.js"],
    ] as const) {
      serves(bytes);
      const res = await get(env, path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(res.headers.get("Content-Disposition")).toBe(
        `attachment; filename="${name}"; filename*=UTF-8''${name}`,
      );
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Content-Security-Policy")).toBe(RAW_FILE_CSP);
    }
  });

  it("downloads a page named like an image, whose bytes are not one", async () => {
    const env = makeEnv();
    await seedProject(env);
    serves(HTML);

    const res = await get(env, "/@owner/repo/raw/evil.png");

    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Disposition")).toContain("attachment");
  });

  it("is a 404 for a private project to someone who can't read it, before any read", async () => {
    const env = makeEnv();
    await seedProject(env, { visibility: "private" });
    serves(PNG);

    const res = await get(env, "/@owner/repo/raw/docs/logo.png");

    expect(res.status).toBe(404);
    expect(vi.mocked(readFileBytesNative)).not.toHaveBeenCalled();
  });

  it("never reads a path that climbs out of the repo, or a malformed one", async () => {
    const env = makeEnv();
    await seedProject(env);
    serves(PNG);

    // A dot segment is resolved by the URL itself before routing; one spelled
    // with encoded slashes decodes to `..` and is refused, as are a NUL and
    // malformed escapes.
    for (const path of [
      "/@owner/repo/raw/docs/%2E%2E/%2E%2E/secret.png",
      "/@owner/repo/raw/docs/..%2F..%2Fsecret.png",
      "/@owner/repo/raw/%2e%2e%2fsecret.png",
      "/@owner/repo/raw/a%00.png",
      "/@owner/repo/raw/a%E0%A4%A.png",
      "/@owner/repo/raw/",
    ]) {
      expect((await get(env, path)).status, path).toBe(404);
    }
    expect(vi.mocked(readFileBytesNative)).not.toHaveBeenCalled();
  });

  it("reads the requested branch, and 404s an unknown one before reading", async () => {
    const env = makeEnv();
    await seedProject(env);
    serves(PNG);

    const ok = await get(env, "/@owner/repo/raw/logo.png?ref=release/2.x");
    expect(ok.status).toBe(200);
    expect(vi.mocked(readFileBytesNative)).toHaveBeenCalledWith(
      env.ARTIFACTS,
      expect.any(String),
      "logo.png",
      expect.anything(),
      "release/2.x",
      MAX_RAW_FILE_BYTES,
    );

    vi.mocked(readFileBytesNative).mockClear();
    vi.mocked(resolveBranchRef).mockResolvedValueOnce(err({ kind: "not-found", name: "nope" }));
    const missing = await get(env, "/@owner/repo/raw/logo.png?ref=nope");
    expect(missing.status).toBe(404);
    expect(vi.mocked(readFileBytesNative)).not.toHaveBeenCalled();
  });

  it("is a 404 for a missing file and a 413 for one over the limit", async () => {
    const env = makeEnv();
    await seedProject(env);

    vi.mocked(readFileBytesNative).mockResolvedValueOnce({
      success: true,
      data: { kind: "not-found" },
    });
    expect((await get(env, "/@owner/repo/raw/nope.png")).status).toBe(404);

    vi.mocked(readFileBytesNative).mockResolvedValueOnce({
      success: true,
      data: { kind: "oversize", size: MAX_RAW_FILE_BYTES + 1 },
    });
    expect((await get(env, "/@owner/repo/raw/huge.png")).status).toBe(413);
  });
});

describe("rawFileHeaders", () => {
  const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

  it("recognises each raster format by its leading bytes", () => {
    const cases: Array<[string, number[], string]> = [
      ["a.jpg", [0xff, 0xd8, 0xff, 0xe0], "image/jpeg"],
      ["a.JPEG", [0xff, 0xd8, 0xff, 0xdb], "image/jpeg"],
      ["a.gif", ascii("GIF89a"), "image/gif"],
      ["a.webp", [...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP")], "image/webp"],
      [
        "a.avif",
        [0, 0, 0, 0x1c, ...ascii("ftyp"), ...ascii("avif"), 0, 0, 0, 0, ...ascii("mif1")],
        "image/avif",
      ],
      // A box size of 0 means the box runs to the end of the file.
      [
        "z.avif",
        [0, 0, 0, 0, ...ascii("ftyp"), ...ascii("avif"), 0, 0, 0, 0, ...ascii("mif1")],
        "image/avif",
      ],
      [
        "b.avif",
        [0, 0, 0, 0x1c, ...ascii("ftyp"), ...ascii("mif1"), 0, 0, 0, 0, ...ascii("avif")],
        "image/avif",
      ],
    ];
    for (const [path, bytes, type] of cases) {
      expect(
        rawFileHeaders(path, new Uint8Array(bytes), { publicProject: true })["Content-Type"],
        path,
      ).toBe(type);
    }
    // A HEIC is an ISO-BMFF file too, but not one a browser shows: a download.
    const heic = new Uint8Array([0, 0, 0, 0x18, ...ascii("ftyp"), ...ascii("heic"), 0, 0, 0, 0]);
    expect(rawFileHeaders("c.avif", heic, { publicProject: true })["Content-Type"]).toBe(
      "application/octet-stream",
    );
  });

  it("keeps quotes, slashes and line breaks out of the download's file name", () => {
    const headers = rawFileHeaders('dir/a"b\r\nX-Evil: 1;.html', new Uint8Array(), {
      publicProject: true,
    });
    const disposition = headers["Content-Disposition"] ?? "";
    expect(disposition.startsWith('attachment; filename="a_b__X-Evil__1_.html"; ')).toBe(true);
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toContain("filename*=UTF-8''a%22b%0D%0AX-Evil%3A%201%3B.html");
  });

  it("never stores a private project's file, and keeps another site from embedding it", () => {
    const privateHeaders = rawFileHeaders("a.png", PNG, { publicProject: false });
    // A browser cache is keyed by URL, not by account: a stored copy would
    // reach the next person signed in on the same browser.
    expect(privateHeaders["Cache-Control"]).toBe("private, no-store");
    expect(privateHeaders["Cross-Origin-Resource-Policy"]).toBe("same-origin");

    const publicHeaders = rawFileHeaders("a.png", PNG, { publicProject: true });
    expect(publicHeaders["Cache-Control"]).toBe("private, no-cache");
    expect(publicHeaders["Cross-Origin-Resource-Policy"]).toBeUndefined();
  });

  it("matches an ETag in If-None-Match, weak or in a list, and *", () => {
    expect(etagMatches('"abc"', '"abc"')).toBe(true);
    expect(etagMatches('W/"abc"', '"abc"')).toBe(true);
    expect(etagMatches('"x", "abc"', '"abc"')).toBe(true);
    expect(etagMatches("*", '"abc"')).toBe(true);
    expect(etagMatches('"abd"', '"abc"')).toBe(false);
    expect(etagMatches(undefined, '"abc"')).toBe(false);
  });

  it("treats only raster extensions as images", () => {
    expect(isRasterImagePath("docs/a.PNG")).toBe(true);
    expect(isRasterImagePath("a.svg")).toBe(false);
    expect(isRasterImagePath(".png")).toBe(false);
    expect(isRasterImagePath("png")).toBe(false);
    // Never an inherited key.
    expect(isRasterImagePath("notes.constructor")).toBe(false);
    expect(isRasterImagePath("a.__proto__")).toBe(false);
    expect(isRasterImagePath("a.toString")).toBe(false);
  });
});
