# Cloudflare account move scripts (SI-170)

One-off tools for moving Stratum's data to a new Cloudflare account. They run on
an operator's machine with Node 22 and git. Nothing here is deployed, and no
workflow runs them.

| Script | Copies | Plan step |
|---|---|---|
| `kv-copy.mjs` | One KV namespace, with expirations and metadata, rewriting the Artifacts host in `project:*` and `workspace:*` remotes | E2 |
| `artifacts-mirror.mjs` | Every repo in one Artifacts namespace (mirror clone, mirror push, ref comparison) | E3 |

Run each with `--dry-run` first, then without, then with `--verify`. Each script's
header lists the environment variables it reads and the token permissions it needs.

## Handling credentials

- Tokens are read from environment variables only. Set them from a password
  manager in the shell that runs the script, for example `read -rs SOURCE_CF_API_TOKEN && export SOURCE_CF_API_TOKEN`,
  so they never land in shell history or on a command line.
- The scripts send tokens only in the `Authorization` header to
  `api.cloudflare.com`, and git receives its short-lived repo token through a
  credential helper that reads the child process environment. No token is ever
  put in a URL, an argument, a file or the output.
- Output is prefixes, repo names and counts. Values are never printed.
- Use the short-lived migration tokens from the plan and revoke them afterwards.
