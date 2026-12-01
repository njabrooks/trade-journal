import { and, gte, inArray, sql } from 'drizzle-orm';
import { cashBalances, navSnapshots, positions } from '@/db/schema';

/** Cash rows written by the Flex CSV pipeline. Other sources are not a statement. */
const FLEX_CASH_SOURCES = ['ibkr_flex', 'ibkr_fxpo'] as const;

export type DatabaseLike = Pick<typeof import('@/db').db, 'select'>;

export type FlexFailureDisposition = 'expected' | 'failed';

/**
 * Flex publishes a daily statement at a variable time. These errors mean the
 * statement is not available yet, rather than that the portfolio source is
 * down. The end-of-window daily health check is responsible for detecting a
 * day where publication never resulted in a successful capture.
 */
export function isFlexStatementNotReady(message: string): boolean {
  return /statement could not be generated at this time/i.test(message);
}

/**
 * Determine whether a failed Flex attempt should affect the scheduled job.
 * Once an account has a successful position capture today, later attempts
 * are informational because Flex is being polled to catch publication time.
 */
export function classifyFlexFailure(
  message: string,
  dailyPositionCaptured: boolean,
): FlexFailureDisposition {
  return dailyPositionCaptured || isFlexStatementNotReady(message)
    ? 'expected'
    : 'failed';
}

/**
 * Ingestion polling only: which accounts already have a Flex write since
 * 00:00 UTC. The daily health check does not use this. It compares stored
 * statement dates with the expected NYSE session in statementDate.ts.
 *
 * Positions are not sufficient on their own because an account can be
 * cash-only, so NAV and cash writes also count as evidence of a capture.
 */
export async function getDailyFlexPositionCoverage(
  database: DatabaseLike,
  accountIds: string[],
  now = new Date(),
): Promise<Set<string>> {
  if (accountIds.length === 0) return new Set();

  const dayStart = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  ));

  const [positionRows, navRows, cashRows] = await Promise.all([
    database
      .select({ accountId: positions.accountId })
      .from(positions)
      .where(and(inArray(positions.accountId, accountIds), gte(positions.updatedAt, dayStart))),
    database
      .select({ accountId: navSnapshots.accountId })
      .from(navSnapshots)
      .where(and(inArray(navSnapshots.accountId, accountIds), gte(navSnapshots.createdAt, dayStart))),
    database
      .select({ accountId: cashBalances.accountId })
      .from(cashBalances)
      .where(and(inArray(cashBalances.accountId, accountIds), gte(cashBalances.createdAt, dayStart))),
  ]);

  return new Set([
    ...positionRows.map((row) => row.accountId),
    ...navRows.map((row) => row.accountId),
    ...cashRows.map((row) => row.accountId),
  ]);
}

function normalizeStatementDate(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const year = value.getUTCFullYear();
    const month = String(value.getUTCMonth() + 1).padStart(2, '0');
    const day = String(value.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  const iso = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
}

export function hasFreshFlexStatement(
  latestStatementDate: string | null,
  expectedDate: string,
): boolean {
  return latestStatementDate != null && latestStatementDate >= expectedDate;
}

export function flexStatementGapMessage(
  label: string,
  latestStatementDate: string | null,
  expectedDate: string,
): string {
  if (latestStatementDate == null) {
    return `No Flex statement date stored for ${label}; expected at least ${expectedDate}`;
  }
  return `Flex statement for ${label} is behind: latest ${latestStatementDate}, expected at least ${expectedDate}`;
}

type StatementDateRow = {
  accountId: string;
  statementDate: string | null;
};

/**
 * Latest stored Flex statement date per account.
 *
 * `positions.snapshot_date`, `nav_snapshots.report_date`, and
 * `cash_balances.snapshot_date` are all the statement's report date. A
 * cash-only account writes NAV and cash and no position rows, so the latest
 * of the three is the statement date.
 */
export async function getLatestFlexStatementDates(
  database: DatabaseLike,
  accountIds: string[],
): Promise<Map<string, string | null>> {
  const latest = new Map<string, string | null>();
  for (const accountId of accountIds) latest.set(accountId, null);
  if (accountIds.length === 0) return latest;

  const [positionRows, navRows, cashRows] = await Promise.all([
    database
      .select({
        accountId: positions.accountId,
        statementDate: sql<string | null>`max(${positions.snapshotDate})::text`,
      })
      .from(positions)
      .where(inArray(positions.accountId, accountIds))
      .groupBy(positions.accountId),
    database
      .select({
        accountId: navSnapshots.accountId,
        statementDate: sql<string | null>`max(${navSnapshots.reportDate})::text`,
      })
      .from(navSnapshots)
      .where(inArray(navSnapshots.accountId, accountIds))
      .groupBy(navSnapshots.accountId),
    database
      .select({
        accountId: cashBalances.accountId,
        statementDate: sql<string | null>`max(${cashBalances.snapshotDate})::text`,
      })
      .from(cashBalances)
      .where(and(
        inArray(cashBalances.accountId, accountIds),
        inArray(cashBalances.source, [...FLEX_CASH_SOURCES]),
      ))
      .groupBy(cashBalances.accountId),
  ]);

  for (const row of [...positionRows, ...navRows, ...cashRows] as StatementDateRow[]) {
    const statementDate = normalizeStatementDate(row.statementDate);
    if (!statementDate) continue;
    const current = latest.get(row.accountId) ?? null;
    if (current == null || statementDate > current) {
      latest.set(row.accountId, statementDate);
    }
  }

  return latest;
}
