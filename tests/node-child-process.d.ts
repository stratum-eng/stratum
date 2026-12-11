// Minimal ambient declarations for the Node surface the wrangler migration-chain
// guard uses. The Workers tsconfig lists only @cloudflare/workers-types, so a
// test that reaches for a built-in declares what it needs. @types/node is now
// installed too (miniflare depends on @types/ws, which depends on it), and these
// declarations merge with it; tests/node-sqlite.d.ts was removed when its
// narrower types started conflicting with Node's own node:sqlite types.
declare module "node:child_process" {
  export function execFileSync(
    file: string,
    args: readonly string[],
    options: {
      encoding?: "utf8";
      stdio?: "ignore" | readonly ("ignore" | "pipe")[];
      /** Working directory, stdin and environment: what driving real `git` needs. */
      cwd?: string;
      input?: string;
      env?: Record<string, string | undefined>;
    },
  ): string;
}

declare const process: {
  env: Record<string, string | undefined>;
  argv: string[];
  exit(code?: number): never;
};
