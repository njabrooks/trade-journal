#!/usr/bin/env tsx
/**
 * Print Flex token environment variable names for flex_query_configs rows.
 *
 * Names only. The select list is id, query_type, and is_active — never
 * flex_token, query_id, account ids, or account numbers.
 *
 * Usage:
 *   npx tsx scripts/ops/list-flex-token-env-names.ts
 */
import { closeDb, db, schema } from '../lib/db.js';
import { formatFlexTokenEnvListing } from '../../src/lib/ingestion/flex/flexConfigKey';

const { flexQueryConfigs } = schema;

async function main() {
  const rows = await db
    .select({
      id: flexQueryConfigs.id,
      queryType: flexQueryConfigs.queryType,
      isActive: flexQueryConfigs.isActive,
    })
    .from(flexQueryConfigs);

  console.log('# Flex token env var names. No token values or query ids.');
  console.log('# name\tquery_type\tactive');

  const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id));
  let printed = 0;
  for (const row of sorted) {
    const line = formatFlexTokenEnvListing(row);
    if (!line) {
      console.log(`# skip\t${row.id}\tconfig id is not a UUID`);
      continue;
    }
    console.log(line);
    printed += 1;
  }

  if (printed === 0) {
    console.log('# no flex_query_configs rows');
  }

  await closeDb();
  process.exit(0);
}

main().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown error';
  console.error('Error:', message);
  try {
    await closeDb();
  } catch {
    // The pool may already be closed.
  }
  process.exit(1);
});
