### Fixed
- **Pushing to a workspace from a shallow clone works.** A push from a `git clone --depth N`
  checkout was refused with HTTP 400 ("malformed receive-pack command") because the shallow
  line git sends before its ref updates was read as a malformed command. It is now accepted
  and forwarded unchanged.
