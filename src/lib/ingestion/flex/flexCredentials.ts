/**
 * Flex token resolution and log redaction.
 *
 * Token resolution order:
 *   1. IBKR_FLEX_TOKEN_<CONFIG_KEY> (direct env var wins over the JSON map)
 *   2. IBKR_FLEX_TOKENS JSON entry for that CONFIG_KEY
 *      (Actions cannot inject a dynamic set of secrets, so one JSON secret
 *      carries every per-config token. A direct variable still wins.)
 *   3. Legacy flex_query_configs.flex_token, with a deprecation warning
 *   4. IBKR_FLEX_TOKEN fallback
 *
 * Do not import this module from a client component. Token lookup uses
 * dynamic env access so a literal process.env.IBKR_FLEX_TOKEN is not inlined.
 */

import {
  FLEX_TOKEN_FALLBACK_ENV,
  FLEX_TOKEN_MAP_ENV,
  flexConfigKeyFromId,
  flexTokenEnvVarName,
} from './flexConfigKey';

export type FlexTokenSource = 'env' | 'database' | 'fallback' | 'missing';
export type FlexTokenPackaging = 'variable' | 'map';

export interface FlexSecretMaterial {
  tokens?: Array<string | null | undefined>;
  queryIds?: Array<string | null | undefined>;
}

export interface FlexTokenResolution {
  token: string | undefined;
  source: FlexTokenSource;
  envVarName: string | null;
  envPackaging: FlexTokenPackaging | null;
  deprecationWarning: string | null;
  mapWarning: string | null;
}

type Env = Record<string, string | undefined>;

function nonEmpty(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function uniqueNonEmpty(values: Array<string | null | undefined> | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values ?? []) {
    const token = nonEmpty(value);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out.sort((a, b) => b.length - a.length);
}

const BOUNDARY = /[^A-Za-z0-9]/;

/** Replace needle only when it is not embedded in a longer id or word. */
function replaceBounded(haystack: string, needle: string, replacement: string): string {
  if (!needle) return haystack;
  let result = '';
  let i = 0;
  while (i < haystack.length) {
    const at = haystack.indexOf(needle, i);
    if (at === -1) {
      result += haystack.slice(i);
      break;
    }
    const beforeOk = at === 0 || BOUNDARY.test(haystack[at - 1]);
    const afterIndex = at + needle.length;
    const afterOk = afterIndex >= haystack.length || BOUNDARY.test(haystack[afterIndex]);
    if (beforeOk && afterOk) {
      result += haystack.slice(i, at) + replacement;
      i = afterIndex;
    } else {
      result += haystack.slice(i, at + 1);
      i = at + 1;
    }
  }
  return result;
}

/**
 * Show the last 3 characters when the id is long enough, otherwise the last 2.
 * Ids shorter than 3 are fully masked so the log does not reveal the whole value.
 */
export function maskQueryId(queryId: string): string {
  if (queryId.length >= 6) return `***${queryId.slice(-3)}`;
  if (queryId.length >= 3) return `***${queryId.slice(-2)}`;
  return '***';
}

export function redactFlexSecrets(input: string, secrets: FlexSecretMaterial): string {
  let out = input;
  for (const token of uniqueNonEmpty(secrets.tokens)) {
    out = replaceBounded(out, token, '***REDACTED***');
    const encoded = encodeURIComponent(token);
    if (encoded !== token) out = replaceBounded(out, encoded, '***REDACTED***');
  }
  for (const queryId of uniqueNonEmpty(secrets.queryIds)) {
    if (queryId.length < 3) continue;
    const masked = maskQueryId(queryId);
    out = replaceBounded(out, queryId, masked);
    const encoded = encodeURIComponent(queryId);
    if (encoded !== queryId) out = replaceBounded(out, encoded, masked);
  }
  return out;
}

export function redactUnknown(
  value: unknown,
  secrets: FlexSecretMaterial,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): unknown {
  if (depth > 8) return '[Truncated]';
  if (typeof value === 'string') return redactFlexSecrets(value, secrets);
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value;
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactFlexSecrets(value.message, secrets),
      stack: value.stack ? redactFlexSecrets(value.stack, secrets) : undefined,
      cause: redactUnknown(value.cause, secrets, seen, depth + 1),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, secrets, seen, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = redactUnknown(child, secrets, seen, depth + 1);
  }
  return out;
}

function readMappedToken(
  raw: string | undefined,
  configKey: string,
  envVarName: string,
): { token?: string; warning?: string } {
  const text = nonEmpty(raw);
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { warning: `${FLEX_TOKEN_MAP_ENV} is not valid JSON. Ignoring it.` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      warning: `${FLEX_TOKEN_MAP_ENV} must be a JSON object of CONFIG_KEY to token. Ignoring it.`,
    };
  }
  const record = parsed as Record<string, unknown>;
  const value = Object.prototype.hasOwnProperty.call(record, configKey)
    ? record[configKey]
    : Object.prototype.hasOwnProperty.call(record, envVarName)
      ? record[envVarName]
      : undefined;
  if (typeof value === 'undefined' || value === null) return {};
  if (typeof value !== 'string') {
    return {
      warning: `${FLEX_TOKEN_MAP_ENV} entry for ${configKey} is not a string. Ignoring it.`,
    };
  }
  const token = nonEmpty(value);
  return token ? { token } : {};
}

export function resolveFlexToken(input: {
  configId?: string | null;
  databaseToken?: string | null;
  env?: Env;
}): FlexTokenResolution {
  const env = input.env ?? process.env;
  const configKey = flexConfigKeyFromId(input.configId);
  const envVarName = configKey ? flexTokenEnvVarName(configKey) : null;

  let mapWarning: string | null = null;
  let envToken: string | undefined;
  let envPackaging: FlexTokenPackaging | null = null;

  if (envVarName && configKey) {
    const direct = nonEmpty(env[envVarName]);
    if (direct) {
      envToken = direct;
      envPackaging = 'variable';
    }
    const mapped = readMappedToken(env[FLEX_TOKEN_MAP_ENV], configKey, envVarName);
    if (mapped.warning) mapWarning = mapped.warning;
    if (!envToken && mapped.token) {
      envToken = mapped.token;
      envPackaging = 'map';
    }
  } else if (nonEmpty(env[FLEX_TOKEN_MAP_ENV])) {
    const mapped = readMappedToken(env[FLEX_TOKEN_MAP_ENV], '', '');
    if (mapped.warning) mapWarning = mapped.warning;
  }

  if (envToken && envVarName && envPackaging) {
    return {
      token: envToken,
      source: 'env',
      envVarName,
      envPackaging,
      deprecationWarning: null,
      mapWarning,
    };
  }

  const databaseToken = nonEmpty(input.databaseToken);
  if (databaseToken) {
    const deprecationWarning =
      envVarName && configKey
        ? `DEPRECATION: flex_query_configs.flex_token is still supplying the Flex token for ${envVarName}. Set ${envVarName} or add ${configKey} to ${FLEX_TOKEN_MAP_ENV}. The database value is still being used.`
        : 'DEPRECATION: flex_query_configs.flex_token is still supplying the Flex token. The config id is not a UUID, so IBKR_FLEX_TOKEN_<CONFIG_KEY> was not checked. The database value is still being used.';
    return {
      token: databaseToken,
      source: 'database',
      envVarName,
      envPackaging: null,
      deprecationWarning,
      mapWarning,
    };
  }

  const fallback = nonEmpty(env[FLEX_TOKEN_FALLBACK_ENV]);
  if (fallback) {
    return {
      token: fallback,
      source: 'fallback',
      envVarName,
      envPackaging: null,
      deprecationWarning: null,
      mapWarning,
    };
  }

  return {
    token: undefined,
    source: 'missing',
    envVarName,
    envPackaging: null,
    deprecationWarning: null,
    mapWarning,
  };
}

export function describeFlexTokenResolution(resolution: FlexTokenResolution): {
  sourceLine: string;
  warnings: string[];
} {
  const warnings = [resolution.mapWarning, resolution.deprecationWarning].filter(
    (line): line is string => Boolean(line),
  );
  let sourceLine: string;
  if (resolution.source === 'env' && resolution.envVarName) {
    const via = resolution.envPackaging === 'map' ? ` via ${FLEX_TOKEN_MAP_ENV}` : '';
    sourceLine = `Flex token source: env (${resolution.envVarName}${via})`;
  } else if (resolution.source === 'database') {
    sourceLine = 'Flex token source: database (flex_query_configs.flex_token, deprecated)';
  } else if (resolution.source === 'fallback') {
    sourceLine = `Flex token source: fallback (${FLEX_TOKEN_FALLBACK_ENV})`;
  } else {
    sourceLine = 'Flex token source: missing';
  }
  return { sourceLine, warnings };
}

/** Fields for the SendRequest log line. The live request URL is separate and stays intact. */
export function flexRequestLogFields(args: {
  url: string;
  baseUrl: string;
  queryId: string;
  token: string;
  waitMs: number;
  extraTokens?: Array<string | null | undefined>;
}): { url: string; baseUrl: string; queryId: string; waitMs: number } {
  const secrets: FlexSecretMaterial = {
    tokens: [args.token, ...(args.extraTokens ?? [])],
    queryIds: [args.queryId],
  };
  return {
    url: redactFlexSecrets(args.url, secrets),
    baseUrl: args.baseUrl,
    queryId: maskQueryId(args.queryId),
    waitMs: args.waitMs,
  };
}
