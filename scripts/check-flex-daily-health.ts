/**
 * Verify that every active IBKR Flex position configuration has a stored
 * statement at least as new as the previous NYSE session.
 *
 * The expected date is a function of the New York trading calendar and the
 * 15:00 UTC checkpoint, so a run that starts after UTC midnight reports the
 * same result as the run that was due the previous afternoon.
 */

import { db, closeDb } from './lib/db.js';
import { and, eq, inArray } from 'drizzle-orm';
import { accounts, flexQueryConfigs } from '../src/db/schema.js';
import {
  flexStatementGapMessage,
  getLatestFlexStatementDates,
  hasFreshFlexStatement,
} from '../src/lib/ingestion/flex/dailyHealth.js';
import { expectedFlexStatementDate } from '../src/lib/ingestion/flex/statementDate.js';

async function main() {
  const now = new Date();
  const expectedDate = expectedFlexStatementDate(now);

  const configs = await db
    .select({ accountId: flexQueryConfigs.accountId })
    .from(flexQueryConfigs)
    .where(and(eq(flexQueryConfigs.isActive, true), eq(flexQueryConfigs.queryType, 'positions')));

  const accountIds = [...new Set(configs.map((config) => config.accountId))];
  if (accountIds.length === 0) {
    console.log('No active IBKR Flex position configurations found.');
    await closeDb();
    return;
  }

  const latestByAccount = await getLatestFlexStatementDates(db, accountIds);
  const accountRows = await db
    .select({ id: accounts.id, label: accounts.label })
    .from(accounts)
    .where(inArray(accounts.id, accountIds));
  const accountById = new Map(accountRows.map((account) => [account.id, account]));
  const missing = accountIds.filter(
    (accountId) => !hasFreshFlexStatement(latestByAccount.get(accountId) ?? null, expectedDate),
  );

  console.log(
    `IBKR Flex statement coverage: ${accountIds.length - missing.length}/${accountIds.length} account(s); expected statement date >= ${expectedDate}`,
  );
  if (missing.length > 0) {
    for (const accountId of missing) {
      const label = accountById.get(accountId)?.label || accountId;
      const message = flexStatementGapMessage(
        label,
        latestByAccount.get(accountId) ?? null,
        expectedDate,
      );
      console.log(`::error::${message}`);
    }
    await closeDb();
    process.exit(1);
  }

  console.log(`Every active IBKR Flex account has a statement dated ${expectedDate} or later.`);
  await closeDb();
}

main().catch(async (error) => {
  console.error('IBKR Flex daily health check failed:', error);
  await closeDb();
  process.exit(1);
});
