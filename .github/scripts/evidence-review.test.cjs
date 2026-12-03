const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const update = require('./evidence-review.cjs');

async function fixture(callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-review-'));
  const writes = [];
  const issues = [];
  const report = { schema_version: 1, evidence_time: '2026-12-03', capabilities: [{ id: 'fixture', status: 'review-needed' }], registry: { status: 'current', diagnostics: [] } };
  const save = () => {
    fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report));
    fs.writeFileSync(path.join(directory, 'report.md'), '# Overdue review\n');
  };
  const api = {
    listForRepo: () => {},
    create: async args => { writes.push(args); const issue = { number: 7, ...args }; issues.push(issue); return { data: issue }; },
    update: async args => { writes.push(args); Object.assign(issues.find(i => i.number === args.issue_number), args); },
  };
  const args = { github: { rest: { issues: api }, paginate: async () => issues.filter(i => i.state !== 'closed') },
    context: { repo: { owner: 'fixture', repo: 'fixture' } }, core: { info() {} }, directory };
  try { save(); await callback({ args, writes, issues, report, save }); }
  finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

test('unchanged expiry sends one issue, with no daily updates', async () => fixture(async f => {
  await update(f.args);
  f.report.evidence_time = '2026-12-04'; f.save();
  await update(f.args);
  assert.equal(f.writes.length, 1);
  assert.equal(f.issues.length, 1);
}));

test('reuses the known issue and preserves its human-authored body', async () => fixture(async f => {
  f.issues.push({ number: 131, body: 'Existing review and original evidence.' });
  await update({ ...f.args, existingIssue: 131 });
  assert.equal(f.issues.length, 1);
  assert.ok(f.issues[0].body.startsWith('Existing review and original evidence.'));
  f.report.capabilities.push({ id: 'another', status: 'invalid' }); f.save();
  await update({ ...f.args, existingIssue: 131 });
  assert.equal(f.writes.length, 2);
  assert.equal(f.issues[0].body.split('<!-- capability-evidence-review -->').length, 2);
}));

test('recovery closes monitor-owned issues but preserves human-owned issues', async () => fixture(async f => {
  await update(f.args);
  f.report.capabilities[0].status = 'current'; f.save();
  await update(f.args);
  assert.equal(f.issues[0].state, 'closed');
  f.issues.push({ number: 131, body: 'Human review still required.' });
  await update({ ...f.args, existingIssue: 131 });
  assert.equal(f.issues[1].state, undefined);
}));

test('broken monitor report causes no issue mutation', async () => fixture(async f => {
  f.report.capabilities = []; f.save();
  await assert.rejects(update(f.args), /Unexpected evidence monitor report/);
  assert.equal(f.writes.length, 0);
}));

test('a stale published dependency keeps the review open after local renewal', async () => fixture(async f => {
  await update(f.args);
  f.report.capabilities[0].status = 'current';
  f.report.registry.status = 'review-needed'; f.save();
  await update(f.args);
  assert.notEqual(f.issues[0].state, 'closed');
}));
