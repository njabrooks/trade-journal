import { describe, expect, it, vi } from 'vitest';
import { hasCurrentFlexCsv, localFlexTargetDate, runLocalFlexCycle, type LocalFlexDependencies, type LocalFlexState } from '../src/lib/ingestion/flex/localCycle';

const csv = 'HEADER,EQUT,ClientAccountID,ReportDate\nDATA,EQUT,account,20261201\n';
const configs = [
  { id: 'p', accountId: 'a', name: 'positions', type: 'positions' as const, fingerprint: 'p1' },
  { id: 't', accountId: 'a', name: 'trades', type: 'trades' as const, fingerprint: 't1' },
];
function fixture() {
  const files = new Map<string, string>();
  const state: LocalFlexState = { version: 1, statementDate: '2026-12-01', reports: {} };
  const deps: LocalFlexDependencies = {
    now: () => new Date('2026-12-02T07:00:00Z'),
    download: vi.fn(async () => csv),
    readReport: id => files.get(id) ?? null,
    writeReport: (id, content) => { files.set(id, content); },
    ingest: vi.fn(async () => {}), bridge: vi.fn(async () => {}), prices: vi.fn(async () => {}),
    save: vi.fn(), log: vi.fn(),
  };
  return { state, deps };
}
describe('Home Hub Flex capture', () => {
  it('targets the prior session before the deadline, across weekends and holidays', () => {
    expect(localFlexTargetDate(new Date('2026-12-02T04:00:00Z'))).toBe('2026-12-01');
    expect(localFlexTargetDate(new Date('2026-11-27T04:00:00Z'))).toBe('2026-11-25');
    expect(localFlexTargetDate(new Date('2026-11-28T04:00:00Z'))).toBe('2026-11-27');
    expect(localFlexTargetDate(new Date('2026-11-30T04:00:00Z'))).toBe('2026-11-27');
  });
  it('does not accept one fresh account while a child account is stale', () => {
    expect(hasCurrentFlexCsv(csv + 'DATA,EQUT,child,20261130\n', '2026-12-01')).toBe(false);
    expect(hasCurrentFlexCsv(csv, '2026-12-01')).toBe(true);
  });
  it('waits for a fresh positions report before fetching trades or writing data', async () => {
    const { state, deps } = fixture();
    deps.download = vi.fn(async () => csv.replace('20261201', '20261130'));
    expect((await runLocalFlexCycle(configs, state, deps)).complete).toBe(false);
    expect(deps.download).toHaveBeenCalledTimes(1);
    expect(deps.ingest).not.toHaveBeenCalled();
    expect(deps.bridge).not.toHaveBeenCalled();
  });
  it('stops all downloads and processing after both reports and downstream steps succeed', async () => {
    const { state, deps } = fixture();
    expect((await runLocalFlexCycle(configs, state, deps)).complete).toBe(true);
    await runLocalFlexCycle(configs, state, deps);
    expect(deps.download).toHaveBeenCalledTimes(2);
    expect(deps.ingest).toHaveBeenCalledTimes(2);
    expect(deps.bridge).toHaveBeenCalledTimes(1);
    expect(deps.prices).toHaveBeenCalledTimes(1);
  });
  it('retries a failed ingestion using the saved report without requesting it again', async () => {
    const { state, deps } = fixture();
    deps.ingest = vi.fn().mockRejectedValueOnce(new Error('temporary DB failure')).mockResolvedValue(undefined);
    await runLocalFlexCycle(configs, state, deps);
    expect(state.reports.p.ingestedAt).toBeUndefined();
    expect((await runLocalFlexCycle(configs, state, deps)).complete).toBe(true);
    expect(deps.download).toHaveBeenCalledTimes(2);
  });
  it('resumes a failed downstream step without repeating successful imports or bridging', async () => {
    const { state, deps } = fixture();
    deps.prices = vi.fn().mockRejectedValueOnce(new Error('temporary price failure')).mockResolvedValue(undefined);
    expect((await runLocalFlexCycle(configs, state, deps)).complete).toBe(false);
    expect((await runLocalFlexCycle(configs, state, deps)).complete).toBe(true);
    expect(deps.bridge).toHaveBeenCalledTimes(1);
    expect(deps.download).toHaveBeenCalledTimes(2);
    expect(deps.prices).toHaveBeenCalledTimes(2);
  });
  it('captures a changed query again and reruns its downstream steps', async () => {
    const { state, deps } = fixture();
    await runLocalFlexCycle(configs, state, deps);
    await runLocalFlexCycle([configs[0], { ...configs[1], fingerprint: 'new-query' }], state, deps);
    expect(deps.download).toHaveBeenCalledTimes(3);
    expect(deps.bridge).toHaveBeenCalledTimes(2);
  });
  it('retries an incomplete bridge before running prices', async () => {
    const { state, deps } = fixture();
    deps.bridge = vi.fn().mockRejectedValueOnce(new Error('partial event write')).mockResolvedValue(undefined);
    await runLocalFlexCycle(configs, state, deps);
    expect(state.bridgedAt).toBeUndefined();
    expect(deps.prices).not.toHaveBeenCalled();
    expect((await runLocalFlexCycle(configs, state, deps)).complete).toBe(true);
    expect(deps.download).toHaveBeenCalledTimes(2);
    expect(deps.bridge).toHaveBeenCalledTimes(2);
  });
});
