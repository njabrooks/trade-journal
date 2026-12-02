/** Independent read-only monitor; needs the database connection, not API secrets. */
import { closeDb } from './lib/db.js';
import { loadSnapshotHealth } from './lib/snapshot-health.js';

async function main() {
  const health = await loadSnapshotHealth();
  console.log(JSON.stringify(health, null, 2));
  if (!health.sources.length || health.sources.some(source => source.state === 'stale' || source.state === 'unverified')) process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(closeDb);
