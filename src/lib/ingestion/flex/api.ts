/**
 * IBKR Flex Web Service API Client
 * 
 * Handles fetching Flex query results from IBKR Flex Web Service API
 * Documentation: https://www.interactivebrokers.com/docs/web-api/flex-web-service/using-flex-web-service/generate-the-report
 * 
 * Token resolution (see flexCredentials.ts):
 * - IBKR_FLEX_TOKEN_<CONFIG_KEY>: per-config token. CONFIG_KEY is ID_ plus the
 *   flex_query_configs UUID with hyphens removed, uppercased.
 * - IBKR_FLEX_TOKENS: JSON object of those same keys, used by GitHub Actions.
 * - flexToken on the request: legacy flex_query_configs.flex_token column.
 * - IBKR_FLEX_TOKEN: last-resort fallback.
 *
 * Other environment variables:
 * - IBKR_FLEX_POSITIONS_QUERY_ID: Default positions query ID
 * - IBKR_FLEX_TRADES_QUERY_ID: Default trades query ID
 * - IBKR_FLEX_BASE_URL: optional endpoint override; known legacy IBKR URLs are migrated automatically
 * - IBKR_FLEX_WAIT_MS: Wait time in ms before fetching results (default: 3000)
 */

import {
  describeFlexTokenResolution,
  flexRequestLogFields,
  redactFlexSecrets,
  redactUnknown,
  resolveFlexToken,
  type FlexSecretMaterial,
} from './flexCredentials';

export interface FlexQueryConfig {
  /** flex_query_configs.id. Selects IBKR_FLEX_TOKEN_<CONFIG_KEY>. */
  configId?: string;
  /** Legacy flex_query_configs.flex_token. Deprecated. Still used during migration. */
  flexToken?: string;
  queryId?: string; // Optional - will use IBKR_FLEX_POSITIONS_QUERY_ID or IBKR_FLEX_TRADES_QUERY_ID from env if not provided
  queryType: 'positions' | 'trades';
}

export interface FlexQueryResult {
  csv: string;
  contentType: string;
}

export class FlexApiError extends Error {
  constructor(message: string, public statusCode?: number, public response?: string) {
    super(message);
    this.name = 'FlexApiError';
  }
}

const FLEX_BASE_URL = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService';
// Pace both generation and retrieval conservatively within IBKR's per-token
// limit (1 request/second and 10/minute), even when errors return immediately.
// Queue concurrent callers and measure from actual wake-up time, so delayed
// timers cannot release several requests together after a busy ingestion step.
const pacingByToken = new Map<string, { nextRequestAt: number; queue: Promise<void> }>();
function paceFlexRequest(token: string): Promise<void> {
  let pacing = pacingByToken.get(token);
  if (!pacing) {
    pacing = { nextRequestAt: 0, queue: Promise.resolve() };
    pacingByToken.set(token, pacing);
  }
  const state = pacing;
  state.queue = state.queue.then(async () => {
    const waitMs = state.nextRequestAt - Date.now();
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    state.nextRequestAt = Date.now() + 6100;
  });
  return state.queue;
}

function resolveBaseUrl(configured?: string): string {
  if (!configured?.trim()) return FLEX_BASE_URL;
  const url = new URL(configured.trim());
  const knownHost = ['www.interactivebrokers.com', 'gdcdyn.interactivebrokers.com', 'ndcdyn.interactivebrokers.com'].includes(url.hostname);
  const path = url.pathname.replace(/\/$/, '');
  if (knownHost && ['/Universal/servlet', '/AccountManagement/FlexWebService'].includes(path)) {
    return FLEX_BASE_URL;
  }
  return url.toString().replace(/\/$/, '');
}

/**
 * Gets Flex API configuration from environment variables
 */
function getFlexApiConfig() {
  const baseUrl = resolveBaseUrl(process.env.IBKR_FLEX_BASE_URL);
  
  const waitMs = parseInt(process.env.IBKR_FLEX_WAIT_MS || '3000', 10);
  const defaultToken = process.env.IBKR_FLEX_TOKEN;
  const defaultPositionsQueryId = process.env.IBKR_FLEX_POSITIONS_QUERY_ID;
  const defaultTradesQueryId = process.env.IBKR_FLEX_TRADES_QUERY_ID;

  console.log('Flex API Config:', {
    baseUrl,
    waitMs,
    hasToken: !!defaultToken,
    hasPositionsQueryId: !!defaultPositionsQueryId,
    hasTradesQueryId: !!defaultTradesQueryId,
  });

  return {
    baseUrl,
    waitMs,
    defaultToken,
    defaultPositionsQueryId,
    defaultTradesQueryId,
  };
}

/**
 * Fetches Flex query results from IBKR Flex Web Service API
 * 
 * Token resolution order: per-config env var, IBKR_FLEX_TOKENS entry, legacy
 * flexToken (database column), then IBKR_FLEX_TOKEN.
 * Query id: config.queryId, else IBKR_FLEX_POSITIONS_QUERY_ID or IBKR_FLEX_TRADES_QUERY_ID.
 * IBKR_FLEX_BASE_URL default: https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService
 * IBKR_FLEX_WAIT_MS default: 3000ms
 * 
 * @param config Flex query configuration
 * @returns CSV content as string
 */
export async function fetchFlexQuery(config: FlexQueryConfig): Promise<FlexQueryResult> {
  const apiConfig = getFlexApiConfig();
  const tokenResolution = resolveFlexToken({
    configId: config.configId,
    databaseToken: config.flexToken,
  });
  const flexToken = tokenResolution.token;
  let queryId = config.queryId;
  
  // If query ID not provided, use default from env based on query type
  if (!queryId) {
    queryId = config.queryType === 'positions' 
      ? apiConfig.defaultPositionsQueryId 
      : apiConfig.defaultTradesQueryId;
  }

  if (!flexToken) {
    throw new FlexApiError(
      'FLEX_TOKEN is required. Set IBKR_FLEX_TOKEN_<CONFIG_KEY> or IBKR_FLEX_TOKENS, keep the legacy flex_token column during migration, or set IBKR_FLEX_TOKEN.'
    );
  }

  if (!queryId) {
    throw new FlexApiError(
      `QUERY_ID is required. Provide in config or set IBKR_FLEX_${config.queryType.toUpperCase()}_QUERY_ID environment variable.`
    );
  }

  // Build URL using configured base URL
  // IBKR Flex Web Service typically uses:
  // 1. SendRequest to initiate query generation
  // 2. GetStatement to retrieve the results
  // However, some endpoints may return CSV directly
  
  // Ensure base URL doesn't have trailing slash
  const baseUrl = apiConfig.baseUrl.replace(/\/$/, '');
  const sendRequestUrl = `${baseUrl}/SendRequest?t=${encodeURIComponent(flexToken)}&q=${encodeURIComponent(queryId)}&v=3`;
  const secretMaterial: FlexSecretMaterial = {
    tokens: [flexToken, config.flexToken, apiConfig.defaultToken],
    queryIds: [queryId],
  };
  const scrub = (value: string) => redactFlexSecrets(value, secretMaterial);
  const described = describeFlexTokenResolution(tokenResolution);
  console.log(scrub(described.sourceLine));
  for (const warning of described.warnings) {
    console.warn(scrub(warning));
  }

  console.log('Flex API request:', flexRequestLogFields({
    url: sendRequestUrl,
    baseUrl,
    queryId,
    token: flexToken,
    waitMs: apiConfig.waitMs,
    extraTokens: [config.flexToken, apiConfig.defaultToken],
  }));
  
  try {
    // Step 1: Send request to generate the query
    let requestResponse: Response;
    try {
      await paceFlexRequest(flexToken);
      // Create AbortController for timeout (AbortSignal.timeout may not be available in all Node versions)
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 30000); // 30 second timeout
      
      try {
        requestResponse = await fetch(sendRequestUrl, {
          method: 'GET',
          headers: {
            'Accept': 'text/xml, application/xml, */*',
            'User-Agent': 'TradeJournal/1.0',
          },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
      } catch (fetchError) {
        clearTimeout(timeoutId);
        throw fetchError;
      }
    } catch (fetchError) {
      // Network-level errors (SSL, DNS, connection refused, etc.)
      const errorDetails = fetchError instanceof Error 
        ? {
            name: fetchError.name,
            message: fetchError.message,
            cause: fetchError.cause,
            stack: fetchError.stack,
          }
        : fetchError;
      
      console.error('Flex API fetch error:', redactUnknown({
        url: sendRequestUrl,
        baseUrl,
        error: errorDetails,
      }, secretMaterial));
      
      // Provide more helpful error message
      let errorMsg = `Network error connecting to Flex API: ${fetchError instanceof Error ? fetchError.message : 'Unknown network error'}`;
      if (fetchError instanceof Error) {
        if (fetchError.name === 'AbortError') {
          errorMsg = 'Request to Flex API timed out after 30 seconds';
        } else if (fetchError.message.includes('certificate') || fetchError.message.includes('SSL')) {
          errorMsg = `SSL/TLS error connecting to Flex API: ${fetchError.message}. Check if the base URL uses HTTPS correctly.`;
        } else if (fetchError.message.includes('ENOTFOUND') || fetchError.message.includes('getaddrinfo')) {
          // Extract hostname from error cause if available
          const hostname = (fetchError.cause as { hostname?: string } | undefined)?.hostname || new URL(baseUrl).hostname;
          errorMsg = `DNS error: Cannot resolve hostname "${hostname}". This could mean:\n` +
            `1. The hostname is incorrect - check IBKR_FLEX_BASE_URL in your .env.local\n` +
            `2. You're offline or have DNS issues\n` +
            `3. The correct IBKR Flex endpoint might be different\n\n` +
            `Current base URL: ${baseUrl}\n` +
            `Documented endpoint: ${FLEX_BASE_URL}`;
        } else if (fetchError.message.includes('ECONNREFUSED')) {
          errorMsg = `Connection refused to ${baseUrl}. Check if the URL is correct.`;
        }
      }
      
      throw new FlexApiError(
        scrub(errorMsg),
        undefined,
        scrub(JSON.stringify(errorDetails))
      );
    }

    if (!requestResponse.ok) {
      const errorText = await requestResponse.text();
      console.error('Flex API SendRequest HTTP error:', redactUnknown({
        status: requestResponse.status,
        statusText: requestResponse.statusText,
        headers: Object.fromEntries(requestResponse.headers.entries()),
        errorText: errorText.substring(0, 500),
      }, secretMaterial));
      throw new FlexApiError(
        scrub(`Flex API SendRequest failed: ${requestResponse.status} ${requestResponse.statusText}. ${errorText.substring(0, 200)}`),
        requestResponse.status,
        scrub(errorText)
      );
    }

    // Parse the generation reference; the returned Url is deliberately ignored.
    const requestText = await requestResponse.text();
    let referenceNumber: string | null = null;
    
    // Log response for debugging
    console.log('Flex SendRequest response:', redactUnknown({
      status: requestResponse.status,
      contentType: requestResponse.headers.get('content-type'),
      responseLength: requestText.length,
      responsePreview: requestText.substring(0, 500),
    }, secretMaterial));
    
    // Check for error in response first
    const errorMatch = requestText.match(/<ErrorMessage>([^<]+)<\/ErrorMessage>/i);
    if (errorMatch) {
      throw new FlexApiError(
        scrub(`Flex API error: ${errorMatch[1]}`),
        requestResponse.status,
        scrub(requestText)
      );
    }
    
    // Try to extract reference number from XML response
    // IBKR returns XML like: <FlexStatementResponse><Status>Success</Status><ReferenceCode>123456</ReferenceCode><Url>...</Url></FlexStatementResponse>
    const refMatch = requestText.match(/<ReferenceCode>([^<]+)<\/ReferenceCode>/i);
    if (refMatch) {
      referenceNumber = refMatch[1].trim();
      console.log('Extracted reference number:', scrub(referenceNumber));
      
      // IBKR's current documentation says to ignore the returned Url, which
      // can still refer to the failing legacy service.
    } else {
      // If no reference code and no error, the response might be the CSV directly
      console.warn('No ReferenceCode found in response, trying to use response as CSV');
    }

    // Wait if configured (some Flex queries need time to generate)
    if (apiConfig.waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, apiConfig.waitMs));
    }

    // Step 2: Get the statement/results
    let csv: string;
    let contentType: string;
    
    if (referenceNumber) {
      const finalGetStatementUrl = `${baseUrl}/GetStatement?t=${encodeURIComponent(flexToken)}&q=${encodeURIComponent(referenceNumber)}&v=3`;
      
      console.log('Fetching statement with reference:', scrub(referenceNumber));
      console.log('GetStatement URL:', scrub(finalGetStatementUrl));
      
      let csvResponse: Response;
      try {
        await paceFlexRequest(flexToken);
        // Create AbortController for timeout
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 30000);
        
        try {
          csvResponse = await fetch(finalGetStatementUrl, {
            method: 'GET',
            headers: {
              'Accept': 'text/csv, application/csv, */*',
              'User-Agent': 'TradeJournal/1.0',
            },
            signal: controller.signal,
          });
          clearTimeout(timeoutId);
        } catch (fetchError) {
          clearTimeout(timeoutId);
          throw fetchError;
        }
      } catch (fetchError) {
        const errorDetails = fetchError instanceof Error 
          ? {
              name: fetchError.name,
              message: fetchError.message,
              cause: fetchError.cause,
            }
          : fetchError;
        
        console.error('Flex API GetStatement fetch error:', redactUnknown({
          url: finalGetStatementUrl,
          error: errorDetails,
        }, secretMaterial));
        
        throw new FlexApiError(
          scrub(`Network error fetching Flex statement: ${fetchError instanceof Error ? fetchError.message : 'Unknown network error'}`),
          undefined,
          scrub(JSON.stringify(errorDetails))
        );
      }

      if (!csvResponse.ok) {
        const errorText = await csvResponse.text();
        console.error('GetStatement failed:', redactUnknown({
          status: csvResponse.status,
          statusText: csvResponse.statusText,
          error: errorText.substring(0, 500),
        }, secretMaterial));
        throw new FlexApiError(
          scrub(`Flex API GetStatement failed: ${csvResponse.status} ${csvResponse.statusText}. ${errorText.substring(0, 200)}`),
          csvResponse.status,
          scrub(errorText)
        );
      }

      contentType = csvResponse.headers.get('content-type') || 'text/csv';
      csv = await csvResponse.text();
    } else {
      // No reference number - check if SendRequest returned CSV directly
      // Some queries return CSV immediately without needing GetStatement
      if (requestText.includes('HEADER,') || requestText.includes('DATA,')) {
        // Looks like CSV was returned directly
        console.log('CSV returned directly from SendRequest');
        csv = requestText;
        contentType = 'text/csv';
      } else {
        throw new FlexApiError('Flex SendRequest returned neither a reference code nor CSV data');
      }
    }

    // Validate that we got CSV content
    if (!csv || csv.trim().length === 0) {
      throw new FlexApiError('Empty response from Flex API');
    }

    const retrievalError = csv.match(/<ErrorMessage>([^<]+)<\/ErrorMessage>/i);
    if (retrievalError) {
      throw new FlexApiError(`Flex API error: ${retrievalError[1]}`, undefined, csv);
    }
    if (!/^\s*"?HEADER"?\s*,/m.test(csv)) {
      throw new FlexApiError('Flex API returned non-CSV data instead of a report');
    }

    return { csv, contentType };
  } catch (error) {
    if (error instanceof FlexApiError) {
      throw new FlexApiError(
        scrub(error.message),
        error.statusCode,
        error.response ? scrub(error.response) : undefined,
      );
    }

    throw new FlexApiError(
      scrub(`Failed to fetch Flex query: ${error instanceof Error ? error.message : 'Unknown error'}`)
    );
  }
}

/**
 * Validates Flex query configuration
 * Checks if required values are provided either in config or environment variables
 */
export function validateFlexConfig(config: Partial<FlexQueryConfig>): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const apiConfig = getFlexApiConfig();

  const tokenResolution = resolveFlexToken({
    configId: config.configId,
    databaseToken: config.flexToken,
  });
  if (!tokenResolution.token) {
    errors.push(
      'FLEX_TOKEN is required. Set IBKR_FLEX_TOKEN_<CONFIG_KEY> or IBKR_FLEX_TOKENS, provide the legacy flex_token value, or set IBKR_FLEX_TOKEN.'
    );
  }

  // Query ID is required (either in config or env based on query type)
  if (!config.queryId || config.queryId.trim().length === 0) {
    if (config.queryType === 'positions' && !apiConfig.defaultPositionsQueryId) {
      errors.push('QUERY_ID is required for positions query (provide in config or set IBKR_FLEX_POSITIONS_QUERY_ID environment variable)');
    } else if (config.queryType === 'trades' && !apiConfig.defaultTradesQueryId) {
      errors.push('QUERY_ID is required for trades query (provide in config or set IBKR_FLEX_TRADES_QUERY_ID environment variable)');
    } else if (!config.queryType) {
      errors.push('QUERY_ID is required (provide in config or set IBKR_FLEX_POSITIONS_QUERY_ID/IBKR_FLEX_TRADES_QUERY_ID environment variable)');
    }
  }

  if (config.queryType && !['positions', 'trades'].includes(config.queryType)) {
    errors.push('queryType must be "positions" or "trades"');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

