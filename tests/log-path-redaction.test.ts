/**
 * SI-183: log lines keep a request's route, not the file a file view names.
 */
import { describe, expect, it } from "vitest";
import { redactLogPath } from "../src/utils/logger";

describe("redactLogPath", () => {
  it("cuts the file path from file views and the branch name from branch deletes", () => {
    expect(redactLogPath("/@alice/api/blob/main/src/secret.ts")).toBe("/@alice/api/blob/*");
    expect(redactLogPath("/@alice/api/raw/v1.2/docs/plan.md")).toBe("/@alice/api/raw/*");
    expect(redactLogPath("/api/projects/@alice/api/branches/feat/x")).toBe(
      "/api/projects/@alice/api/branches/*",
    );
  });

  it("leaves other paths alone", () => {
    for (const path of ["/@alice/api", "/@alice/api/changes", "/api/projects/@alice/api/files"]) {
      expect(redactLogPath(path)).toBe(path);
    }
  });
});
