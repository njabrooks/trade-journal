import { describe, expect, it } from 'vitest';
import {
  flexConfigKeyFromId,
  flexTokenEnvNameForConfigId,
  flexTokenEnvVarName,
  formatFlexTokenEnvListing,
} from '../flexConfigKey';
import {
  describeFlexTokenResolution,
  flexRequestLogFields,
  maskQueryId,
  redactFlexSecrets,
  redactUnknown,
  resolveFlexToken,
} from '../flexCredentials';

const CONFIG_ID = '01234567-89ab-cdef-0123-456789abcdef';
const CONFIG_KEY = 'ID_0123456789ABCDEF0123456789ABCDEF';
const ENV_VAR = `IBKR_FLEX_TOKEN_${CONFIG_KEY}`;
const QUERY_ID = '9988776655';
const DIRECT = 'direct-token-value';
const FROM_MAP = 'map-token-value';
const FROM_DB = 'db-token-value';
const FALLBACK = 'fallback-token-value';

describe('maskQueryId', () => {
  it('shows the last 3 characters for a normal query id', () => {
    expect(maskQueryId(QUERY_ID)).toBe('***655');
  });

  it('shows the last 2 characters for a short id and hides a tiny one', () => {
    expect(maskQueryId('ab12')).toBe('***12');
    expect(maskQueryId('abc')).toBe('***bc');
    expect(maskQueryId('xy')).toBe('***');
  });
});

describe('redactFlexSecrets', () => {
  it('masks the token and the query id in a request URL, including the encoded form', () => {
    const token = 'tok/en+value';
    const queryId = 'qry/id+99';
    const url =
      'https://example.test/FlexStatementService.SendRequest' +
      `?t=${encodeURIComponent(token)}&q=${encodeURIComponent(queryId)}&v=3` +
      `&again=${token}`;
    const redacted = redactFlexSecrets(url, { tokens: [token], queryIds: [queryId] });

    expect(redacted).not.toContain(token);
    expect(redacted).not.toContain(encodeURIComponent(token));
    expect(redacted).not.toContain(queryId);
    expect(redacted).not.toContain(encodeURIComponent(queryId));
    expect(redacted).toContain('***REDACTED***');
    expect(redacted).toContain(maskQueryId(queryId));
  });

  it('does not mask a longer id that merely contains the query id', () => {
    const redacted = redactFlexSecrets(`ref=9988776655999 q=${QUERY_ID}`, {
      queryIds: [QUERY_ID],
    });
    expect(redacted).toContain('ref=9988776655999');
    expect(redacted).toContain('q=***655');
    expect(redacted).not.toContain(`q=${QUERY_ID}`);
  });

  it('redacts nested log payloads and error messages', () => {
    const error = new Error(`Flex API failed for query ${QUERY_ID} token ${DIRECT}`);
    const payload = redactUnknown(
      { url: `https://example.test/?t=${DIRECT}&q=${QUERY_ID}`, error },
      { tokens: [DIRECT], queryIds: [QUERY_ID] },
    );
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(DIRECT);
    expect(serialized).not.toContain(QUERY_ID);
    expect(serialized).toContain('***REDACTED***');
    expect(serialized).toContain('***655');
  });
});

describe('flexRequestLogFields', () => {
  it('logs a masked query id and a redacted token', () => {
    const token = 'synthetic-flex-token-aaa';
    const url =
      'https://example.test/FlexStatementService.SendRequest' +
      `?t=${encodeURIComponent(token)}&q=${encodeURIComponent(QUERY_ID)}&v=3`;
    const fields = flexRequestLogFields({
      url,
      baseUrl: 'https://example.test',
      queryId: QUERY_ID,
      token,
      waitMs: 3000,
    });
    const serialized = JSON.stringify(fields);

    expect(fields.queryId).toBe('***655');
    expect(fields.url).toContain('t=***REDACTED***');
    expect(fields.url).toContain('q=***655');
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(QUERY_ID);
    expect(url).toContain(token);
    expect(url).toContain(QUERY_ID);
  });
});

describe('flex config key', () => {
  it('derives a stable env var name from the config UUID', () => {
    expect(flexConfigKeyFromId(CONFIG_ID)).toBe(CONFIG_KEY);
    expect(flexConfigKeyFromId(CONFIG_ID.toUpperCase())).toBe(CONFIG_KEY);
    expect(flexTokenEnvVarName(CONFIG_KEY)).toBe(ENV_VAR);
    expect(flexTokenEnvNameForConfigId(CONFIG_ID)).toBe(ENV_VAR);
    expect(flexConfigKeyFromId('not-a-uuid')).toBeNull();
    expect(flexTokenEnvNameForConfigId('not-a-uuid')).toBeNull();
    expect(() => flexTokenEnvVarName('positions')).toThrow(/Invalid Flex config key/);
  });

  it('formats a listing line without a token or query id column', () => {
    expect(
      formatFlexTokenEnvListing({ id: CONFIG_ID, queryType: 'positions', isActive: true }),
    ).toBe(`${ENV_VAR}\tpositions\tactive`);
    expect(
      formatFlexTokenEnvListing({ id: 'not-a-uuid', queryType: 'trades', isActive: false }),
    ).toBeNull();
  });
});

describe('resolveFlexToken', () => {
  const base = {
    configId: CONFIG_ID,
    databaseToken: FROM_DB,
  };

  it('prefers the per-config env var over the map, the database, and the fallback', () => {
    const resolution = resolveFlexToken({
      ...base,
      env: {
        [ENV_VAR]: `  ${DIRECT}  `,
        IBKR_FLEX_TOKENS: JSON.stringify({ [CONFIG_KEY]: FROM_MAP }),
        IBKR_FLEX_TOKEN: FALLBACK,
      },
    });
    const described = describeFlexTokenResolution(resolution);

    expect(resolution).toMatchObject({
      token: DIRECT,
      source: 'env',
      envVarName: ENV_VAR,
      envPackaging: 'variable',
      deprecationWarning: null,
    });
    expect(described.sourceLine).toBe(`Flex token source: env (${ENV_VAR})`);
    expect(described.warnings).toEqual([]);
    expect(described.sourceLine).not.toContain(DIRECT);
  });

  it('reads the Actions JSON map when the per-config variable is unset', () => {
    const resolution = resolveFlexToken({
      ...base,
      env: {
        IBKR_FLEX_TOKENS: JSON.stringify({ [ENV_VAR]: FROM_MAP }),
        IBKR_FLEX_TOKEN: FALLBACK,
      },
    });
    const described = describeFlexTokenResolution(resolution);

    expect(resolution.token).toBe(FROM_MAP);
    expect(resolution.source).toBe('env');
    expect(resolution.envPackaging).toBe('map');
    expect(resolution.deprecationWarning).toBeNull();
    expect(described.sourceLine).toContain('via IBKR_FLEX_TOKENS');
    expect(described.sourceLine).not.toContain(FROM_MAP);
    expect(JSON.stringify(described)).not.toContain(FROM_DB);
  });

  it('uses the legacy database column and warns, without echoing the token', () => {
    const resolution = resolveFlexToken({
      ...base,
      env: {
        IBKR_FLEX_TOKEN: FALLBACK,
      },
    });
    const described = describeFlexTokenResolution(resolution);
    const blob = JSON.stringify(described);

    expect(resolution.token).toBe(FROM_DB);
    expect(resolution.source).toBe('database');
    expect(resolution.deprecationWarning).toContain('DEPRECATION');
    expect(resolution.deprecationWarning).toContain(ENV_VAR);
    expect(resolution.deprecationWarning).toContain(CONFIG_KEY);
    expect(blob).not.toContain(FROM_DB);
    expect(blob).not.toContain(FALLBACK);
    expect(blob).not.toContain(QUERY_ID);
  });

  it('falls through an empty database value to IBKR_FLEX_TOKEN', () => {
    const resolution = resolveFlexToken({
      configId: CONFIG_ID,
      databaseToken: '   ',
      env: { IBKR_FLEX_TOKEN: FALLBACK },
    });

    expect(resolution.token).toBe(FALLBACK);
    expect(resolution.source).toBe('fallback');
    expect(resolution.deprecationWarning).toBeNull();
    expect(describeFlexTokenResolution(resolution).sourceLine).toBe(
      'Flex token source: fallback (IBKR_FLEX_TOKEN)',
    );
  });

  it('reports missing when every source is empty', () => {
    const resolution = resolveFlexToken({
      configId: CONFIG_ID,
      databaseToken: null,
      env: { [ENV_VAR]: '  ', IBKR_FLEX_TOKENS: '   ', IBKR_FLEX_TOKEN: '' },
    });

    expect(resolution.token).toBeUndefined();
    expect(resolution.source).toBe('missing');
    expect(resolution.mapWarning).toBeNull();
  });

  it('ignores a broken token map without echoing its contents', () => {
    const payload = `{"${CONFIG_KEY}": "${FROM_MAP}"`;
    const resolution = resolveFlexToken({
      ...base,
      env: { IBKR_FLEX_TOKENS: payload },
    });
    const blob = JSON.stringify(describeFlexTokenResolution(resolution));

    expect(resolution.token).toBe(FROM_DB);
    expect(resolution.source).toBe('database');
    expect(resolution.mapWarning).toBe('IBKR_FLEX_TOKENS is not valid JSON. Ignoring it.');
    expect(blob).not.toContain(FROM_MAP);
    expect(blob).not.toContain(FROM_DB);
    expect(blob).not.toContain(payload);
  });

  it('ignores a non-object token map', () => {
    const resolution = resolveFlexToken({
      configId: CONFIG_ID,
      databaseToken: null,
      env: { IBKR_FLEX_TOKENS: '["not-a-map"]', IBKR_FLEX_TOKEN: FALLBACK },
    });

    expect(resolution.token).toBe(FALLBACK);
    expect(resolution.mapWarning).toMatch(/JSON object/);
    expect(resolution.mapWarning).not.toContain('not-a-map');
  });

  it('does not let an empty map entry block the database fallback', () => {
    const resolution = resolveFlexToken({
      ...base,
      env: { IBKR_FLEX_TOKENS: JSON.stringify({ [CONFIG_KEY]: '  ' }) },
    });

    expect(resolution.token).toBe(FROM_DB);
    expect(resolution.source).toBe('database');
    expect(resolution.mapWarning).toBeNull();
  });
});
