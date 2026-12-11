/**
 * SI-113: reading `Accept` by q-value, shared by the error pages
 * (`acceptsHtml`) and `/auth/sessions` (`prefersHtml`).
 */
import { describe, expect, it } from "vitest";
import { acceptsHtml, wantsNotFoundPage } from "../src/ui/pages/error";
import { acceptQuality, acceptsMediaType, refusesMediaType } from "../src/utils/accept";

const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const withAccept = (accept?: string, path = "/@alice/repo/missing") =>
  ({
    req: {
      path,
      method: "GET",
      header: (name: string) => (name === "Accept" ? accept : undefined),
    },
  }) as unknown as Parameters<typeof acceptsHtml>[0];

describe("acceptsMediaType", () => {
  it("accepts an exact range with q above 0", () => {
    expect(acceptsMediaType(BROWSER, "text/html")).toBe(true);
    expect(acceptsMediaType("text/html;q=0.5", "text/html")).toBe(true);
    expect(acceptsMediaType("application/json, TEXT/HTML;Q=0.1", "text/html")).toBe(true);
  });

  it("refuses q=0, wildcards, prefixes and a missing header", () => {
    expect(acceptsMediaType("text/html;q=0", "text/html")).toBe(false);
    expect(acceptsMediaType("text/html;q=0, application/json", "text/html")).toBe(false);
    expect(acceptsMediaType("*/*", "text/html")).toBe(false);
    expect(acceptsMediaType("text/*", "text/html")).toBe(false);
    expect(acceptsMediaType("text/htmlx", "text/html")).toBe(false);
    expect(acceptsMediaType(undefined, "text/html")).toBe(false);
  });

  it("ignores a malformed or bare q, and reads only the first q", () => {
    expect(acceptsMediaType("text/html;q=2", "text/html")).toBe(false);
    expect(acceptsMediaType("text/html;q", "text/html")).toBe(false);
    expect(acceptsMediaType("text/html;q=0;q=1", "text/html")).toBe(false);
  });

  it("takes the best quality when a type is named twice", () => {
    expect(acceptsMediaType("text/html;q=0, text/html;q=0.4", "text/html")).toBe(true);
    expect(acceptQuality("text/html;q=0.2, x/y, text/html;q=0.7", "text/html")).toEqual({
      q: 0.7,
      index: 2,
    });
  });
});

describe("acceptsHtml", () => {
  it("is true for a browser and false when HTML is not acceptable", () => {
    expect(acceptsHtml(withAccept(BROWSER))).toBe(true);
    expect(acceptsHtml(withAccept("text/html;q=0.5"))).toBe(true);
    expect(acceptsHtml(withAccept("text/html;q=0"))).toBe(false);
    expect(acceptsHtml(withAccept("text/html;q=0, application/json"))).toBe(false);
    expect(acceptsHtml(withAccept("text/htmlx"))).toBe(false);
    expect(acceptsHtml(withAccept(undefined))).toBe(false);
  });
});

describe("refusesMediaType", () => {
  it("reads the most specific matching range, exact before type/* before */*", () => {
    expect(refusesMediaType("text/*;q=0, */*;q=0.5", "text/html")).toBe(true);
    expect(refusesMediaType("*/*;q=0", "text/html")).toBe(true);
    expect(refusesMediaType("text/*;q=0, text/html", "text/html")).toBe(false);
    expect(refusesMediaType("text/html;q=0, text/*", "text/html")).toBe(true);
    expect(refusesMediaType("application/json", "text/html")).toBe(false);
  });

  it("lets an accepting range of the same type win, and ignores a malformed q", () => {
    expect(refusesMediaType("text/html;q=0", "text/html")).toBe(true);
    expect(refusesMediaType("text/html;q=0, */*", "text/html")).toBe(true);
    expect(refusesMediaType("text/html;q=0, text/html;q=0.3", "text/html")).toBe(false);
    expect(refusesMediaType("*/*", "text/html")).toBe(false);
    expect(refusesMediaType("text/html;q=abc", "text/html")).toBe(false);
    expect(refusesMediaType(undefined, "text/html")).toBe(false);
  });
});

describe("wantsNotFoundPage", () => {
  it("keeps the page for a wildcard but not when HTML is refused", () => {
    expect(wantsNotFoundPage(withAccept("*/*"))).toBe(true);
    expect(wantsNotFoundPage(withAccept(BROWSER))).toBe(true);
    expect(wantsNotFoundPage(withAccept("text/html;q=0, */*"))).toBe(false);
    expect(wantsNotFoundPage(withAccept("*/*, application/json"))).toBe(false);
    expect(wantsNotFoundPage(withAccept("*/*;q=0"))).toBe(false);
    expect(wantsNotFoundPage(withAccept("*/*;q=0.5"))).toBe(true);
    expect(wantsNotFoundPage(withAccept("text/*;q=0, */*;q=0.5"))).toBe(false);
  });
});
