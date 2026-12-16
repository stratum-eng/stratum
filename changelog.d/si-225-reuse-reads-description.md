### Fixed
- **Editing a change's title or description gets a fresh AI review.** A re-run at the same commit used to reuse the last AI review even after the description was edited, so no model read the new words. The review's identity now includes the title and description it read; a re-run after an edit reviews again, and an unchanged change still reuses its review at no cost.
