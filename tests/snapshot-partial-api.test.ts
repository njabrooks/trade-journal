import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('Deribit snapshot completeness', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubEnv('DERIBIT_CLIENT_ID', 'test-client');
    vi.stubEnv('DERIBIT_CLIENT_SECRET', 'test-secret');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('rejects a partial currency capture after retries instead of returning the successful currencies', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/auth')) return new Response(JSON.stringify({ result: { access_token: 'test-token', expires_in: 3600 } }));
      if (url.searchParams.get('currency') === 'ETH') return new Response('unavailable', { status: 503 });
      return new Response(JSON.stringify({ result: { currency: url.searchParams.get('currency'), equity: 0, balance: 0 } }));
    }));
    const { fetchAllAccountSummaries } = await import('../src/lib/ingestion/deribit/api');
    const result = fetchAllAccountSummaries(true).catch(error => error);
    await vi.runAllTimersAsync();
    expect(await result).toBeInstanceOf(Error);
  });

  it('rejects partial USD pricing after retries instead of accepting an incomplete price map', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (new URL(input).searchParams.get('index_name') === 'eth_usd') return new Response('unavailable', { status: 503 });
      return new Response(JSON.stringify({ result: { index_price: 100 } }));
    }));
    const { fetchAllIndexPrices } = await import('../src/lib/ingestion/deribit/api');
    const result = fetchAllIndexPrices(true).catch(error => error);
    await vi.runAllTimersAsync();
    expect(await result).toBeInstanceOf(Error);
  });
});
