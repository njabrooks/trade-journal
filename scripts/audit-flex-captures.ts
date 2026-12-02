/** Read-only comparison of saved Flex NAV/position rows with the remote database. */
import { db, closeDb, schema } from './lib/db.js';
import { and, eq, gte, lte } from 'drizzle-orm';
import { readFileSync, readdirSync } from 'fs';
import { resolve, join } from 'path';
import Papa from 'papaparse';
import { normalizeFlexNavRow } from '../src/lib/ingestion/flex/nav.js';

async function main() {
  const folder = process.argv[2];
  const from = process.argv[3];
  const to = process.argv[4];
  if (!folder || !/^\d{4}-\d{2}-\d{2}$/.test(from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(to ?? '')) {
    throw new Error('Usage: audit-flex-captures.ts <capture-directory> <from YYYY-MM-DD> <to YYYY-MM-DD>');
  }
  const accounts = await db.select().from(schema.accounts).where(eq(schema.accounts.brokerName, 'IBKR'));
  const nav = await db.select().from(schema.navSnapshots).where(and(gte(schema.navSnapshots.reportDate, from), lte(schema.navSnapshots.reportDate, to)));
  const positions = await db.select().from(schema.positions).where(and(gte(schema.positions.snapshotDate, from), lte(schema.positions.snapshotDate, to)));
  const expectedNav = new Map<string, { label: string; date: string; amount: number; cash: number | null }>();
  const expectedPositions = new Map<string, { label: string; date: string; quantity: number }>();
  for (const filename of readdirSync(resolve(folder)).filter(name => name.endsWith('.csv'))) {
    const parsed = Papa.parse<string[]>(readFileSync(join(folder, filename), 'utf-8'), { skipEmptyLines: true });
    if (parsed.errors.length) throw new Error(`Invalid saved CSV ${filename}`);
    const headers = new Map<string, string[]>();
    for (const row of parsed.data) {
      if (row[0] === 'HEADER') headers.set(row[1], row.slice(2));
      if (row[0] !== 'DATA' || !['EQUT', 'POST'].includes(row[1])) continue;
      const header = headers.get(row[1]);
      if (!header) continue;
      const raw = Object.fromEntries(header.map((name, index) => [name, row[index + 2]]));
      const account = accounts.find(account => account.brokerAccountId === raw.ClientAccountID);
      if (!account) throw new Error('Saved report contains an unknown IBKR account');
      const date = raw.ReportDate?.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
      if (!date || date < from || date > to) continue;
      if (row[1] === 'EQUT') {
        const normalized = normalizeFlexNavRow(raw, account.id);
        expectedNav.set(`${account.id}:${date}`, { label: account.label ?? account.id, date, amount: Number(normalized.total), cash: normalized.cash == null ? null : Number(normalized.cash) });
      } else {
        const key = `${account.id}:${date}:${raw.Conid || raw.Symbol}`;
        expectedPositions.set(key, { label: account.label ?? account.id, date, quantity: Number(raw.Quantity) });
      }
    }
  }
  const failures: string[] = [];
  for (const [key, expected] of expectedNav) {
    const actual = nav.find(row => `${row.accountId}:${row.reportDate}` === key);
    if (!actual || Math.abs(Number(actual.total) - expected.amount) > 0.01) failures.push(`${expected.label} ${expected.date}: NAV differs from source`);
    if (expected.cash != null && (!actual || actual.cash == null || Math.abs(Number(actual.cash) - expected.cash) > 0.01)) failures.push(`${expected.label} ${expected.date}: NAV cash differs from source`);
  }
  for (const [key, expected] of expectedPositions) {
    const actual = positions.find(row => `${row.accountId}:${row.snapshotDate}:${row.conid || row.symbol}` === key);
    if (!actual || Math.abs(Number(actual.quantity) - expected.quantity) > 0.00000001) failures.push(`${expected.label} ${expected.date}: position quantity differs from source`);
  }
  for (const actual of positions) {
    if (!expectedNav.has(`${actual.accountId}:${actual.snapshotDate}`) || Number(actual.quantity) === 0) continue;
    if (!expectedPositions.has(`${actual.accountId}:${actual.snapshotDate}:${actual.conid || actual.symbol}`)) {
      const label = accounts.find(account => account.id === actual.accountId)?.label ?? actual.accountId;
      failures.push(`${label} ${actual.snapshotDate}: stored position absent from source`);
    }
  }
  if (!expectedNav.size || !expectedPositions.size) throw new Error('No NAV/position source rows found in the requested date range');
  console.log(JSON.stringify({ from, to, sourceNavRows: expectedNav.size, sourcePositionRows: expectedPositions.size, mismatches: failures }, null, 2));
  if (failures.length) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(closeDb);
