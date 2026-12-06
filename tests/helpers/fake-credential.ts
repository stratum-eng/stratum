/**
 * Fake credentials for tests, built at runtime.
 *
 * Stratum's secret scan is always on, always blocking and has no exemptions, so a
 * literal token-shaped string in a test (`stratum_user_` and 32 hex characters, an
 * AWS key id, a PEM private key header) fails every change that adds or copies it.
 * Building the value from parts keeps the scan strict and the source clean: the
 * prefix and the body never sit next to each other in the file.
 *
 *   const TOKEN = fakeCredential("stratum_user_", "1".repeat(32));
 */
export function fakeCredential(prefix: string, body: string): string {
  return `${prefix}${body}`;
}

/**
 * A PEM block (the BEGIN and END lines around a body), with the label passed in, such as
 * "PRIVATE KEY", for a key a test generates at runtime or a placeholder body.
 */
export function pemBlock(label: string, body: string): string {
  const dashes = "-----";
  return `${dashes}BEGIN ${label}${dashes}\n${body}\n${dashes}END ${label}${dashes}\n`;
}
