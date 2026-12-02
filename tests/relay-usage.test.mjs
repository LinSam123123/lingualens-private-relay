import assert from 'node:assert/strict';
import test from 'node:test';
import { enforceRelayUsageLimits, fetchRelayUsage, normalizeRelayUsageLimits, parseRelayUsage } from '../src/background/relay-usage.ts';

test('usage follows the actual charge and never treats list-price cost as spending', () => {
  assert.deepEqual(parseRelayUsage({
    usage: { total: { actual_cost: 0.125, cost: 0.5, total_tokens: 20_000 } },
    quota: { unit: 'USD', used: 0.125, remaining: 4 },
  }), { actualCostUsd: 0.125, totalTokens: 20_000, remainingUsd: 4 });
  assert.deepEqual(parseRelayUsage({
    usage: { total: { cost: 5, total_tokens: 13 } }, unit: 'USD', remaining: -1,
  }), { actualCostUsd: null, totalTokens: 13, remainingUsd: null });
  assert.equal(parseRelayUsage({ unit: 'USD', balance: -1 }).remainingUsd, 0);
  assert.deepEqual(normalizeRelayUsageLimits({ usd: -1, tokens: 1.5 }), { usd: 0, tokens: 0 });
});

test('limits use either threshold and fail closed if the requested metric is absent', async (t) => {
  const relay = { baseUrl: 'https://relay.test/v1', apiKey: 'mock-only' };
  let calls = 0;
  let body = { usage: { total: { actual_cost: 0.25, total_tokens: 900 } } };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls++;
    assert.equal(url, 'https://relay.test/v1/usage');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer mock-only');
    return Response.json(body);
  });
  await enforceRelayUsageLimits(relay, { usd: 0, tokens: 0 });
  assert.equal(calls, 0);
  await enforceRelayUsageLimits(relay, { usd: 1, tokens: 1000 });
  await assert.rejects(enforceRelayUsageLimits(relay, { usd: 0.25, tokens: 1000 }), /RELAY_USAGE_LIMIT_REACHED/);
  await assert.rejects(enforceRelayUsageLimits(relay, { usd: 1, tokens: 900 }), /RELAY_USAGE_LIMIT_REACHED/);
  body = { usage: { total: { total_tokens: 900 } } };
  await assert.rejects(enforceRelayUsageLimits(relay, { usd: 1, tokens: 0 }), /RELAY_USAGE_UNAVAILABLE/);
  body = { unit: 'USD', balance: 0, usage: { total: { actual_cost: 0.25, total_tokens: 900 } } };
  await assert.rejects(enforceRelayUsageLimits(relay, { usd: 1, tokens: 0 }), /RELAY_USAGE_LIMIT_REACHED/);
  body = { error: 'Unsupported' };
  await assert.rejects(enforceRelayUsageLimits(relay, { usd: 1, tokens: 0 }), /RELAY_USAGE_UNAVAILABLE/);
});

test('concurrent checks share an in-flight read for the same key only', async (t) => {
  const keys = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    keys.push(options.headers.Authorization);
    return Response.json({ usage: { total: { total_tokens: 4 } } });
  });
  const base = 'https://relay.test/api/v1';
  await Promise.all([fetchRelayUsage(base, 'old'), fetchRelayUsage(base, 'old'), fetchRelayUsage(base, 'new')]);
  await fetchRelayUsage(base, 'old');
  assert.deepEqual(keys, ['Bearer old', 'Bearer new', 'Bearer old']);
});
