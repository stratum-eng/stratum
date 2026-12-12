import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { readFileBytesPreferNative } from "../src/storage/artifacts-reads";
import { resolveBranchRef } from "../src/storage/git-ops";
import type { Env, ProjectEntry } from "../src/types";
import {
  MAX_RAW_FILE_BYTES,
  RAW_FILE_CSP,
  isRasterImagePath,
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
  return { ...actual, readFileBytesPreferNative: vi.fn() };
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
  vi.mocked(readFileBytesPreferNative).mockResolvedValue({
    success: true,
    data: { kind: "bytes", data },
  });
}

async function get(env: Env, path: string): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`), env);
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
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=300");
    expect(res.headers.get("Content-Disposition")).toBeNull();
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect(vi.mocked(readFileBytesPreferNative)).toHaveBeenCalledWith(
      env.ARTIFACTS,
      expect.any(String),
      "mock-token",
      "docs/logo.png",
      expect.anything(),
      "main",
      MAX_RAW_FILE_BYTES,
    );
  });

  it("reads a name with a space, as the Markdown renderer encodes it", async () => {
    const env = makeEnv();
    await seedProject(env);
    serves(PNG);

    expect((await get(env, "/@owner/repo/raw/shots/a%20b.JPG")).status).toBe(200);
    expect(vi.mocked(readFileBytesPreferNative).mock.calls[0]?.[3]).toBe("shots/a b.JPG");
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
    expect(vi.mocked(readFileBytesPreferNative)).not.toHaveBeenCalled();
  });

  it("never reads a path that climbs out of the repo", async () => {
    const env = makeEnv();
    await seedProject(env);
    serves(PNG);

    // A dot segment, encoded or not, is resolved by the URL itself before
    // routing; one that survives to the handler is refused there.
    for (const path of ["/@owner/repo/raw/docs/%2E%2E/%2E%2E/secret.png", "/@owner/repo/raw/"]) {
      expect((await get(env, path)).status, path).toBe(404);
    }
    // An encoded slash is not a separator: the name is read as written, as
    // one segment, never as a way up the tree.
    await get(env, "/@owner/repo/raw/docs/..%2F..%2Fsecret.png");
    for (const call of vi.mocked(readFileBytesPreferNative).mock.calls) {
      const segments = String(call[3]).split("/");
      expect(segments).not.toContain("..");
      expect(segments).not.toContain(".");
    }
  });

  it("reads the requested branch, and 404s an unknown one before reading", async () => {
    const env = makeEnv();
    await seedProject(env);
    serves(PNG);

    const ok = await get(env, "/@owner/repo/raw/logo.png?ref=release/2.x");
    expect(ok.status).toBe(200);
    expect(vi.mocked(readFileBytesPreferNative)).toHaveBeenCalledWith(
      env.ARTIFACTS,
      expect.any(String),
      "mock-token",
      "logo.png",
      expect.anything(),
      "release/2.x",
      MAX_RAW_FILE_BYTES,
    );

    vi.mocked(readFileBytesPreferNative).mockClear();
    vi.mocked(resolveBranchRef).mockResolvedValueOnce(err({ kind: "not-found", name: "nope" }));
    const missing = await get(env, "/@owner/repo/raw/logo.png?ref=nope");
    expect(missing.status).toBe(404);
    expect(vi.mocked(readFileBytesPreferNative)).not.toHaveBeenCalled();
  });

  it("is a 404 for a missing file and a 413 for one over the limit", async () => {
    const env = makeEnv();
    await seedProject(env);

    vi.mocked(readFileBytesPreferNative).mockResolvedValueOnce({
      success: true,
      data: { kind: "not-found" },
    });
    expect((await get(env, "/@owner/repo/raw/nope.png")).status).toBe(404);

    vi.mocked(readFileBytesPreferNative).mockResolvedValueOnce({
      success: true,
      data: { kind: "oversize" },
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
      [
        "b.avif",
        [0, 0, 0, 0x1c, ...ascii("ftyp"), ...ascii("mif1"), 0, 0, 0, 0, ...ascii("avif")],
        "image/avif",
      ],
    ];
    for (const [path, bytes, type] of cases) {
      expect(
        rawFileHeaders(path, new Uint8Array(bytes), { crossOrigin: true })["Content-Type"],
        path,
      ).toBe(type);
    }
    // A HEIC is an ISO-BMFF file too, but not one a browser shows: a download.
    const heic = new Uint8Array([0, 0, 0, 0x18, ...ascii("ftyp"), ...ascii("heic"), 0, 0, 0, 0]);
    expect(rawFileHeaders("c.avif", heic, { crossOrigin: true })["Content-Type"]).toBe(
      "application/octet-stream",
    );
  });

  it("keeps quotes, slashes and line breaks out of the download's file name", () => {
    const headers = rawFileHeaders('dir/a"b\r\nX-Evil: 1;.html', new Uint8Array(), {
      crossOrigin: true,
    });
    const disposition = headers["Content-Disposition"] ?? "";
    expect(disposition.startsWith('attachment; filename="a_b__X-Evil__1_.html"; ')).toBe(true);
    expect(disposition).not.toMatch(/[\r\n]/);
    expect(disposition).toContain("filename*=UTF-8''a%22b%0D%0AX-Evil%3A%201%3B.html");
  });

  it("keeps a private project's file from being embedded by another site", () => {
    expect(
      rawFileHeaders("a.png", new Uint8Array(), { crossOrigin: false })[
        "Cross-Origin-Resource-Policy"
      ],
    ).toBe("same-origin");
    expect(
      rawFileHeaders("a.png", new Uint8Array(), { crossOrigin: true })[
        "Cross-Origin-Resource-Policy"
      ],
    ).toBeUndefined();
  });

  it("treats only raster extensions as images", () => {
    expect(isRasterImagePath("docs/a.PNG")).toBe(true);
    expect(isRasterImagePath("a.svg")).toBe(false);
    expect(isRasterImagePath(".png")).toBe(false);
    expect(isRasterImagePath("png")).toBe(false);
  });
});
