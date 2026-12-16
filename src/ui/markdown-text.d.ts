/** A `.md` file bundled as text by the `[[rules]]` entry in wrangler.toml (SI-261). */
declare module "*.md" {
  const text: string;
  export default text;
}
