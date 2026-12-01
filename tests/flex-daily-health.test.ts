import { describe, expect, it } from 'vitest';
import { cashBalances, navSnapshots, positions } from '../src/db/schema';
import {
  classifyFlexFailure,
  flexStatementGapMessage,
  getLatestFlexStatementDates,
  hasFreshFlexStatement,
  isFlexStatementNotReady,
  type DatabaseLike,
} from '../src/lib/ingestion/flex/dailyHealth';

describe('Flex daily health semantics', () => {
  it('recognises an unpublished statement as an expected polling outcome', () => {
    const error = 'Flex API error: Statement could not be generated at this time. Please try again shortly.';

    expect(isFlexStatementNotReady(error)).toBe(true);
    expect(classifyFlexFailure(error, false)).toBe('expected');
  });

  it('treats later failures as expected after a daily capture', () => {
    expect(classifyFlexFailure('Flex API error: Too many requests', true)).toBe('expected');
  });

  it('keeps an uncovered non-publication failure actionable', () => {
    expect(classifyFlexFailure('Network error connecting to Flex API', false)).toBe('failed');
  });
});

const CASH_ONLY = '00000000-0000-4000-8000-000000000001';
const WITH_POSITIONS = '00000000-0000-4000-8000-000000000002';
const STALE = '00000000-0000-4000-8000-000000000003';
const EMPTY = '00000000-0000-4000-8000-000000000004';

type DateRow = { accountId: string; statementDate: string | null };

function fakeDatabase(rows: Map<object, DateRow[]>): DatabaseLike {
  return {
    select() {
      return {
        from(table: object) {
          const matched = rows.get(table) ?? [];
          return {
            where() {
              return {
                groupBy: async () => matched,
              };
            },
          };
        },
      };
    },
  } as unknown as DatabaseLike;
}

describe('Flex statement date coverage', () => {
  it('accepts a cash-only account from NAV or cash statement dates', async () => {
    const database = fakeDatabase(new Map<object, DateRow[]>([
      [positions, []],
      [navSnapshots, [{ accountId: CASH_ONLY, statementDate: '2026-11-27' }]],
      [cashBalances, [{ accountId: CASH_ONLY, statementDate: '2026-11-25' }]],
    ]));

    const latest = await getLatestFlexStatementDates(database, [CASH_ONLY, EMPTY]);

    expect(latest.get(CASH_ONLY)).toBe('2026-11-27');
    expect(hasFreshFlexStatement(latest.get(CASH_ONLY) ?? null, '2026-11-27')).toBe(true);
    expect(latest.get(EMPTY)).toBeNull();
    expect(hasFreshFlexStatement(latest.get(EMPTY) ?? null, '2026-11-27')).toBe(false);
  });

  it('uses the newest statement date across positions, NAV, and cash', async () => {
    const database = fakeDatabase(new Map<object, DateRow[]>([
      [positions, [{ accountId: WITH_POSITIONS, statementDate: '2026-11-27' }]],
      [navSnapshots, [{ accountId: WITH_POSITIONS, statementDate: '2026-11-25' }]],
      [cashBalances, [
        { accountId: WITH_POSITIONS, statementDate: '2026-11-26' },
        { accountId: STALE, statementDate: '2026-11-20' },
      ]],
    ]));

    const latest = await getLatestFlexStatementDates(database, [WITH_POSITIONS, STALE]);

    expect(latest.get(WITH_POSITIONS)).toBe('2026-11-27');
    expect(hasFreshFlexStatement(latest.get(WITH_POSITIONS) ?? null, '2026-11-27')).toBe(true);
    expect(hasFreshFlexStatement(latest.get(STALE) ?? null, '2026-11-27')).toBe(false);
  });

  it('names the account label in the failure text', () => {
    expect(flexStatementGapMessage('Cash Only', null, '2026-11-27'))
      .toBe('No Flex statement date stored for Cash Only; expected at least 2026-11-27');
    expect(flexStatementGapMessage('Book A', '2026-11-20', '2026-11-27'))
      .toBe('Flex statement for Book A is behind: latest 2026-11-20, expected at least 2026-11-27');
  });
});
