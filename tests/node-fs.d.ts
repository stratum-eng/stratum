// Minimal ambient declaration for the subset of node:fs the tests use. The
// Workers tsconfig ships no @types/node; this keeps those tests type-checked.
// tests/design-tokens.test.ts reads the token file from disk because Vitest
// empties a .css import (`?raw` included) unless the whole suite opts into CSS
// processing; tests/artifacts-rpc-dispose.test.ts reads src/ to guard it;
// tests/review-eval/run.ts writes its per-case results and reads them back to re-score;
// tests/workshop-actions.test.ts lays out the usage files the workshop's agent jobs save.
declare module "node:fs" {
  export function readFileSync(path: string | URL, encoding: "utf8"): string;
  /** With `recursive`, every file and directory below `path`, relative to it. */
  export function readdirSync(path: URL, options: { recursive: true }): string[];
  export function mkdirSync(path: string | URL, options?: { recursive?: boolean }): void;
  export function writeFileSync(path: string | URL, data: string): void;
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
}

// tests/review-eval/run.ts reads each case's files with git at the case's commit (SI-34).
declare module "node:child_process" {
  interface ExecOptions {
    stdio?: "ignore" | "inherit" | readonly ("ignore" | "pipe" | "inherit")[];
    maxBuffer?: number;
    input?: string;
  }
  export function execFileSync(
    file: string,
    args: readonly string[],
    options: ExecOptions & { encoding: "utf8" },
  ): string;
  export function execFileSync(
    file: string,
    args: readonly string[],
    options?: ExecOptions,
  ): Uint8Array;
}
