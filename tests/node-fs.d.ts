// Minimal ambient declaration for the subset of node:fs tests/design-tokens.test.ts
// uses. Vitest empties a .css import (`?raw` included) unless the whole suite
// opts into CSS processing, so the token file is read from disk instead. The
// Workers tsconfig ships no @types/node; this keeps the test type-checked.
declare module "node:fs" {
  export function readFileSync(path: URL, encoding: "utf8"): string;
}
