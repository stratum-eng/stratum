import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { ImportProgressCard } from "../src/ui/components/import-progress";
import { ClockTime } from "../src/ui/components/timestamp";

function card(
  logs: Array<{ message: string; level: "info" | "warn" | "error"; timestamp: string }>,
  errors: Array<{ file: string; error: string; timestamp: string }>,
): string {
  return renderToString(
    <ImportProgressCard
      namespace="@alice"
      slug="my-repo"
      status="failed"
      progress={{ processedFiles: 3 }}
      logs={logs}
      errors={errors}
      sourceUrl="https://github.com/acme/api"
      branch="main"
      nonce="test-nonce"
    />,
  );
}

describe("ClockTime", () => {
  it("shows the UTC time of day with the full UTC moment on hover", () => {
    const html = renderToString(<ClockTime value="2026-12-06T13:42:05.123Z" />);
    expect(html).toContain('datetime="2026-12-06T13:42:05.123Z"');
    expect(html).toContain(">13:42:05</time>");
    expect(html).toContain("UTC");
  });
});

describe("import log lines", () => {
  it("tell lines seconds apart by their clock time, not one shared '3m ago'", () => {
    const html = card(
      [
        { message: "Cloning", level: "info", timestamp: "2026-12-06T13:42:05.000Z" },
        { message: "Indexing", level: "info", timestamp: "2026-12-06T13:42:09.000Z" },
      ],
      [],
    );
    expect(html).toContain(">13:42:05</time>");
    expect(html).toContain(">13:42:09</time>");
    expect(html).not.toContain(" ago</time>");
  });

  it("skips a log line's time it can't read instead of failing the card", () => {
    const html = card(
      [
        { message: "Cloning", level: "info", timestamp: "not a date" },
        { message: "Indexing", level: "info", timestamp: "2026-12-06T13:42:09.000Z" },
      ],
      [],
    );
    expect(html).toContain("Cloning");
    expect(html).toContain(">13:42:09</time>");
  });

  it("counts one error as one error", () => {
    const one = card([], [{ file: "a.ts", error: "boom", timestamp: "2026-12-06T13:42:05.000Z" }]);
    expect(one).toContain("Technical details (1 error)");
    const two = card(
      [],
      [
        { file: "a.ts", error: "boom", timestamp: "2026-12-06T13:42:05.000Z" },
        { file: "b.ts", error: "bang", timestamp: "2026-12-06T13:42:06.000Z" },
      ],
    );
    expect(two).toContain("Technical details (2 errors)");
  });
});
