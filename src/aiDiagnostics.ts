import type { AIProvider } from './types';

/**
 * Turn an empty-but-successful AI response into a message a user can act on.
 *
 * Providers answer HTTP 200 with no content in three common cases: the output
 * budget was consumed by reasoning before any visible token (reasoning-by-
 * default models such as deepseek-v4.1-flash), a guardrail refused, or the
 * stream was cut. The caller would otherwise only be able to say "empty
 * result", which is what made these failures silent in the field.
 *
 * Reads the finish reason and reasoning-token count from the three response
 * shapes the plugin speaks: OpenAI-compatible (`choices[0].finish_reason`),
 * Anthropic (`stop_reason`), and Google (`candidates[0].finishReason`).
 */
export function describeEmptyResponse(
  provider: AIProvider,
  json: unknown
): string {
  const body = (json ?? {}) as any;
  const finish =
    body?.choices?.[0]?.finish_reason ??
    body?.stop_reason ??
    body?.candidates?.[0]?.finishReason ??
    undefined;
  const reasoningTokens =
    body?.usage?.completion_tokens_details?.reasoning_tokens ??
    body?.usageMetadata?.thoughtsTokenCount ??
    undefined;

  const facts = [`provider=${provider}`];
  if (finish !== undefined) facts.push(`finish_reason=${String(finish)}`);
  if (reasoningTokens !== undefined) {
    facts.push(`reasoning_tokens=${String(reasoningTokens)}`);
  }

  let message = `AI returned no content (${facts.join(', ')}).`;
  if (String(finish).toLowerCase() === 'length') {
    message +=
      ' The output budget ran out before any answer was written. Raise "Max Output Tokens" or lower the reasoning effort, then retry.';
  } else {
    message += ' Check the provider dashboard for a guardrail or quota block, then retry.';
  }
  return message;
}