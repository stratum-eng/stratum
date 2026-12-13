/**
 * Git's quoted paths. git writes a path that holds a double quote, a
 * backslash, a control character or (by default) any non-ASCII byte as a
 * C-style quoted string: `"caf\303\251.txt"`.
 * Shared by the whole-diff parser and the per-file `patch` entries.
 */

const C_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/**
 * Read one path token from `text` at `start`: a C-quoted string as git writes
 * a path with unusual characters, or a bare run up to `stop` (or the end).
 * Returns the path and where the token ended.
 */
export function readPathToken(
  text: string,
  start: number,
  stop?: string,
): { path: string; end: number } {
  if (text[start] !== '"') {
    const end = stop === undefined ? text.length : text.indexOf(stop, start);
    const stopAt = end < 0 ? text.length : end;
    return { path: text.slice(start, stopAt), end: stopAt };
  }
  const bytes: number[] = [];
  let i = start + 1;
  while (i < text.length && text[i] !== '"') {
    if (text[i] === "\\") {
      const next = text[i + 1] ?? "";
      if (/[0-7]/.test(next)) {
        bytes.push(Number.parseInt(text.slice(i + 1, i + 4), 8));
        i += 4;
        continue;
      }
      const code = C_ESCAPES[next];
      if (code === undefined) throw new Error(`unknown escape \\${next} in a quoted path`);
      bytes.push(code);
      i += 2;
      continue;
    }
    // Whole code points, so a character outside the BMP (two UTF-16 units)
    // is encoded as itself, not as two broken halves.
    const whole = String.fromCodePoint(text.codePointAt(i) as number);
    bytes.push(...new TextEncoder().encode(whole));
    i += whole.length;
  }
  if (text[i] !== '"') throw new Error("a quoted path is not closed");
  return {
    path: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes)),
    end: i + 1,
  };
}
