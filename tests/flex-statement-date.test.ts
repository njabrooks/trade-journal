import { describe, expect, it } from 'vitest';
import {
  expectedFlexStatementDate,
  flexStatementCheckpoint,
  isNyseBusinessDay,
  isNyseHoliday,
  previousNyseBusinessDay,
} from '../src/lib/ingestion/flex/statementDate';

describe('expected Flex statement date', () => {
  it('expects the previous NYSE session on a normal weekday checkpoint', () => {
    // Tuesday 15:00Z is 10:00 ET. The session due then is Monday.
    expect(expectedFlexStatementDate(new Date('2026-12-01T15:00:00Z'))).toBe('2026-11-30');
    expect(expectedFlexStatementDate(new Date('2026-12-01T15:47:00Z'))).toBe('2026-11-30');
  });

  it('keeps the same answer after UTC midnight, including past midnight in New York', () => {
    const onTime = expectedFlexStatementDate(new Date('2026-11-30T15:00:00Z'));
    const afterUtcMidnight = expectedFlexStatementDate(new Date('2026-12-01T05:29:00Z'));
    const stillMondayEvening = expectedFlexStatementDate(new Date('2026-11-24T01:59:00Z'));
    const mondayCheckpoint = expectedFlexStatementDate(new Date('2026-11-23T15:00:00Z'));

    expect(onTime).toBe('2026-11-27');
    expect(afterUtcMidnight).toBe(onTime);
    expect(stillMondayEvening).toBe('2026-11-20');
    expect(mondayCheckpoint).toBe(stillMondayEvening);
  });

  it('does not advance the checkpoint before 15:00 UTC', () => {
    expect(flexStatementCheckpoint(new Date('2026-12-01T14:59:59Z')).toISOString())
      .toBe('2026-11-30T15:00:00.000Z');
    expect(flexStatementCheckpoint(new Date('2026-12-01T15:00:00Z')).toISOString())
      .toBe('2026-12-01T15:00:00.000Z');
  });

  it('treats the weekend as the Friday session', () => {
    expect(isNyseBusinessDay('2026-11-28')).toBe(false);
    expect(isNyseBusinessDay('2026-11-29')).toBe(false);
    expect(previousNyseBusinessDay('2026-11-28')).toBe('2026-11-27');
    expect(expectedFlexStatementDate(new Date('2026-11-28T16:00:00Z'))).toBe('2026-11-27');
    expect(expectedFlexStatementDate(new Date('2026-11-29T16:00:00Z'))).toBe('2026-11-27');
    expect(expectedFlexStatementDate(new Date('2026-11-30T15:00:00Z'))).toBe('2026-11-27');
  });

  it('skips Thanksgiving 2026 and keeps the Friday after it as a trading day', () => {
    expect(isNyseHoliday('2026-11-26')).toBe(true);
    expect(isNyseBusinessDay('2026-11-26')).toBe(false);
    expect(isNyseBusinessDay('2026-11-27')).toBe(true);
    expect(isNyseHoliday('2026-11-27')).toBe(false);

    // Friday 15:00Z expects Wednesday; Thursday was closed.
    expect(expectedFlexStatementDate(new Date('2026-11-27T15:00:00Z'))).toBe('2026-11-25');
    // A delayed Thursday check that starts Friday morning still expects Wednesday.
    expect(expectedFlexStatementDate(new Date('2026-11-27T05:29:00Z'))).toBe('2026-11-25');
    // Monday expects the Friday session, not the holiday.
    expect(expectedFlexStatementDate(new Date('2026-11-30T15:47:00Z'))).toBe('2026-11-27');
  });

  it('observes Good Friday and a Saturday Independence Day', () => {
    expect(isNyseHoliday('2026-04-03')).toBe(true);
    expect(isNyseHoliday('2025-04-18')).toBe(true);
    expect(expectedFlexStatementDate(new Date('2026-04-06T15:00:00Z'))).toBe('2026-04-02');

    expect(isNyseHoliday('2026-07-03')).toBe(true);
    expect(isNyseBusinessDay('2026-07-02')).toBe(true);
    expect(expectedFlexStatementDate(new Date('2026-07-06T15:00:00Z'))).toBe('2026-07-02');
  });

  it('does not close the exchange for Columbus Day', () => {
    expect(isNyseBusinessDay('2026-10-12')).toBe(true);
  });
});