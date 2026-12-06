### Added
- **`llm` evaluators take `maxOutputTokens` and `reasoningEffort`.** A model that reasons
  before it answers spends its thinking from the output budget, so the default of 3,000
  tokens could leave it nothing for the verdict. `maxOutputTokens` raises it (500 to 32,000),
  and `reasoningEffort` (`none`, `low`, `medium`, `high`) sets how hard the model thinks on
  Workers AI and OpenAI-compatible providers. Both are reserved against the AI review
  allowance like the rest of the call.
