import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const report = require('../../.github/scripts/report-pr-main.cjs');
const owner = 'casn';
const repo = 'site';
const sha = 'a'.repeat(40);
const mergeAt = '2026-01-01T10:06:00Z';
const workflow = { id: 1, run_attempt: 1, head_sha: sha, head_branch: 'main', conclusion: 'success' };
const pull = {
  number: 42, merge_commit_sha: sha, created_at: '2026-01-01T10:00:00Z', merged_at: mergeAt,
  base: { ref: 'main', repo: { full_name: `${owner}/${repo}` } },
};
const quality = { name: 'quality', conclusion: 'success', completed_at: '2026-01-01T10:07:00Z' };
const skippedDeployment = { name: 'deploy-production', conclusion: 'skipped', completed_at: '2026-01-01T10:07:00Z' };

function rollout(smokeAt) {
  return {
    name: 'deploy-promoted', conclusion: 'success', completed_at: '2026-01-01T10:10:05Z',
    steps: [{ name: 'Deploy and verify immutable release', conclusion: 'success', completed_at: smokeAt }],
  };
}

async function run(jobs) {
  const warnings = [];
  let summary;
  await report({
    github: { paginate: async route => route.includes('/pulls') ? [pull] : jobs },
    context: { repo: { owner, repo }, payload: { workflow_run: workflow } },
    core: {
      warning: message => warnings.push(message),
      summary: { addRaw: text => ({ write: async () => { summary = text; } }) },
    },
  });
  return { summary, warnings };
}

test('measures through production verification and excludes job cleanup', async () => {
  const { summary, warnings } = await run([quality, skippedDeployment, rollout('2026-01-01T10:09:59Z')]);
  assert.match(summary, /PR opened → green main \| 7m 00s/);
  assert.match(summary, /PR opened → production smoke \| 9m 59s/);
  assert.match(summary, /Within goal/);
  assert.deepEqual(warnings, []);
});

test('does not count a skipped deployment as production smoke', async () => {
  const { summary, warnings } = await run([quality, skippedDeployment]);
  assert.match(summary, /no successful production smoke/i);
  assert.equal(warnings.length, 1);
});

test('exactly ten minutes misses the under-ten-minute target', async () => {
  const { summary, warnings } = await run([quality, rollout('2026-01-01T10:10:00Z')]);
  assert.match(summary, /Over goal/);
  assert.match(warnings[0], /10m 00s/);
});
