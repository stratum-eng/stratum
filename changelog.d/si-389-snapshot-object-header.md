### Fixed
- **Repo backups now store each object with its git header**, so a restore
  passes the hash check. Objects a clone holds come out of a packfile as bare
  content, and the backup and staged-tree code took them that way, so a
  restore of those backups stopped on the first one. Restore also repairs
  backups taken before this fix: for each stored object it finds the object
  type whose header makes the bytes hash to the object's id, so the existing
  backups restore as they are.
