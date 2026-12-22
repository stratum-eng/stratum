### Changed
- **Download your data:** the `projects` section reads only as many project records as it writes, plus one to tell whether there are more, instead of every project in the account's namespace. Past 5,000 projects it holds the first 5,000 by name, newest first.
