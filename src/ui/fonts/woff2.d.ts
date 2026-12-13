/** A `.woff2` file, bundled as binary data by the `[[rules]]` entry in wrangler.toml. */
declare module "*.woff2" {
  const data: ArrayBuffer;
  export default data;
}
