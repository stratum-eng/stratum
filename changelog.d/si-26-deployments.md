### Changed
- **Deployments read like the rest of Stratum (SI-26).** Dates use the shared
  format ("5h ago", then "Dec 5, 2026") with the exact UTC time on hover, in
  place of raw ISO timestamps. Statuses and targets are words ("Pending
  approval", "Cloudflare Workers") in the shared status colours. The list is
  one row per deployment that stacks on a phone instead of a seven-column
  table that ran off it, and names the change each deployment shipped. The
  detail page is titled "Deploy of worker to Cloudflare Workers", headed
  "worker deploy" with its status, leads with a failure's reason, links the
  change by its title, and names who started and approved it instead of
  "system" or an id.
