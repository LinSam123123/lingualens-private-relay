import type { RelayUsageLimits, RelayUsageSummary } from '../shared/types';
import { endpointUrl } from '../shared/url-policy.ts';

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function nonnegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function normalizeRelayUsageLimits(value: unknown): RelayUsageLimits {
  const limits = record(value);
  return {
    usd: nonnegative(limits?.usd) ?? 0,
    tokens: Number.isSafeInteger(limits?.tokens) ? nonnegative(limits?.tokens) ?? 0 : 0,
  };
}

export function parseRelayUsage(value: unknown): RelayUsageSummary {
  const root = record(value);
  const total = record(record(root?.usage)?.total);
  const quota = record(root?.quota);
  const actualCostUsd = nonnegative(total?.actual_cost)
    ?? (quota?.unit === 'USD' ? nonnegative(quota.used) : null);
  const totalTokens = Number.isSafeInteger(total?.total_tokens) ? nonnegative(total?.total_tokens) : null;
  const wallet = root?.balance;
  const remainingUsd = (quota?.unit === 'USD' ? nonnegative(quota.remaining) : null)
    ?? (root?.unit === 'USD'
      ? typeof wallet === 'number' && Number.isFinite(wallet) ? Math.max(0, wallet) : nonnegative(root.remaining)
      : null);
  if (root?.isValid === false || (actualCostUsd === null && totalTokens === null && remainingUsd === null)) {
    throw new Error('RELAY_USAGE_UNAVAILABLE');
  }
  return { actualCostUsd, totalTokens, remainingUsd };
}

const pending = new Map<string, Promise<RelayUsageSummary>>();

export async function fetchRelayUsage(baseUrl: string, key: string | undefined): Promise<RelayUsageSummary> {
  if (!key) throw new Error('NO_API_KEY');
  try {
    const url = endpointUrl(baseUrl, 'usage');
    const identity = JSON.stringify([url, key]);
    const existing = pending.get(identity);
    if (existing) return await existing;
    const request = (async () => {
      const response = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(6_000),
      });
      if (!response.ok) throw new Error('RELAY_USAGE_UNAVAILABLE');
      return parseRelayUsage(await response.json());
    })();
    pending.set(identity, request);
    try {
      return await request;
    } finally {
      pending.delete(identity);
    }
  } catch {
    throw new Error('RELAY_USAGE_UNAVAILABLE');
  }
}

export async function enforceRelayUsageLimits(
  config: { baseUrl: string; apiKey?: string },
  limits: RelayUsageLimits | undefined,
): Promise<void> {
  if (!limits || !(limits.usd || limits.tokens)) return;
  const usage = await fetchRelayUsage(config.baseUrl, config.apiKey);
  if ((limits.usd && usage.actualCostUsd !== null && usage.actualCostUsd >= limits.usd)
    || (limits.tokens && usage.totalTokens !== null && usage.totalTokens >= limits.tokens)
    || usage.remainingUsd === 0) {
    throw new Error('RELAY_USAGE_LIMIT_REACHED');
  }
  if ((limits.usd && usage.actualCostUsd === null) || (limits.tokens && usage.totalTokens === null)) {
    throw new Error('RELAY_USAGE_UNAVAILABLE');
  }
}
