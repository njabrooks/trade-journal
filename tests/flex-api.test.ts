import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CSV = 'HEADER,POST,ReportDate\nDATA,POST,20261201\n';
const GENERATED = '<FlexStatementResponse><Status>Success</Status><ReferenceCode>reference</ReferenceCode><Url>https://gdcdyn.interactivebrokers.com/Universal/servlet/FlexStatementService.GetStatement</Url></FlexStatementResponse>';
const config = { flexToken: 'test-secret-token', queryId: '1234567', queryType: 'positions' as const };

describe('Flex API transport', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubEnv('IBKR_FLEX_BASE_URL', 'https://www.interactivebrokers.com/Universal/servlet');
    vi.stubEnv('IBKR_FLEX_WAIT_MS', '0');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('migrates the deployed legacy setting and ignores the obsolete returned URL', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(GENERATED))
      .mockResolvedValueOnce(new Response(CSV, { headers: { 'content-type': 'text/csv' } }));
    vi.stubGlobal('fetch', fetchMock);
    const { fetchFlexQuery } = await import('../src/lib/ingestion/flex/api');
    const pending = fetchFlexQuery(config);
    await vi.runAllTimersAsync();
    expect((await pending).csv).toBe(CSV);
    const urls = fetchMock.mock.calls.map(([url]) => new URL(url));
    expect(urls.map(u => u.origin + u.pathname)).toEqual([
      'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest',
      'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement',
    ]);
    expect(urls[1].searchParams.get('q')).toBe('reference');
  });

  it('paces rapid failed requests sharing a token, including concurrent callers', async () => {
    const starts: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => {
      starts.push(Date.now());
      return new Response('<FlexStatementResponse><ErrorCode>1001</ErrorCode><ErrorMessage>Statement could not be generated at this time.</ErrorMessage></FlexStatementResponse>');
    }));
    const { fetchFlexQuery } = await import('../src/lib/ingestion/flex/api');
    const pending = Promise.allSettled([
      fetchFlexQuery(config),
      fetchFlexQuery({ ...config, queryId: '7654321' }),
      fetchFlexQuery(config),
    ]);
    await vi.runAllTimersAsync();
    expect((await pending).every(r => r.status === 'rejected')).toBe(true);
    expect(starts).toHaveLength(3);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(6100);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(6100);
  });

  it('does not misclassify a valid CSV containing an invalidation label as an error page', async () => {
    const csv = 'HEADER,POST,Description\nDATA,POST,Invalidation hedge\n';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(GENERATED))
      .mockResolvedValueOnce(new Response(csv)));
    const { fetchFlexQuery } = await import('../src/lib/ingestion/flex/api');
    const pending = fetchFlexQuery(config);
    await vi.runAllTimersAsync();
    expect((await pending).csv).toBe(csv);
  });

  it('keeps pending requests spaced when a busy process delays timer callbacks', async () => {
    const starts: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => {
      starts.push(Date.now());
      return new Response('<ErrorMessage>Statement could not be generated at this time.</ErrorMessage>');
    }));
    const { fetchFlexQuery } = await import('../src/lib/ingestion/flex/api');
    const pending = Promise.allSettled([
      fetchFlexQuery(config), fetchFlexQuery(config), fetchFlexQuery(config),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    // Run due callbacks without yielding to promise continuations between them.
    vi.advanceTimersByTime(13000);
    await vi.runAllTimersAsync();
    await pending;
    expect(starts).toHaveLength(3);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(6100);
  });

  it('rejects an XML retrieval error without returning it as report data', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(GENERATED))
      .mockResolvedValueOnce(new Response('<FlexStatementResponse><ErrorCode>1019</ErrorCode><ErrorMessage>Statement generation in progress.</ErrorMessage></FlexStatementResponse>')));
    const { fetchFlexQuery } = await import('../src/lib/ingestion/flex/api');
    const pending = fetchFlexQuery(config).catch(e => e);
    await vi.runAllTimersAsync();
    expect((await pending).message).toContain('Statement generation in progress');
  });

  it('uses the documented default and paces retrieval as well as generation', async () => {
    vi.stubEnv('IBKR_FLEX_BASE_URL', '');
    const starts: number[] = [];
    const fetchMock = vi.fn<typeof fetch>(async () => {
      starts.push(Date.now());
      return new Response(starts.length === 1 ? GENERATED : CSV);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { fetchFlexQuery } = await import('../src/lib/ingestion/flex/api');
    const pending = fetchFlexQuery(config);
    await vi.runAllTimersAsync();
    await pending;
    expect(new URL(fetchMock.mock.calls[0][0] as string).hostname).toBe('ndcdyn.interactivebrokers.com');
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(6100);
  });

  it('does not retrieve using a query ID when generation returns no reference', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('<FlexStatementResponse><Status>Success</Status></FlexStatementResponse>'));
    vi.stubGlobal('fetch', fetchMock);
    const { fetchFlexQuery } = await import('../src/lib/ingestion/flex/api');
    await expect(fetchFlexQuery(config)).rejects.toThrow('neither a reference code nor CSV');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
