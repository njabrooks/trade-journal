export function parseManualSnapshotDate(args: string[], now: Date): string {
  const index = args.indexOf('--date');
  const date = index < 0 ? now.toISOString().slice(0, 10) : args[index + 1];
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || date > now.toISOString().slice(0, 10)) {
    throw new Error('--date requires a valid, non-future YYYY-MM-DD');
  }
  return date;
}
