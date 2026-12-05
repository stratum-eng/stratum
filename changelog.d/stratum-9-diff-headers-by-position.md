### Fixed
- **A change no longer counts as editing merge-protection config because its content shows a
  policy file's diff.** The check matched `diff --git a/.stratum/policy.yaml b/.stratum/policy.yaml`
  anywhere in the diff, so a test fixture or a doc containing that line flagged the change: it then
  needed a human approval, could not be force-merged, and could not be promoted by an agent. The
  check now reads only the diff's real file headers, by the position rule the secret scanner has
  used since #296, and also sees a protected file that is deleted. The `diff` evaluator reads files
  and changed lines the same way, so file content shaped like a `+++ b/…` header is no longer taken
  for a file the change adds (and matched against `forbiddenPatterns`), and lines of content that
  begin `++` or `--` are now counted toward `maxLines`.
