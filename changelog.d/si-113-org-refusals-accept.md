### Fixed
- **Org passkey and network refusals respect `text/html;q=0`.** The "second factor required" and "network not allowed" refusals now pick their HTML page by the same `Accept` rule as other error pages: a client that marks HTML as not acceptable, or sends a type that only starts with `text/html`, gets the JSON refusal. Both are still a `403` refusal either way.
