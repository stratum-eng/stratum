### Changed
- **The `webhook` evaluator and the `checks` evaluator's dispatch URL must use `https://`.** A policy that names an `http://` URL now fails the webhook evaluator with "URL not allowed (Must use https)", and errors the declared checks without contacting the runner, so a change's diff never crosses the network unencrypted. Change the URL in `.stratum/policy.yaml` to `https://`.
