# Testing

## Running Tests

```bash
npm test
npm run test:coverage
npm run test:watch
```

## Coverage of changed lines

New code needs tests that run it. The global floors in `vitest.config.ts` can pass while a change adds lines no test executes, so a second check looks only at the `src/` lines your branch adds or changes:

```bash
npm run test:coverage
npm run coverage:changed -- --base origin/main
```

It fails when fewer than 80% of those lines ran, and lists the ones that didn't by file and line. Pass `--threshold <percent>` to try another bar, or `--coverage <file>` if your coverage report lives elsewhere.

Only lines where a statement starts count. Comments, blank lines, imports and type declarations count neither way. A changed file that no test imports counts every changed line as uncovered. `src/index.ts` and `.d.ts` files aren't measured, matching `vitest.config.ts`.

On a pull request, the Changed-lines Coverage job in `.github/workflows/pr-checks.yml` runs the same check on the Unit Tests job's coverage report and writes its report to the job summary. It isn't a required check yet.

## Test Structure

- Unit tests in `tests/`
- Named `*.test.ts`
- Uses Vitest

## Writing Tests

```typescript
import { describe, it, expect } from "vitest";

describe("feature", () => {
  it("should work", () => {
    expect(true).toBe(true);
  });
});
```
