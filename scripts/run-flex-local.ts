/** Home Hub Flex capture. Run via scripts/cron/flex-ingestion.sh for locking. */
import { db, closeDb, schema } from './lib/db.js';
import { eq } from 'drizzle-orm';
import { createHash } from 'crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, join } from 'path';
import { spawn } from 'child_process';
import { fetchFlexQuery } from '../src/lib/ingestion/flex/api.js';
import { localFlexHour, localFlexTargetDate, runLocalFlexCycle, type LocalFlexConfig, type LocalFlexState } from '../src/lib/ingestion/flex/localCycle.js';

function child(script: string, args: string[] = []): Promise<void> {
  return new Promise((accept, reject) => {
    const processChild = spawn(process.execPath, ['--env-file=.env.local', '--import', 'tsx', script, ...args], {
      stdio: 'inherit', env: process.env,
    });
    processChild.once('error', reject);
    processChild.once('exit', code => code === 0 ? accept() : reject(new Error(`${script} exited ${code}`)));
  });
}

async function main() {
  const now = new Date();
  const target = localFlexTargetDate(now);
  const root = resolve('logs/flex-captures', target);
  const stateFile = join(root, 'state.json');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const state: LocalFlexState = existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, 'utf-8'))
    : { version: 1, statementDate: target, reports: {} };
  if (state.version !== 1 || state.statementDate !== target || !state.reports) {
    throw new Error('Invalid Flex checkpoint; refusing to overwrite it');
  }
  if (process.argv.includes('--status')) {
    console.log(JSON.stringify(state, null, 2));
    return;
  }
  if (localFlexHour(now) < 4 && !process.argv.includes('--force')) {
    console.log('Before the 04:00 Europe/London polling window; no Flex requests.');
    return;
  }
  const rows = await db.select().from(schema.flexQueryConfigs).where(eq(schema.flexQueryConfigs.isActive, true));
  if (!rows.length) { console.log('No active Flex configurations; nothing to capture.'); return; }
  const configs: LocalFlexConfig[] = rows.map(row => {
    if (row.queryType !== 'positions' && row.queryType !== 'trades') throw new Error('Unsupported Flex query type');
    return {
      id: row.id, accountId: row.accountId, name: row.queryName, type: row.queryType,
      fingerprint: createHash('sha256').update(JSON.stringify([
        row.accountId, row.queryType, row.queryId || process.env[`IBKR_FLEX_${row.queryType.toUpperCase()}_QUERY_ID`],
      ])).digest('hex'),
    };
  });
  const reportPath = (id: string) => join(root, `${id}.csv`);
  const save = (value: LocalFlexState) => {
    const temp = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    renameSync(temp, stateFile);
  };
  const result = await runLocalFlexCycle(configs, state, {
    now: () => new Date(),
    log: message => console.log(`[Flex Local] ${message}`),
    save,
    readReport: id => existsSync(reportPath(id)) ? readFileSync(reportPath(id), 'utf-8') : null,
    writeReport: (id, csv) => {
      const temp = `${reportPath(id)}.${process.pid}.tmp`;
      writeFileSync(temp, csv, { mode: 0o600 });
      renameSync(temp, reportPath(id));
    },
    download: async config => {
      const row = rows.find(row => row.id === config.id)!;
      return (await fetchFlexQuery({
        configId: row.id, flexToken: row.flexToken ?? undefined,
        queryId: row.queryId ?? undefined, queryType: config.type,
      })).csv;
    },
    ingest: config => child('scripts/run-flex-ingestion.ts', ['--config-id', config.id, '--input-csv', reportPath(config.id)]),
    bridge: async trades => {
      if (!trades.length) return;
      let userId = process.env.EVENT_SOURCING_USER_ID;
      if (!userId) {
        const users = await db.select({ id: schema.events.userId }).from(schema.events).groupBy(schema.events.userId).limit(2);
        if (users.length !== 1) throw new Error('Set EVENT_SOURCING_USER_ID: cannot determine a single event owner');
        userId = users[0].id;
      }
      const bridgeDir = mkdtempSync(join(tmpdir(), 'flex-bridge-'));
      try {
        for (const config of trades) copyFileSync(reportPath(config.id), join(bridgeDir, `${config.id}.csv`));
        await child('scripts/bridge-flex-to-events.ts', ['--csv-dir', bridgeDir, '--user', userId]);
      } finally {
        rmSync(bridgeDir, { recursive: true, force: true });
      }
    },
    prices: () => child('scripts/extract-ibkr-prices.ts'),
  });
  console.log(JSON.stringify({ statementDate: target, ...result }));
  // Keep polling after the deadline so late publication or a wake from sleep recovers.
  if (!result.complete && localFlexHour(new Date()) >= 16) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(closeDb);
