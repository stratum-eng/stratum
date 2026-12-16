/**
 * Model identifiers a policy may name (`llm.model`, `review.verifyModel`).
 * Generous for every provider's identifiers
 * (`@cf/meta/llama-4-scout-17b-16e-instruct`, `anthropic/claude-sonnet-4-5`)
 * and short enough that the value cannot become a payload in its own right.
 */
export const MAX_MODEL_LENGTH = 128;

/** Model identifiers across the providers: slugs with `/`, `.`, `:`, `@`, `-`, `_`. */
export const MODEL_PATTERN = /^[A-Za-z0-9._:@/-]+$/;

/** Whether `model`, already trimmed, is one a policy may name. */
export function isUsableModelId(model: string): boolean {
  return model.length > 0 && model.length <= MAX_MODEL_LENGTH && MODEL_PATTERN.test(model);
}
