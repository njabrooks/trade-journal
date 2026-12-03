// Called only from the trusted default-branch evidence monitor, never PR code.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const marker = '<!-- capability-evidence-review -->';

module.exports = async function ({ github, context, core, directory, existingIssue }) {
  const report = JSON.parse(fs.readFileSync(directory + '/report.json', 'utf8'));
  if (report.schema_version !== 1 || !Array.isArray(report.capabilities) || !report.capabilities.length ||
      !report.registry || [...report.capabilities, report.registry].some(c => !['current', 'review-needed', 'invalid'].includes(c.status))) {
    throw new Error('Unexpected evidence monitor report');
  }
  const { owner, repo } = context.repo;
  // The date is excluded: the same outstanding problem produces no daily edits.
  const fingerprint = createHash('sha256').update(JSON.stringify([report.capabilities, report.registry])).digest('hex');
  const token = '<!-- evidence-fingerprint:' + fingerprint + ' -->';
  const issues = await github.paginate(github.rest.issues.listForRepo, { owner, repo, state: 'open', per_page: 100 });
  const issue = issues.find(i => !i.pull_request && (i.body || '').includes(marker)) ||
    issues.find(i => !i.pull_request && i.number === existingIssue);
  const findings = [...report.capabilities, report.registry].some(c => c.status !== 'current');
  if (!findings) {
    // Keep human-owned issues open; only close a monitor-owned issue on recovery.
    if (issue && (issue.body || '').startsWith(marker)) {
      await github.rest.issues.update({ owner, repo, issue_number: issue.number, state: 'closed' });
    }
    core.info('All owned Capability evidence is current.');
    return;
  }
  if (issue && (issue.body || '').includes(token)) {
    core.info('Evidence review is unchanged: #' + issue.number);
    return;
  }
  const summary = fs.readFileSync(directory + '/report.md', 'utf8');
  const block = marker + '\n' + token + '\n' + summary;
  if (issue) {
    const previous = issue.body || '';
    const prefix = previous.includes(marker) ? previous.slice(0, previous.indexOf(marker)) : previous + '\n\n';
    await github.rest.issues.update({ owner, repo, issue_number: issue.number, body: prefix + block });
    core.info('Updated evidence review #' + issue.number);
  } else {
    const created = await github.rest.issues.create({ owner, repo, title: 'Renew overdue Capability review evidence', body: block });
    core.info('Created evidence review #' + created.data.number);
  }
};
