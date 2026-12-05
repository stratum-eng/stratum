// Minimal ambient declaration for the subset of node:fs the tests use. The
// Workers tsconfig ships no @types/node (src/ must not reference Node APIs);
// this keeps them type-checked without pulling node types in globally.
// - tests/design-tokens.test.ts reads the token CSS from disk: Vitest empties
//   a .css import (`?raw` included) unless the whole suite opts into CSS
//   processing.
// - tests/review-eval/run.ts writes its per-case results.
declare module "node:fs" {
  export function readFileSync(path: URL, encoding: "utf8"): string;
  export function mkdirSync(path: string | URL, options?: { recursive?: boolean }): void;
  export function writeFileSync(path: string | URL, data: string): void;
}
