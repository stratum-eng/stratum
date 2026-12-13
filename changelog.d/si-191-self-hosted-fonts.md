### Changed
- **The UI serves its own font.** JetBrains Mono now comes from the Worker at `/fonts/` instead of Google Fonts, so loading a page no longer sends the visitor's IP address and user agent to Google. The pages look the same: it is the same font, from the `@fontsource-variable/jetbrains-mono` package (SI-191).
