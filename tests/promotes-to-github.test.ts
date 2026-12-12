import { describe, expect, it, vi } from "vitest";

// SI-49: the "Ready to promote" label followed GitHub linkage alone, so a
// linked project with a push mirror on (forge mode) offered a promotion that
// answers 409 PUSH_MIRROR_ENABLED.

vi.mock("../src/storage/push-mirrors", async (importActual) => ({
  ...(await importActual<typeof import("../src/storage/push-mirrors")>()),
  pushMirrorMode: vi.fn(),
}));

import { promotesToGitHub } from "../src/routes/ui";
import { pushMirrorMode } from "../src/storage/push-mirrors";
import type { Env, ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
} as unknown as Logger;
const env = { DB: {} } as unknown as Env;

const project = (linked: boolean): ProjectEntry => ({
  id: "proj-1",
  name: "app",
  slug: "app",
  namespace: "@acme",
  ownerId: "usr_1",
  ownerType: "user",
  remote: "https://acct.artifacts.cloudflare.net/git/ns/acme__app.git",
  createdAt: "2026-12-01T00:00:00.000Z",
  ...(linked ? { sourceUrl: "https://github.com/acme/app", sourceProvider: "github" } : {}),
});

describe("promotesToGitHub", () => {
  it("promotes for a linked project in layer mode", async () => {
    vi.mocked(pushMirrorMode).mockResolvedValue("layer");
    expect(await promotesToGitHub(env, logger, project(true))).toBe(true);
  });

  it("merges in Stratum for a linked project with a push mirror on", async () => {
    vi.mocked(pushMirrorMode).mockResolvedValue("forge");
    expect(await promotesToGitHub(env, logger, project(true))).toBe(false);
  });

  it("keeps the linked label when the mirror cannot be read", async () => {
    vi.mocked(pushMirrorMode).mockResolvedValue("unknown");
    expect(await promotesToGitHub(env, logger, project(true))).toBe(true);
  });

  it("never promotes, and reads no mirror, for a project not linked to GitHub", async () => {
    vi.mocked(pushMirrorMode).mockClear();
    expect(await promotesToGitHub(env, logger, project(false))).toBe(false);
    expect(pushMirrorMode).not.toHaveBeenCalled();
  });
});
