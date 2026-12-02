import { db, schema } from './db.js';
import { sql } from 'drizzle-orm';
import { accountSnapshotFreshness, CAPTURE_JOB, type CaptureEvidence, type SnapshotAccount } from '../../src/lib/portfolio/snapshotFreshness.js';

export async function loadSnapshotAccounts(accountIds?: string[]): Promise<SnapshotAccount[]> {
  const accounts = await db.select().from(schema.accounts);
  const dates = await db.execute(sql`
    SELECT account_id, max(snapshot_date)::text AS snapshot_date
    FROM portfolio_snapshots WHERE level = 'account' GROUP BY account_id
  `) as unknown as { account_id: string; snapshot_date: string }[];
  const captures = await db.execute(sql`
    SELECT DISTINCT ON (account_id) account_id, payload
    FROM ingestion_runs WHERE job_type = ${CAPTURE_JOB} AND status = 'completed'
      AND account_id IS NOT NULL
    ORDER BY account_id, started_at DESC
  `) as unknown as { account_id: string; payload: CaptureEvidence }[];
  const attempts = await db.execute(sql`
    SELECT DISTINCT ON (account_id) account_id, started_at::text, status
    FROM ingestion_runs WHERE job_type = 'snapshot_attempt' AND account_id IS NOT NULL
    ORDER BY account_id, started_at DESC
  `) as unknown as { account_id: string; started_at: string; status: string }[];
  return accounts.filter(account => accountIds ? accountIds.includes(account.id) : account.isActive !== false)
    .map(account => ({
      id: account.id, label: account.label, brokerName: account.brokerName,
      snapshotDate: dates.find(date => date.account_id === account.id)?.snapshot_date ?? null,
      capture: captures.find(capture => capture.account_id === account.id)?.payload ?? null,
      attempt: (() => { const attempt = attempts.find(attempt => attempt.account_id === account.id); return attempt ? { startedAt: attempt.started_at, status: attempt.status } : undefined; })(),
    }));
}

export async function loadSnapshotHealth(accountIds?: string[], now = new Date()) {
  const accounts = await loadSnapshotAccounts(accountIds);
  const sources = accounts.map(account => accountSnapshotFreshness(account, now));
  return {
    checkedAt: now.toISOString(), complete: sources.length > 0 && sources.every(source => source.state === 'fresh'),
    sources,
  };
}
