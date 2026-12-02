import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn, spawnSync } from 'child_process';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(program: string) {
  const root = mkdtempSync(join(tmpdir(), 'flex-wrapper-test-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts/cron'), { recursive: true });
  const wrapper = join(root, 'scripts/cron/portfolio-snapshots.sh');
  copyFileSync('scripts/cron/portfolio-snapshots.sh', wrapper);
  const fakeNode = join(root, 'fake-node');
  writeFileSync(fakeNode, '#!/usr/bin/env python3\n' + program);
  chmodSync(fakeNode, 0o755);
  const env = { ...process.env, TJ_SNAPSHOT_NODE_BIN: fakeNode, TJ_SNAPSHOT_TIMEOUT_SECONDS: '2', TJ_SNAPSHOT_NOTIFY: '0' };
  return { root, wrapper, env };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Fixture did not start');
}
describe('Portfolio scheduled process boundary', () => {
  it('prevents overlapping invocations and releases the lock after normal completion', async () => {
    const { root, wrapper, env } = fixture("import pathlib,time\npathlib.Path('started').touch()\ntime.sleep(1)\n");
    const first = spawn('bash', [wrapper], { env, stdio: 'ignore' });
    const done = new Promise<number | null>(resolve => first.once('exit', resolve));
    await until(() => existsSync(join(root, 'started')));
    const second = spawnSync('bash', [wrapper], { env, encoding: 'utf-8' });
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('already running');
    expect(await done).toBe(0);
    expect(spawnSync('bash', [wrapper], { env }).status).toBe(0);
    expect(readFileSync(join(root, 'logs/cron-status.tsv'), 'utf-8').trim().split('\n')).toHaveLength(2);
  }, 10000);
  it('times out the process group and records the failure', async () => {
    const { root, wrapper, env } = fixture("import pathlib,subprocess,time\np=subprocess.Popen(['sleep','60'])\npathlib.Path('child-pid').write_text(str(p.pid))\ntime.sleep(60)\n");
    const result = spawnSync('bash', [wrapper], { env: { ...env, TJ_SNAPSHOT_TIMEOUT_SECONDS: '1' }, timeout: 15000 });
    expect(result.status).toBe(124);
    expect(readFileSync(join(root, 'logs/cron-status.tsv'), 'utf-8')).toContain('\tportfolio-snapshots\t124');
    const pid = Number(readFileSync(join(root, 'child-pid'), 'utf-8'));
    // A killed child may briefly remain as a zombie until the OS reaps it.
    const processState = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8' }).stdout.trim();
    expect(processState === '' || processState.startsWith('Z')).toBe(true);
  }, 20000);
  it('keeps the lock in the capture process if the wrapper is killed', async () => {
    const { root, wrapper, env } = fixture("import os,pathlib,time\npathlib.Path('capture-pid').write_text(str(os.getpid()))\ntime.sleep(60)\n");
    const first = spawn('bash', [wrapper], { env: { ...env, TJ_SNAPSHOT_TIMEOUT_SECONDS: '60' }, stdio: 'ignore' });
    const done = new Promise(resolve => first.once('exit', resolve));
    await until(() => existsSync(join(root, 'capture-pid')));
    const pid = Number(readFileSync(join(root, 'capture-pid'), 'utf-8'));
    try {
      first.kill('SIGKILL');
      await done;
      const overlap = spawnSync('bash', [wrapper], { env, encoding: 'utf-8' });
      expect(overlap.status).toBe(0);
      expect(overlap.stdout).toContain('already running');
    } finally {
      process.kill(-pid, 'SIGKILL');
    }
  }, 10000);
});
