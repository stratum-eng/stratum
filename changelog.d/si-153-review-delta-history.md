### Fixed
- **A follow-up review no longer guesses at a catch-up merge it can't see.** When the history read for a follow-up AI review couldn't show whether the default branch had been merged in, the review treated it as merged and could leave out a file the change put back as the default branch has it. It now reviews the whole change in that case (SI-153).
