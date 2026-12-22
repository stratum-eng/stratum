### Changed
- **The review eval's launch-bar set has 30 expected findings, not 23.** The unlisted findings of a three-round GPT-6 Luna run were triaged by hand: seven real ones on the bar cases (and two on #328) are now expected, one of which makes `pr-495-d3d04f7` a case that should fail, and six wrong ones are now known false alarms. Earlier bar scores are out of 23.
