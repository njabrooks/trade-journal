import { snapshotRefreshDue, type SnapshotAccount } from './snapshotFreshness';

export interface SnapshotTask {
  key: string;
  script: string;
  args: string[];
  accountIds: string[];
}
export interface SnapshotCycleDependencies {
  now(): Date;
  accounts(): Promise<SnapshotAccount[]>;
  run(task: SnapshotTask): Promise<void>;
  log(message: string): void;
}

/** Failed accounts do not prevent the other sources from completing. */
export async function runSnapshotCycle(tasks: SnapshotTask[], deps: SnapshotCycleDependencies, force = false) {
  const completed: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  let currentAccounts = await deps.accounts();
  for (const task of tasks) {
    const accounts = currentAccounts.filter(account => task.accountIds.includes(account.id));
    if (!force && accounts.length && !accounts.some(account => snapshotRefreshDue(account, deps.now()))) {
      skipped.push(task.key);
      continue;
    }
    const startedAt = deps.now().getTime();
    try {
      await deps.run(task);
      currentAccounts = await deps.accounts();
      const after = currentAccounts.filter(account => task.accountIds.includes(account.id));
      if (!after.length || after.length !== task.accountIds.length || after.some(account => !account.capture || Date.parse(account.capture.capturedAt) < startedAt)) {
        throw new Error('No new successful account-capture evidence was written');
      }
      completed.push(task.key);
      deps.log(`${task.key}: captured`);
    } catch (error) {
      failed.push(task.key);
      deps.log(`${task.key}: failed — ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { completed, skipped, failed };
}
