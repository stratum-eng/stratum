### Changed
- **The change page uses the same status words and dates as the Changes list.**
  Its status badge reads "Needs changes", "Ready to promote", "Draft PR" and so on
  instead of the stored value, and follows the pull request once a promoted change
  is merged or closed on GitHub. Check runs read "Errored" rather than `errored`.
  Every date on the page is relative under a week ("3h ago") and written out after
  that ("Dec 5, 2026"), with the UTC time on hover. Evaluators read "Diff check" and "CI checks" there too, and their names come from
  one label map in `src/ui/format.ts`.
