### Fixed
- **Promoting two changes at once no longer disconnects your GitHub account.** When your GitHub token had just expired and two promotions renewed it at the same moment, the slower one could reuse the already-spent renewal and remove a connection that still worked, so later pull requests opened as the Stratum app until you connected again. Now the slower promotion uses the renewed token.
