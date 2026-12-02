import { localFlexHour, localFlexTargetDate } from '../ingestion/flex/localCycle';
import { zonedIsoDate } from '../ingestion/flex/statementDate';

export const LIVE_SNAPSHOT_BROKERS = ['HyperLiquid', 'CoinbasePrime', 'Kraken', 'Deribit', 'Solana'];
export const BOOK_SNAPSHOT_BROKERS = ['Manual', 'FTX'];
export const CAPTURE_JOB = 'snapshot_capture';
export const REFRESH_HOURS = 4;
export const MAX_AGE_HOURS = 6;

export interface CaptureEvidence {
  capturedAt: string;
  snapshotDate: string;
  checkedZero: boolean;
}
export interface SnapshotAccount {
  id: string;
  label: string | null;
  brokerName: string;
  snapshotDate: string | null;
  capture: CaptureEvidence | null;
  attempt?: { startedAt: string; status: string };
}
export interface AccountFreshness {
  accountId: string;
  account: string;
  source: string;
  snapshotDate: string | null;
  capturedAt: string | null;
  expectedDate: string | null;
  state: 'fresh' | 'pending' | 'stale' | 'unverified';
  checkedZero: boolean;
  reason: string | null;
}

export function manualSnapshotDate(now: Date): string {
  const today = zonedIsoDate(now, 'Europe/London');
  if (localFlexHour(now) >= 6) return today;
  const yesterday = new Date(`${today}T12:00:00Z`);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  return yesterday.toISOString().slice(0, 10);
}

export function accountSnapshotFreshness(account: SnapshotAccount, now: Date): AccountFreshness {
  const result: AccountFreshness = {
    accountId: account.id, account: account.label ?? account.id, source: account.brokerName,
    snapshotDate: account.snapshotDate, capturedAt: account.capture?.capturedAt ?? null,
    expectedDate: null, state: 'unverified', checkedZero: account.capture?.checkedZero ?? false,
    reason: 'No successful source capture is recorded',
  };
  if (account.brokerName === 'IBKR') {
    result.expectedDate = localFlexTargetDate(now);
    result.state = account.snapshotDate && account.snapshotDate >= result.expectedDate
      ? 'fresh' : localFlexHour(now) < 16 ? 'pending' : 'stale';
    result.reason = result.state === 'fresh' ? null : `Awaiting Flex statement ${result.expectedDate}`;
    return result;
  }
  const capture = account.capture;
  if (account.attempt && Date.parse(account.attempt.startedAt) > Date.parse(capture?.capturedAt ?? '1970-01-01')) {
    const inProgress = account.attempt.status === 'running' && now.getTime() - Date.parse(account.attempt.startedAt) < 5 * 60_000;
    result.state = inProgress ? 'pending' : 'unverified';
    result.reason = inProgress ? 'Source refresh is running' : 'Latest source refresh did not complete; partial updates may exist';
    return result;
  }
  if (!capture || !account.snapshotDate) return result;
  const age = now.getTime() - Date.parse(capture.capturedAt);
  if (!Number.isFinite(age) || age < -60_000 || capture.snapshotDate !== account.snapshotDate) {
    result.reason = 'Capture evidence does not match the stored snapshot';
    return result;
  }
  if (BOOK_SNAPSHOT_BROKERS.includes(account.brokerName)) {
    result.expectedDate = manualSnapshotDate(now);
    result.state = account.snapshotDate >= result.expectedDate && age <= 48 * 3600_000 ? 'fresh' : 'stale';
  } else if (LIVE_SNAPSHOT_BROKERS.includes(account.brokerName)) {
    result.state = age <= MAX_AGE_HOURS * 3600_000 ? 'fresh' : 'stale';
  }
  result.reason = result.state === 'fresh' ? null : 'Source capture is overdue or has an unsupported source policy';
  return result;
}

export function snapshotRefreshDue(account: SnapshotAccount, now: Date): boolean {
  if (BOOK_SNAPSHOT_BROKERS.includes(account.brokerName)) {
    if (localFlexHour(now) < 6) return false;
    return accountSnapshotFreshness(account, now).state !== 'fresh';
  }
  if (accountSnapshotFreshness(account, now).state !== 'fresh') return true;
  return now.getTime() - Date.parse(account.capture!.capturedAt) >= REFRESH_HOURS * 3600_000;
}

/** A checked-zero account must not display its previous day's positions/cash. */
export function componentMatchesSnapshot(componentDate: string | null, navDate: string | null): boolean {
  return navDate == null || componentDate === navDate;
}
