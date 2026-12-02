import { describe, expect, it, vi } from 'vitest';
import { runSnapshotCycle } from '../src/lib/portfolio/snapshotCycle';
import type { SnapshotAccount } from '../src/lib/portfolio/snapshotFreshness';
const now = new Date('2026-12-02T09:00:00Z');
const tasks = ['Nick', 'Maisy'].map(key => ({ key, script: 'ingest', args: [], accountIds: [key] }));
function fixture() {
  let rows: SnapshotAccount[] = tasks.map(task => ({ id: task.key, label: task.key, brokerName: 'Kraken', snapshotDate: '2026-12-01', capture: null }));
  const deps = {
    now: () => now, accounts: async () => rows, log: vi.fn(),
    run: vi.fn(async (task: typeof tasks[number]) => {
      rows = rows.map(row => row.id === task.key ? { ...row, snapshotDate: '2026-12-02', capture: { capturedAt: now.toISOString(), snapshotDate: '2026-12-02', checkedZero: false } } : row);
    }),
  };
  return deps;
}
describe('Exchange snapshot cycle', () => {
  it('continues after an account failure and retries only the incomplete source', async () => {
    const deps = fixture();
    const realRun = deps.run;
    deps.run = vi.fn(async task => { if (task.key === 'Nick') throw new Error('API unavailable'); await realRun(task); });
    const first = await runSnapshotCycle(tasks, deps);
    expect(first.failed).toEqual(['Nick']);
    expect(first.completed).toEqual(['Maisy']);
    deps.run = realRun;
    const second = await runSnapshotCycle(tasks, deps);
    expect(second.completed).toEqual(['Nick']);
    expect(second.skipped).toEqual(['Maisy']);
  });
  it('rejects a green child exit when it did not record a successful capture', async () => {
    const deps = fixture();
    deps.run = vi.fn(async () => {});
    expect((await runSnapshotCycle(tasks, deps)).failed).toEqual(['Nick', 'Maisy']);
  });
  it('starts a new refresh after four hours instead of stopping for the day', async () => {
    const deps = fixture();
    await runSnapshotCycle(tasks, deps);
    expect((await runSnapshotCycle(tasks, deps)).skipped).toHaveLength(2);
    deps.now = () => new Date('2026-12-02T13:01:00Z');
    // Fixture writes old capture times: the cycle must reject stale completion evidence.
    expect((await runSnapshotCycle(tasks, deps)).failed).toHaveLength(2);
  });
});
