### Changed

- **The workshop dispatch's workflow and branch are settings.** `WORKSHOP_DISPATCH_WORKFLOW` and `WORKSHOP_DISPATCH_REF` name the workflow file and branch it starts (`workshop.yml` on `main` by default); a value that isn't a plain file or branch name stops it without a request. It still does nothing unless `WORKSHOP_DISPATCH_PROJECT` names a project on your instance, so a self-hosted deploy that copies Stratum's `wrangler.toml` makes no GitHub request (SI-234).
