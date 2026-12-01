/**
 * Stable, non-secret identifier for a flex_query_configs row.
 *
 * CONFIG_KEY = "ID_" + the row UUID with hyphens removed, uppercased.
 * The per-config Flex token variable is IBKR_FLEX_TOKEN_<CONFIG_KEY>.
 *
 * Derived from the primary key so resolving a token does not need a new
 * column. A missing column would break Drizzle's full-row select before any
 * migration ran, and ingestion has to keep working before the new secrets exist.
 *
 * This module does not read the environment. Client code can import it to
 * display the variable name.
 */

export const FLEX_TOKEN_ENV_PREFIX = 'IBKR_FLEX_TOKEN_';
/** JSON object of CONFIG_KEY (or the full env var name) to token. Actions bundle. */
export const FLEX_TOKEN_MAP_ENV = 'IBKR_FLEX_TOKENS';
/** Legacy single-token fallback, already wired in the Flex workflow. */
export const FLEX_TOKEN_FALLBACK_ENV = 'IBKR_FLEX_TOKEN';

const CONFIG_KEY_PATTERN = /^ID_[0-9A-F]{32}$/;

export function flexConfigKeyFromId(id: string | null | undefined): string | null {
  if (!id) return null;
  const hex = id.replace(/-/g, '').toUpperCase();
  if (!/^[0-9A-F]{32}$/.test(hex)) return null;
  return `ID_${hex}`;
}

export function flexTokenEnvVarName(configKey: string): string {
  if (!CONFIG_KEY_PATTERN.test(configKey)) {
    throw new Error('Invalid Flex config key');
  }
  return `${FLEX_TOKEN_ENV_PREFIX}${configKey}`;
}

export function flexTokenEnvNameForConfigId(id: string | null | undefined): string | null {
  const key = flexConfigKeyFromId(id);
  if (!key) return null;
  return flexTokenEnvVarName(key);
}

/** One listing line for operators. Never includes a token or a query id. */
export function formatFlexTokenEnvListing(row: {
  id: string;
  queryType: string;
  isActive: boolean;
}): string | null {
  const name = flexTokenEnvNameForConfigId(row.id);
  if (!name) return null;
  const state = row.isActive ? 'active' : 'inactive';
  return `${name}\t${row.queryType}\t${state}`;
}
