import type Anthropic from '@anthropic-ai/sdk';

export interface Tokens {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

/** US dollars per million tokens. Cache writes are for the 5-minute cache, the only one used. */
interface ModelPrice extends Tokens {
  /** Longer prompts cost more, and the higher price covers the whole request. */
  long?: Tokens & { above: number };
}

/** https://platform.claude.com/docs/en/about-claude/pricing, checked on 2026-12-02. */
const PRICES = {
  'claude-haiku-5-5': {
    input: 0.1,
    cacheWrite: 0.125,
    cacheRead: 0.01,
    output: 0.5,
    long: { above: 100_000, input: 0.5, cacheWrite: 0.625, cacheRead: 0.05, output: 2.5 },
  },
  'claude-haiku-4-5': { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 },
  'claude-sonnet-5-5': { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
  'claude-opus-5-5': { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
} satisfies Record<string, ModelPrice>;

/** A model without a price cannot be used: its cost would not count towards the limit. */
export type Model = keyof typeof PRICES;
export const MODELS = Object.keys(PRICES) as [Model, ...Model[]];

export function countTokens(usage: Anthropic.Usage): Tokens {
  return {
    input: usage.input_tokens,
    cacheWrite: usage.cache_creation_input_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    output: usage.output_tokens,
  };
}

export function costUsd(model: Model, tokens: Tokens): number {
  const { long, ...base }: ModelPrice = PRICES[model];
  const prompt = tokens.input + tokens.cacheWrite + tokens.cacheRead;
  const price = long && prompt > long.above ? long : base;
  return (
    (tokens.input * price.input +
      tokens.cacheWrite * price.cacheWrite +
      tokens.cacheRead * price.cacheRead +
      tokens.output * price.output) /
    1_000_000
  );
}
