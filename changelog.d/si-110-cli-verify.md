### Changed
- **`stratum commit` checks what landed.** After each commit the CLI compares the server's `landed` answer with what was staged, path by path: each file's blob id, and that each deletion and rename source is gone. A match ends the output with `verified`; a mismatch, such as a binary file that did not survive the trip as text, stops the command and lists the paths that differ.
