/**
 * The `gh` the check scripts' runners hand their rules: no shell, against
 * github.com whatever `GH_HOST` the shell has (see `ghEnvironment`), `input`
 * on stdin. Its output is kept when it exits non-zero, so a refusal's HTTP
 * status still reaches the rules. Shared by scripts/cutover-check-run.ts,
 * scripts/cutover-dry-run-setup-run.ts and scripts/break-glass-check-run.ts.
 */
import { execFileSync } from "node:child_process";
import { type GhRun, ghEnvironment } from "./cutover-check.ts";

export function ghRunner(
  env: Readonly<Record<string, string | undefined>>,
): (args: readonly string[], input?: string) => GhRun {
  const ghEnv = ghEnvironment(env);
  return (args, input) => {
    try {
      const stdout = execFileSync("gh", [...args], {
        encoding: "utf8",
        env: ghEnv,
        maxBuffer: 64 * 1024 * 1024,
        input: input ?? "",
        stdio: ["pipe", "pipe", "pipe"],
      });
      return { stdout, stderr: "" };
    } catch (error) {
      const failed = error as {
        stdout?: string | Buffer;
        stderr?: string | Buffer;
        message?: string;
      };
      return {
        stdout: String(failed.stdout ?? ""),
        stderr: String(failed.stderr ?? failed.message ?? ""),
      };
    }
  };
}
