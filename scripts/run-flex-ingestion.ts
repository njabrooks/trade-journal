#!/usr/bin/env tsx
/**
 * Standalone script to run Flex ingestion
 * Can be run locally or in CI/CD (e.g., GitHub Actions)
 *
 * Usage:
 *   tsx scripts/run-flex-ingestion.ts
 *   tsx scripts/run-flex-ingestion.ts --config-id <uuid>
 *   tsx scripts/run-flex-ingestion.ts --save-csv /tmp/flex-csv
 */

// Load environment FIRST before any other imports
import 'dotenv/config';
import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';

// Also load .env.local explicitly (dotenv/config only loads .env by default)
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '..', '.env.local') });

// Now import application modules (after env is loaded)
import { db } from '../src/db';
import { flexQueryConfigs } from '../src/db/schema';
import { eq } from 'drizzle-orm';
import { fetchFlexQuery } from '../src/lib/ingestion/flex/api';
import { redactFlexSecrets } from '../src/lib/ingestion/flex/flexCredentials';
import { processPositionsCsv, processTradesCsv } from '../src/lib/ingestion/flex/processCsv';
import {
  classifyFlexFailure,
  getDailyFlexPositionCoverage,
  type FlexFailureDisposition,
} from '../src/lib/ingestion/flex/dailyHealth';

interface IngestionResult {
  configId: string;
  queryName: string;
  queryType: string;
  success: boolean;
  disposition?: FlexFailureDisposition | 'success';
  error?: string;
  summary?: any;
}

async function processFlexQuery(
  csv: string,
  queryType: 'positions' | 'trades',
  queryName: string
): Promise<any> {
  try {
    if (queryType === 'positions') {
      const result = await processPositionsCsv(csv);
      return {
        success: result.totalErrors === 0,
        summary: {
          post: {
            inserted: result.post.inserted,
            errors: result.post.errors.length,
          },
          equt: {
            inserted: result.equt.inserted,
            errors: result.equt.errors.length,
          },
          mtmp: {
            inserted: result.mtmp.inserted,
            errors: result.mtmp.errors.length,
          },
          fxpo: {
            inserted: result.fxpo.inserted,
            errors: result.fxpo.errors.length,
          },
          cash: {
            inserted: result.cash.inserted,
          },
          totalInserted: result.totalInserted,
          totalErrors: result.totalErrors,
        },
        errors: {
          post: result.post.errors,
          equt: result.equt.errors,
          mtmp: result.mtmp.errors,
          fxpo: result.fxpo.errors,
        },
      };
    } else {
      const result = await processTradesCsv(csv);
      return {
        success: result.validationErrors + result.normalizationErrors + result.insertErrors === 0,
        summary: {
          inserted: result.inserted,
          skipped: result.skipped,
          validationErrors: result.validationErrors,
          normalizationErrors: result.normalizationErrors,
          insertErrors: result.insertErrors,
        },
      };
    }
  } catch (error) {
    const errorMessage = error instanceof Error 
      ? error.message 
      : typeof error === 'string' 
        ? error 
        : JSON.stringify(error);
    
    throw new Error(`Ingestion processing failed: ${errorMessage}`);
  }
}

async function runIngestionForConfig(
  configId: string,
  saveCsvDir: string | undefined,
  dailyPositionCoverage: Set<string>,
  inputCsv?: string,
): Promise<IngestionResult> {
  const config = await db
    .select()
    .from(flexQueryConfigs)
    .where(eq(flexQueryConfigs.id, configId))
    .limit(1);

  if (config.length === 0) {
    throw new Error(`Flex query config not found: ${configId}`);
  }

  const flexConfig = config[0];

  if (!flexConfig.isActive) {
    return {
      configId,
      queryName: flexConfig.queryName,
      queryType: flexConfig.queryType,
      success: false,
      disposition: 'failed',
      error: 'Config is not active',
    };
  }

  try {
    console.log(`[${flexConfig.queryName}] ${inputCsv ? 'Importing saved report' : 'Fetching Flex query'}...`);
    
    const result = inputCsv ? { csv: readFileSync(inputCsv, 'utf-8') } : await fetchFlexQuery({
      configId: flexConfig.id,
      flexToken: flexConfig.flexToken || undefined,
      queryId: flexConfig.queryId || undefined,
      queryType: flexConfig.queryType as 'positions' | 'trades',
    });

    // Save raw CSV for trades queries (used by bridge-flex-to-events.ts)
    if (saveCsvDir && flexConfig.queryType === 'trades') {
      mkdirSync(saveCsvDir, { recursive: true });
      const csvPath = resolve(saveCsvDir, `${configId}.csv`);
      writeFileSync(csvPath, result.csv, 'utf-8');
      console.log(`[${flexConfig.queryName}] Saved CSV to ${csvPath}`);
    }

    console.log(`[${flexConfig.queryName}] Processing CSV...`);

    const ingestionResult = await processFlexQuery(
      result.csv,
      flexConfig.queryType as 'positions' | 'trades',
      flexConfig.queryName
    );

    if (!ingestionResult.success) {
      throw new Error(`Flex ${flexConfig.queryType} processing reported errors: ${JSON.stringify(ingestionResult.summary)}`);
    }

    await db
      .update(flexQueryConfigs)
      .set({
        lastRunAt: new Date(),
        lastRunStatus: 'success',
        lastRunError: null,
        updatedAt: new Date(),
      })
      .where(eq(flexQueryConfigs.id, configId));

    if (flexConfig.queryType === 'positions') {
      dailyPositionCoverage.add(flexConfig.accountId);
    }

    console.log(`[${flexConfig.queryName}] ✅ Success`);
    console.log(`[${flexConfig.queryName}] Summary:`, JSON.stringify(ingestionResult.summary, null, 2));

    return {
      configId,
      queryName: flexConfig.queryName,
      queryType: flexConfig.queryType,
      success: true,
      disposition: 'success',
      summary: ingestionResult,
    };
  } catch (error) {
    let errorMessage = 'Unknown error';
    
    if (error instanceof Error) {
      errorMessage = error.message;
    } else if (typeof error === 'string') {
      errorMessage = error;
    } else if (error && typeof error === 'object') {
      errorMessage = JSON.stringify(error);
    }

    errorMessage = redactFlexSecrets(errorMessage, {
      tokens: [flexConfig.flexToken, process.env.IBKR_FLEX_TOKEN],
      queryIds: [flexConfig.queryId],
    });

    const dailyPositionCaptured = dailyPositionCoverage.has(flexConfig.accountId);
    // Saved reports have already passed publication checks. Their processing
    // errors must remain failures so local checkpoints cannot mark them complete.
    const disposition = inputCsv ? 'failed' : classifyFlexFailure(errorMessage, dailyPositionCaptured);
    const icon = disposition === 'expected' ? '◐' : '❌';
    console.error(`[${flexConfig.queryName}] ${icon} ${disposition}:`, errorMessage);

    await db
      .update(flexQueryConfigs)
      .set({
        lastRunAt: new Date(),
        lastRunStatus: disposition,
        lastRunError: disposition === 'expected' ? `Expected: ${errorMessage}` : errorMessage,
        updatedAt: new Date(),
      })
      .where(eq(flexQueryConfigs.id, configId));

    return {
      configId,
      queryName: flexConfig.queryName,
      queryType: flexConfig.queryType,
      success: disposition === 'expected',
      disposition,
      error: errorMessage,
    };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const configIdIndex = args.indexOf('--config-id');
  const configId = configIdIndex >= 0 ? args[configIdIndex + 1] : null;
  const saveCsvIndex = args.indexOf('--save-csv');
  const saveCsvDir = saveCsvIndex >= 0 ? args[saveCsvIndex + 1] : undefined;
  const inputCsvIndex = args.indexOf('--input-csv');
  const inputCsv = inputCsvIndex >= 0 ? args[inputCsvIndex + 1] : undefined;
  if (inputCsvIndex >= 0 && (!configId || !inputCsv)) {
    throw new Error('--input-csv requires a path and --config-id');
  }

  console.log('🚀 Starting Flex ingestion...\n');

  // Test database connection first
  try {
    console.log('Testing database connection...');
    await db.select().from(flexQueryConfigs).limit(1);
    console.log('✅ Database connection successful\n');
  } catch (error) {
    console.error('❌ Database connection failed:');
    if (error instanceof Error) {
      console.error(`   Error: ${error.name}`);
      console.error(`   Message: ${error.message}`);
      if (error.stack) {
        console.error(`   Stack: ${error.stack.split('\n').slice(0, 5).join('\n')}`);
      }
      if (error.message.includes('DATABASE_URL')) {
        console.error('\n   Make sure DATABASE_URL_POOLER is set correctly in your secrets.');
      } else if (error.message.includes('connection') || error.message.includes('timeout')) {
        console.error('\n   Connection issue. Check:');
        console.error('   - DATABASE_URL_POOLER format is correct');
        console.error('   - Database is accessible from GitHub Actions');
        console.error('   - Connection string uses Transaction pooler (port 6543)');
      }
    } else {
      console.error('   Unknown error:', JSON.stringify(error, null, 2));
    }
    process.exit(1);
  }

  try {
    const results: IngestionResult[] = [];

    if (configId) {
      console.log(`Running for config: ${configId}\n`);
      const configRow = await db
        .select({ accountId: flexQueryConfigs.accountId })
        .from(flexQueryConfigs)
        .where(eq(flexQueryConfigs.id, configId))
        .limit(1);
      const dailyPositionCoverage = await getDailyFlexPositionCoverage(
        db,
        configRow[0] ? [configRow[0].accountId] : [],
      );
      const result = await runIngestionForConfig(configId, saveCsvDir, dailyPositionCoverage, inputCsv);
      results.push(result);
    } else {
      console.log('Running for all active configs...\n');
      const activeConfigs = await db
        .select()
        .from(flexQueryConfigs)
        .where(eq(flexQueryConfigs.isActive, true));

      if (activeConfigs.length === 0) {
        console.log('⚠️  No active Flex query configs found.');
        process.exit(0);
      }

      console.log(`Found ${activeConfigs.length} active config(s)\n`);

      const dailyPositionCoverage = await getDailyFlexPositionCoverage(
        db,
        activeConfigs.filter((config) => config.queryType === 'positions').map((config) => config.accountId),
      );

      // Capture positions before trades so a same-cycle position success also
      // makes subsequent trade-query polling failures non-actionable.
      const orderedConfigs = [...activeConfigs].sort((a, b) => {
        if (a.queryType === b.queryType) return 0;
        return a.queryType === 'positions' ? -1 : 1;
      });

      for (const config of orderedConfigs) {
        const result = await runIngestionForConfig(config.id, saveCsvDir, dailyPositionCoverage);
        results.push(result);
        console.log(''); // Empty line between runs
      }
    }

    const successCount = results.filter((r) => r.disposition === 'success').length;
    const expectedCount = results.filter((r) => r.disposition === 'expected').length;
    const failureCount = results.filter((r) => r.disposition === 'failed').length;

    console.log('\n📊 Summary:');
    console.log(`  Total: ${results.length}`);
    console.log(`  ✅ Success: ${successCount}`);
    console.log(`  ◐ Expected: ${expectedCount}`);
    console.log(`  ❌ Failed: ${failureCount}\n`);

    if (failureCount > 0) {
      console.log('Failed configs:');
      results
        .filter((r) => r.disposition === 'failed')
        .forEach((r) => {
          console.log(`  - ${r.queryName}: ${r.error}`);
        });
      console.log('');
      process.exit(1);
    }

    console.log('✅ Flex polling cycle completed without an actionable failure.');
    process.exit(0);
  } catch (error) {
    console.error('❌ Fatal error:', error);
    process.exit(1);
  }
}

main();
