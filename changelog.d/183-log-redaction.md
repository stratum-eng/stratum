### Changed
- **Logs say less about repositories.** Workers Logs and traces no longer record query strings, and Stratum's own log lines record a file view as `/blob/*` or `/raw/*` instead of the file's path. Cloudflare's own line for each request still carries the request path.
