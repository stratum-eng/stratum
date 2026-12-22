### Added
- **Launch bar status shows review precision.** `npm run launch-bar:status`
  adds a row with production precision: the share of AI review findings marked
  Useful out of those marked Useful or Wrong, over the last four weekly reports
  (28 days), with the number of marks and the models. Below 20 marks it reads
  "not enough marks". It is shown for information; no bar is set for it.
