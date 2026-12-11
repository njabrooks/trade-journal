/** Scheduled current-balance refresh; separate from the manual accounting engine. */
import { db, closeDb, schema } from './lib/db.js';
import { spawn } from 'child_process';
import { inArray } from 'drizzle-orm';
import { loadSnapshotAccounts, loadSnapshotHealth } from './lib/snapshot-health.js';
import { runMorningWatch } from './lib/morning-watch-webhook.js';
import { runSnapshotCycle, type SnapshotTask } from '../src/lib/portfolio/snapshotCycle.js';
import { parseSolanaWallets } from '../src/lib/ingestion/solana/api.js';
import { upsertAccount } from '../src/lib/ingestion/flex/account.js';

async function runChild(task: SnapshotTask): Promise<void> {
  await new Promise<void>((accept, reject) => {
    const child = spawn(process.execPath, ['--env-file=.env.local', '--import', 'tsx', task.script, ...task.args], { stdio: 'inherit', env: process.env });
    let expired = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => {
      expired = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
    }, 240_000);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('exit', code => {
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      if (code === 0 && !expired) accept();
      else reject(new Error(expired ? 'Capture timed out after four minutes' : `Capture exited ${code}`));
    });
  });
}

async function main() {
  let wallets: ReturnType<typeof parseSolanaWallets> = [];
  let invalidWalletConfig = false;
  try { wallets = parseSolanaWallets(); } catch { invalidWalletConfig = true; }
  // Match the ingestor's account registration, including new empty wallets.
  let accounts = await db.select().from(schema.accounts);
  for (const wallet of wallets) if (!accounts.some(account => account.brokerAccountId === wallet.address)) {
    await upsertAccount({ brokerAccountId: wallet.address, brokerName: 'Solana', baseCurrency: 'USD', label: wallet.label });
    accounts = await db.select().from(schema.accounts);
  }
  const ids = (broker: string, key?: string) => accounts.filter(a => a.isActive !== false && a.brokerName === broker && (!key || a.brokerAccountId === key)).map(a => a.id);
  const tasks: SnapshotTask[] = [
    { key: 'HyperLiquid', script: 'scripts/ingest-hyperliquid.ts', args: [], accountIds: ids('HyperLiquid', process.env.HYPERLIQUID_WALLET_ADDRESS) },
    { key: 'Coinbase Prime', script: 'scripts/ingest-coinbase-prime.ts', args: [], accountIds: ids('CoinbasePrime', process.env.COINBASE_PRIME_PORTFOLIO_ID) },
    ...['NICK', 'MAISY'].map(owner => ({ key: `Kraken ${owner}`, script: 'scripts/ingest-kraken.ts', args: ['--account', owner], accountIds: ids('Kraken', `${owner === 'NICK' ? 'Nick' : 'Maisy'}_KRAKEN`) })),
    { key: 'Deribit', script: 'scripts/ingest-deribit.ts', args: [], accountIds: ids('Deribit') },
    ...wallets.map(wallet => ({ key: `Solana ${wallet.label}`, script: 'scripts/ingest-solana.ts', args: ['--wallet-label', wallet.label], accountIds: ids('Solana', wallet.address) })),
    ...(invalidWalletConfig ? [{ key: 'Solana configuration', script: 'scripts/ingest-solana.ts', args: [], accountIds: ids('Solana') }] : []),
    { key: 'Property and FTX', script: 'scripts/ingest-manual-snapshots.ts', args: [], accountIds: [...ids('Manual'), ...ids('FTX')] },
  ];
  const filterIndex = process.argv.indexOf('--source');
  const filter = filterIndex < 0 ? null : process.argv[filterIndex + 1];
  const enabled = tasks.filter(task => task.accountIds.length > 0);
  const selected = filter == null ? enabled : enabled.filter(task => task.key.toLowerCase() === filter.toLowerCase());
  if (!selected.length || filterIndex >= 0 && !filter) throw new Error('Unknown --source name');
  const result = await runSnapshotCycle(selected, {
    now: () => new Date(), accounts: loadSnapshotAccounts,
    run: async task => {
      const attempts = await db.insert(schema.ingestionRuns).values(task.accountIds.map(accountId => ({
        jobType: 'snapshot_attempt', status: 'running', trigger: 'scheduled', accountId,
        payload: { source: task.key }, startedAt: new Date(),
      }))).returning({ id: schema.ingestionRuns.id });
      try {
        await runChild(task);
        await db.update(schema.ingestionRuns).set({ status: 'completed', finishedAt: new Date() })
          .where(inArray(schema.ingestionRuns.id, attempts.map(attempt => attempt.id)));
      } catch (error) {
        await db.update(schema.ingestionRuns).set({ status: 'failed', finishedAt: new Date(), error: 'Source process failed; see the local capture log' })
          .where(inArray(schema.ingestionRuns.id, attempts.map(attempt => attempt.id)));
        throw error;
      }
    },
    log: message => console.log(`[Snapshots] ${message}`),
  }, process.argv.includes('--force'));
  const health = await loadSnapshotHealth();
  const morningWatch = await runMorningWatch(health.complete);
  console.log(JSON.stringify({ ...result, health, morningWatch }, null, 2));
  if (health.sources.some(source => source.state === 'stale' || source.state === 'unverified')) process.exitCode = 2;
  else if (result.failed.length) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 2; }).finally(closeDb);
