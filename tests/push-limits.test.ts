import { describe, expect, it } from "vitest";
import {
  objectCountRefusal,
  packObjectCount,
  pushSizeRefusal,
  requestTooLargeText,
  upstreamErrorSnippet,
  upstreamPushRefusal,
} from "../src/services/push-limits";

describe("push limits (SI-68)", () => {
  const header = (objects: number) => {
    const bytes = new Uint8Array(16);
    bytes.set(new TextEncoder().encode("xxxxPACK"), 0);
    const view = new DataView(bytes.buffer);
    view.setUint32(8, 2);
    view.setUint32(12, objects);
    return bytes;
  };

  it("reads the object count from a pack header at an offset", () => {
    expect(packObjectCount(header(123_456), 4)).toBe(123_456);
  });

  it("reads no count where there is no pack header", () => {
    expect(packObjectCount(header(1), 0)).toBeNull();
    expect(packObjectCount(header(1), 8)).toBeNull();
    expect(packObjectCount(new Uint8Array(0), 0)).toBeNull();
  });

  it("refuses only over 50,000 objects", () => {
    expect(objectCountRefusal(null)).toBeNull();
    expect(objectCountRefusal(50_000)).toBeNull();
    const refusal = objectCountRefusal(50_001);
    expect(refusal?.reason).toBe("push has 50,001 objects, over the limit of 50,000 per push");
    expect(refusal?.messages.join(" ")).toContain("git push <remote> <commit>:<branch>");
  });

  it("names the size cap in MiB", () => {
    expect(pushSizeRefusal(50 * 1024 * 1024).reason).toBe("push is over the 50 MiB limit per push");
    expect(requestTooLargeText(50 * 1024 * 1024)).toContain("over the 50 MiB limit per request");
  });

  it("gives the advice to split only to a push", () => {
    expect(requestTooLargeText(50 * 1024 * 1024)).not.toContain("git push");
    expect(requestTooLargeText(50 * 1024 * 1024, true)).toContain("git push <remote>");
  });

  it("reads only a bounded prefix of an upstream error body", async () => {
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls > 50) throw new Error("read too far");
        controller.enqueue(new TextEncoder().encode("y".repeat(1024)));
      },
    });
    const snippet = await upstreamErrorSnippet(new Response(endless, { status: 500 }), 100);
    expect(snippet).toBe("y".repeat(100));
    expect(pulls).toBeLessThan(5);
  });

  it("names every limit when the storage refused the push as too large", () => {
    const refusal = upstreamPushRefusal(413);
    const text = refusal.messages.join(" ");
    expect(refusal.reason).toBe("Stratum's storage refused the push as too large (HTTP 413)");
    expect(text).toContain("64 MiB");
    expect(text).toContain("50,000 objects");
    expect(text).toContain("32 MiB");
    expect(text).toContain("git push <remote> <commit>:<branch>");
  });

  it("gives no advice about limits for any other storage error", () => {
    for (const status of [401, 403, 404, 429, 500, 503]) {
      const refusal = upstreamPushRefusal(status);
      const text = `${refusal.reason} ${refusal.messages.join(" ")}`;
      expect(text).toContain(`HTTP ${status}`);
      expect(text).toContain("try again");
      expect(text).not.toContain("MiB");
      expect(text).not.toContain("git push");
    }
  });

  it("trims an upstream error body to printable text", async () => {
    const body = `bad\u0000\u0001 push\n${"x".repeat(1000)}`;
    const snippet = await upstreamErrorSnippet(new Response(body, { status: 413 }), 20);
    expect(snippet).toBe("bad push xxxxxxxxxxx");
  });
});
