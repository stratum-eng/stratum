/**
 * Counts calls to the app's not-found fallback (`app.notFound`). A test that
 * checks documented commands mocks `src/ui/pages/error` so its
 * `notFoundResponse` adds one here; see `tests/helpers/doc-commands.ts`.
 *
 * Kept in a module of its own, with no imports, so a `vi.mock` factory can
 * load it while the app itself is still loading.
 */
export const fallback = { hits: 0 };
