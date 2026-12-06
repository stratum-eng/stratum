### Changed
- **`reasoningEffort` reaches Anthropic too.** An `llm` evaluator on your own Anthropic key now
  sends it as Anthropic's effort setting; `none` is sent as `low`, since current Claude models
  cannot turn their thinking off.
