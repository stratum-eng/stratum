### Added
- **A weekly list of the AI review findings people marked Useful or Wrong.**
  Each Monday the instance adds a comment to the standing issue "Review
  findings marked this week" in `OPS_ALERT_PROJECT`: one line per marked
  finding from the week just ended, grouped by mark, with the project, a link to
  the change, the file and line, the severity, the model and any note, up to
  100 lines. It is the place to start before `npm run eval:candidates`, with no
  token or checkout needed. Findings on private projects are shown only for the
  ops project and the projects named in the new `REVIEW_EVAL_SOURCE_PROJECTS`
  var; other private projects' marks are counted with nothing about them shown.
  Nothing runs without `OPS_ALERT_PROJECT`.
