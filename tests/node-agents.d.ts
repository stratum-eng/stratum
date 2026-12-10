// Minimal ambient declarations for the Node surface the review eval suite's
// agentic reviewers use (tests/review-eval/agents.ts): a temporary checkout per
// case and one child process per review. Same approach as tests/node-fs.d.ts.
declare module "node:fs" {
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
}

declare module "node:os" {
  export function tmpdir(): string;
}

declare module "node:path" {
  export function join(...parts: string[]): string;
}

declare module "node:child_process" {
  interface ExecOptions {
    env?: Record<string, string | undefined>;
  }
  interface ChildStream {
    on(event: "data", listener: (chunk: { toString(): string }) => void): void;
  }
  interface ChildProcess {
    pid?: number;
    stdout: ChildStream;
    stderr: ChildStream;
    kill(signal?: string): boolean;
    on(event: "close", listener: (code: number | null) => void): void;
    on(event: "error", listener: (err: Error) => void): void;
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      stdio?: readonly ("ignore" | "pipe" | "inherit")[];
      detached?: boolean;
    },
  ): ChildProcess;
}
