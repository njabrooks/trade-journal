import Papa from 'papaparse';
import { previousNyseBusinessDay, zonedIsoDate } from './statementDate';

export interface LocalFlexConfig {
  id: string;
  accountId: string;
  name: string;
  type: 'positions' | 'trades';
  fingerprint: string;
}

export interface LocalFlexReport {
  fingerprint: string;
  capturedAt?: string;
  ingestedAt?: string;
  error?: string;
}

export interface LocalFlexState {
  version: 1;
  statementDate: string;
  reports: Record<string, LocalFlexReport>;
  bridgedAt?: string;
  pricedAt?: string;
  pipelineError?: string;
}

export interface LocalFlexDependencies {
  now(): Date;
  download(config: LocalFlexConfig): Promise<string>;
  readReport(id: string): string | null;
  writeReport(id: string, csv: string): void;
  ingest(config: LocalFlexConfig): Promise<void>;
  bridge(configs: LocalFlexConfig[]): Promise<void>;
  prices(): Promise<void>;
  save(state: LocalFlexState): void;
  log(message: string): void;
}

/** Morning polling targets yesterday's session even before the health deadline. */
export function localFlexTargetDate(now: Date): string {
  return previousNyseBusinessDay(zonedIsoDate(now, 'Europe/London'));
}

export function localFlexHour(now: Date): number {
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23',
  }).format(now));
}

/** Require fresh report dates for every account, including cash-only children. */
export function hasCurrentFlexCsv(csv: string, target: string): boolean {
  const parsed = Papa.parse<string[]>(csv, { skipEmptyLines: true });
  if (parsed.errors.length) throw new Error('Invalid Flex CSV');
  const headers = new Map<string, string[]>();
  const latest = new Map<string, string>();
  for (const row of parsed.data) {
    if (row[0] === 'HEADER') headers.set(row[1], row);
    if (row[0] !== 'DATA' || !['POST', 'EQUT', 'FXPO', 'CTRN'].includes(row[1])) continue;
    const header = headers.get(row[1]);
    if (!header) continue;
    const date = row[header.indexOf('ReportDate')];
    const account = row[header.indexOf('ClientAccountID')];
    if (!account || !date) continue;
    const iso = /^\d{8}$/.test(date)
      ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}` : date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) continue;
    if (iso > (latest.get(account) ?? '')) latest.set(account, iso);
  }
  return latest.size > 0 && [...latest.values()].every(date => date >= target);
}

/** Checkpoint only completed steps. Replays use the existing idempotent writers. */
export async function runLocalFlexCycle(
  configs: LocalFlexConfig[], state: LocalFlexState, deps: LocalFlexDependencies,
): Promise<{ complete: boolean; pending: string[] }> {
  if (!configs.length) throw new Error('No active Flex configurations');
  for (const config of configs) {
    if (state.reports[config.id]?.fingerprint !== config.fingerprint) {
      state.reports[config.id] = { fingerprint: config.fingerprint };
      delete state.bridgedAt;
      delete state.pricedAt;
    }
  }
  const ordered = [...configs].sort((a, b) => Number(a.type === 'trades') - Number(b.type === 'trades'));
  for (const config of ordered) {
    const report = state.reports[config.id];
    if (report.ingestedAt && (state.bridgedAt && state.pricedAt || deps.readReport(config.id))) continue;
    try {
      if (config.type === 'trades') {
        const positions = configs.filter(c => c.type === 'positions' && c.accountId === config.accountId);
        if (!positions.length || !positions.every(c => state.reports[c.id].ingestedAt)) {
          throw new Error('Waiting for the account position report to contain the expected statement date');
        }
      }
      let csv = report.capturedAt ? deps.readReport(config.id) : null;
      if (!csv) {
        csv = await deps.download(config);
        if (config.type === 'positions' && !hasCurrentFlexCsv(csv, state.statementDate)) {
          throw new Error(`Waiting for statement date ${state.statementDate}`);
        }
        deps.writeReport(config.id, csv);
        report.capturedAt = deps.now().toISOString();
        delete report.ingestedAt;
        delete state.bridgedAt;
        delete state.pricedAt;
        deps.save(state);
      }
      await deps.ingest(config);
      report.ingestedAt = deps.now().toISOString();
      delete report.error;
      deps.log(`${config.name}: captured ${state.statementDate}`);
    } catch (error) {
      report.error = error instanceof Error ? error.message : String(error);
      deps.log(`${config.name}: pending — ${report.error}`);
    }
    deps.save(state);
  }
  const pending = configs.filter(c => !state.reports[c.id].ingestedAt).map(c => c.name);
  if (!pending.length) {
    try {
      if (!state.bridgedAt) {
        await deps.bridge(configs.filter(c => c.type === 'trades'));
        state.bridgedAt = deps.now().toISOString();
        deps.save(state);
      }
      if (!state.pricedAt) {
        await deps.prices();
        state.pricedAt = deps.now().toISOString();
        deps.save(state);
      }
      delete state.pipelineError;
    } catch (error) {
      state.pipelineError = error instanceof Error ? error.message : String(error);
      deps.log(`Post-import steps pending — ${state.pipelineError}`);
      pending.push('post-import steps');
    }
  }
  deps.save(state);
  return { complete: pending.length === 0, pending };
}
