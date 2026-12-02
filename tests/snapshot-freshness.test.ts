import { describe, expect, it } from 'vitest';
import { accountSnapshotFreshness, componentMatchesSnapshot, manualSnapshotDate, snapshotRefreshDue, type SnapshotAccount } from '../src/lib/portfolio/snapshotFreshness';
const now = new Date('2026-12-02T09:00:00Z');
const account: SnapshotAccount = { id: 'a', label: 'wallet', brokerName: 'Solana', snapshotDate: '2026-12-02', capture: { capturedAt: '2026-12-02T08:00:00Z', snapshotDate: '2026-12-02', checkedZero: false } };
describe('Portfolio capture freshness', () => {
  it('does not call a newly recomputed NAV fresh without API capture evidence', () => {
    expect(accountSnapshotFreshness({ ...account, capture: null }, now).state).toBe('unverified');
  });
  it('refreshes at four hours and reports stale after six, despite a current date', () => {
    const old = { ...account, capture: { ...account.capture!, capturedAt: '2026-12-02T04:00:00Z' } };
    expect(snapshotRefreshDue(old, now)).toBe(true);
    expect(accountSnapshotFreshness(old, now).state).toBe('fresh');
    expect(accountSnapshotFreshness(old, new Date('2026-12-02T11:00:00Z')).state).toBe('stale');
  });
  it('accepts a verified zero and hides yesterday components using the NAV date', () => {
    expect(accountSnapshotFreshness({ ...account, capture: { ...account.capture!, checkedZero: true } }, now).state).toBe('fresh');
    expect(componentMatchesSnapshot('2026-12-01', '2026-12-02')).toBe(false);
    expect(componentMatchesSnapshot('2026-12-02', '2026-12-02')).toBe(true);
  });
  it('does not let a historical backfill prove a newer live snapshot is fresh', () => {
    expect(accountSnapshotFreshness({ ...account, capture: { ...account.capture!, snapshotDate: '2026-12-01' } }, now).state).toBe('unverified');
  });
  it('does not treat older success as current after a partial refresh failure', () => {
    const failed = { ...account, attempt: { startedAt: '2026-12-02T08:30:00Z', status: 'failed' } };
    expect(accountSnapshotFreshness(failed, now).state).toBe('unverified');
    const running = { ...failed, attempt: { startedAt: '2026-12-02T08:59:00Z', status: 'running' } };
    expect(accountSnapshotFreshness(running, now).state).toBe('pending');
  });
  it('waits for the daily book-value run at 06:00 London, including summer time', () => {
    expect(manualSnapshotDate(new Date('2026-07-02T04:30:00Z'))).toBe('2026-07-01');
    expect(manualSnapshotDate(new Date('2026-07-02T05:00:00Z'))).toBe('2026-07-02');
    expect(snapshotRefreshDue({ ...account, brokerName: 'Manual', capture: null }, new Date('2026-12-02T05:00:00Z'))).toBe(false);
  });
  it('keeps a missing Flex report pending until its own deadline', () => {
    const ibkr = { ...account, brokerName: 'IBKR', snapshotDate: '2026-11-30', capture: null };
    expect(accountSnapshotFreshness(ibkr, now).state).toBe('pending');
    expect(accountSnapshotFreshness(ibkr, new Date('2026-12-02T17:00:00Z')).state).toBe('stale');
  });
});
