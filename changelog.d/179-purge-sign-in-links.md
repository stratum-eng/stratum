### Changed
- **Sign-in link rows are deleted an hour after they expire.** Each row keeps the email, username and invite code the link was sent for, and none was ever deleted. An hourly job now removes links an hour past expiry, used or not.
