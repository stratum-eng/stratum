import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import app from "../src/index";
import type { Env } from "../src/types";
import { FONT_FACE_CSS, FONT_FILES, FONT_RELEASE, fontFileBytes } from "../src/ui/fonts";
import { CSS } from "../src/ui/styles";
import { FONT_PRELOAD_HREF } from "../src/ui/stylesheet";

function makeEnv(): Env {
  return {
    ARTIFACTS: { get: vi.fn(), create: vi.fn() } as unknown as Env["ARTIFACTS"],
    STATE: {
      get: vi.fn(async () => null),
      put: vi.fn(async () => undefined),
    } as unknown as KVNamespace,
    DB: {} as D1Database,
  } as unknown as Env;
}

const names = Object.keys(FONT_FILES);

describe("self-hosted JetBrains Mono (SI-191)", () => {
  it("has the latin and latin-ext files of the installed font package", () => {
    expect(names.sort()).toEqual([
      `jetbrains-mono-latin-ext-v${FONT_RELEASE}.woff2`,
      `jetbrains-mono-latin-v${FONT_RELEASE}.woff2`,
    ]);
    const pkg = JSON.parse(
      readFileSync(
        new URL(
          "../node_modules/@fontsource-variable/jetbrains-mono/package.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { version: string };
    expect(FONT_RELEASE).toBe(pkg.version);
  });

  it("serves woff2 bytes for each file", () => {
    for (const name of names) {
      const bytes = fontFileBytes(name);
      expect(bytes, name).not.toBeNull();
      expect(new TextDecoder().decode(new Uint8Array(bytes as ArrayBuffer, 0, 4)), name).toBe(
        "wOF2",
      );
    }
  });

  it("puts one @font-face per file in the stylesheet", () => {
    for (const name of names) expect(CSS).toContain(`src: url(/fonts/${name}) format('woff2')`);
    expect(FONT_FACE_CSS.match(/@font-face/g)).toHaveLength(names.length);
    expect(CSS).toContain("font-display: swap");
    expect(CSS).toContain("font-weight: 100 800");
  });

  it("preloads a file it serves", () => {
    expect(names).toContain(FONT_PRELOAD_HREF.replace("/fonts/", ""));
  });

  it("serves a font file as woff2, cached for a year", async () => {
    const res = await app.fetch(new Request(`http://localhost${FONT_PRELOAD_HREF}`), makeEnv());

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("font/woff2");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    const body = new Uint8Array(await res.arrayBuffer());
    expect(body).toEqual(
      new Uint8Array(fontFileBytes(FONT_PRELOAD_HREF.replace("/fonts/", "")) as ArrayBuffer),
    );
  });

  it("answers 404 for any other name, including inherited object keys", async () => {
    for (const name of ["nope.woff2", "constructor", "__proto__", "toString"]) {
      expect(fontFileBytes(name)).toBeNull();
      const res = await app.fetch(new Request(`http://localhost/fonts/${name}`), makeEnv());
      expect(res.status, name).toBe(404);
    }
  });
});
