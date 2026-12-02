import { db, schema } from './db.js';
import { and, eq } from 'drizzle-orm';
import { computePortfolioSnapshot, upsertPortfolioSnapshot } from '../../src/lib/derived/portfolio.js';
import { CAPTURE_JOB } from '../../src/lib/portfolio/snapshotFreshness.js';

/** Evidence comes from an actual API/book-value capture, never from recomputation. */
export async function recordSnapshotCapture(accountId: string, snapshotDate: string, capturedAt: Date, noComponents: boolean) {
  if (noComponents) {
    const zero = await computePortfolioSnapshot({ accountId, snapshotDate, level: 'account' });
    zero.navAtSnapshot ??= '0';
    zero.navAtSnapshotUsd ??= '0';
    zero.totalCashUsd ??= '0';
    zero.totalAbsNotionalUsd ??= '0';
    await upsertPortfolioSnapshot(zero);
  }
  const rows = await db.select().from(schema.portfolioSnapshots).where(and(
    eq(schema.portfolioSnapshots.accountId, accountId), eq(schema.portfolioSnapshots.snapshotDate, snapshotDate),
    eq(schema.portfolioSnapshots.level, 'account'),
  ));
  if (rows.length !== 1 || rows[0].navAtSnapshotUsd == null || !Number.isFinite(Number(rows[0].navAtSnapshotUsd))) {
    throw new Error('Source capture has no complete USD NAV snapshot');
  }
  const evidence = { snapshotDate, capturedAt: capturedAt.toISOString(), checkedZero: Number(rows[0].navAtSnapshotUsd) === 0 };
  await db.insert(schema.ingestionRuns).values({
    jobType: CAPTURE_JOB, status: 'completed', trigger: 'scheduled', accountId,
    startedAt: capturedAt, finishedAt: new Date(), payload: evidence,
  });
}
