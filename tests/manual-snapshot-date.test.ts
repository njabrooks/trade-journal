import { describe, expect, it } from 'vitest';
import { parseManualSnapshotDate } from '../src/lib/portfolio/manualSnapshotDate';

describe('Manual snapshot repair date', () => {
  const now = new Date('2026-12-02T18:00:00Z');
  it('defaults to today and accepts an explicit historical date', () => {
    expect(parseManualSnapshotDate([], now)).toBe('2026-12-02');
    expect(parseManualSnapshotDate(['--date', '2026-12-01'], now)).toBe('2026-12-01');
  });
  it.each([['--date'], ['--date', '2026-12-03'], ['--date', '2026-02-30'], ['--date', '2026-99-01']])('refuses missing, future or impossible dates: %j', (...args) => {
    expect(() => parseManualSnapshotDate(args, now)).toThrow();
  });
});
