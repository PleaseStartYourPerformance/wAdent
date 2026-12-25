import type Anthropic from '@anthropic-ai/sdk';

/** Peak prices in yuan per million tokens; off-peak is half. Source: api-docs.deepseek.com, December 2026. */
const PRICES: Record<string, { hit: number; miss: number; output: number }> = {
  'deepseek-flash': { hit: 0.04, miss: 2, output: 8 },
  'deepseek-v4-pro': { hit: 0.3, miss: 9, output: 27 },
};

/** Beijing time, Monday to Friday, 9–12 and 14–18. Public holidays are not known here, so the result is an estimate. */
export function isPeak(now: Date): boolean {
  const beijing = new Date(now.getTime() + 8 * 3600_000);
  const hour = beijing.getUTCHours();
  const day = beijing.getUTCDay();
  return day >= 1 && day <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
}

/** Estimated cost in yuan, or null when the price of this service is not known. */
export function estimateCost(baseUrl: string, model: string, u: Anthropic.Usage, now = new Date()): number | null {
  const p = URL.parse(baseUrl)?.hostname === 'api.deepseek.com' ? PRICES[model] : undefined;
  if (!p) return null;
  const miss = u.input_tokens + (u.cache_creation_input_tokens ?? 0);
  const full = ((u.cache_read_input_tokens ?? 0) * p.hit + miss * p.miss + u.output_tokens * p.output) / 1e6;
  return isPeak(now) ? full : full / 2;
}
