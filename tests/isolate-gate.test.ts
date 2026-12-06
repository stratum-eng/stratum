import { describe, expect, it } from "vitest";
import { createIsolateGate } from "../src/utils/isolate-gate";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("isolate gate", () => {
  it("runs one task at a time, in order", async () => {
    const gate = createIsolateGate();
    const events: string[] = [];
    const first = deferred<void>();

    const a = gate.run(async () => {
      events.push("a start");
      await first.promise;
      events.push("a end");
      return "a";
    });
    const b = gate.run(async () => {
      events.push("b start");
      return "b";
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["a start"]);
    expect(gate.pending).toBe(2);

    first.resolve();
    expect(await a).toBe("a");
    expect(await b).toBe("b");
    expect(events).toEqual(["a start", "a end", "b start"]);
    expect(gate.pending).toBe(0);
  });

  it("does not let a failed task block the ones after it", async () => {
    const gate = createIsolateGate();
    const failed = gate.run(async () => {
      throw new Error("clone failed");
    });
    const next = gate.run(async () => "ran");

    await expect(failed).rejects.toThrow("clone failed");
    expect(await next).toBe("ran");
    expect(gate.pending).toBe(0);
  });
});
