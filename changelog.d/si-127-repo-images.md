### Added
- **Images stored in a repository now show in its README and Markdown files.** A PNG, JPEG, GIF, WebP or AVIF image referenced by a relative path renders in place, on the branch being browsed, and an image file's own page shows the image instead of "Binary file". Every file's raw bytes are served at `/@namespace/project/raw/<path>`, with the same access as the file page.

### Security
- **Raw files can't run on Stratum's site.** Only raster images whose bytes match their extension are served inline; everything else, HTML, SVG and JavaScript included, is sent as a download, and every raw response carries `X-Content-Type-Options: nosniff` and a sandboxing Content Security Policy. A private project's raw files are never stored by the browser and can't be embedded by another site; a public project's are checked again on every view, so making a project private stops them at once.
