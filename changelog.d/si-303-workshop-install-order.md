### Security
- **The workshop installs dependencies only after it drops root.** In the role job, `npm ci` now runs after the Stratum relay and the command sandbox are set up and sudo is removed, with lifecycle scripts off; only `@biomejs/biome`, `esbuild` and `workerd` run their install scripts, through `npm rebuild`.
