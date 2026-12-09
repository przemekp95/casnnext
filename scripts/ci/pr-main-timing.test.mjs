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

async function run(jobs, { release = pull, commits = [], associated = {}, integrationBranch, linkedPull, trees = {} } = {}) {
  const warnings = [];
  let summary;
  await report({
    github: {
      rest: {
        pulls: { get: async () => ({ data: linkedPull }) },
        git: { getCommit: async ({ commit_sha }) => ({ data: { tree: { sha: trees[commit_sha] } } }) },
      },
      async paginate(route, { commit_sha }) {
        if (route.endsWith('/jobs')) return jobs;
        if (route.endsWith('/commits')) return commits.map(sha => ({ sha }));
        return commit_sha === sha ? [release] : associated[commit_sha] ?? [];
      },
    },
    integrationBranch,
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

const devCommit = 'd'.repeat(40);
const earlierCommit = 'e'.repeat(40);
const release = { ...pull, head: { ...pull.base, ref: 'dev', sha: devCommit } };
function devPull(number, commit, created_at, ref = 'dev') {
  return {
    ...pull, number, created_at, merge_commit_sha: commit,
    merged_at: '2026-01-01T10:01:00Z',
    base: { ...pull.base, ref },
  };
}

test('uses the earliest included PR into dev and covers both green main and exact production smoke', async () => {
  const { summary, warnings } = await run([quality, rollout('2026-01-01T10:08:00Z')], {
    release, commits: [earlierCommit, devCommit],
    associated: {
      [earlierCommit]: [devPull(39, earlierCommit, '2026-01-01T09:58:00Z')],
      [devCommit]: [devPull(40, devCommit, '2026-01-01T10:00:00Z')],
    },
  });
  assert.match(summary, /First dev PR #39 · Release PR #42/);
  assert.match(summary, /PR opened → green main \| 9m 00s/);
  assert.match(summary, /PR opened → production smoke \| 10m 00s/);
  assert.match(summary, /Over goal/);
  assert.equal(warnings.length, 1);
});

test('flags missing attribution for a promotion PR instead of starting from that PR', async () => {
  const { summary, warnings } = await run([quality, rollout('2026-01-01T10:08:00Z')], {
    release, commits: [devCommit],
    associated: { [devCommit]: [devPull(40, devCommit, '2026-01-01T10:00:00Z', 'other')] },
  });
  assert.match(summary, /First dev PR unconfirmed/);
  assert.equal(warnings.length, 1);
});

test('honors a configured integration branch', async () => {
  const { summary } = await run([quality, rollout('2026-01-01T10:08:00Z')], {
    release: { ...release, head: { ...release.head, ref: 'integration' } },
    integrationBranch: 'integration', commits: [devCommit],
    associated: { [devCommit]: [devPull(40, devCommit, '2026-01-01T10:00:00Z', 'integration')] },
  });
  assert.match(summary, /First integration PR #40/);
});

test('cannot meet the goal when green main completes after the deadline and after smoke', async () => {
  const { summary, warnings } = await run([
    { ...quality, completed_at: '2026-01-01T10:10:01Z' },
    rollout('2026-01-01T10:09:59Z'),
  ]);
  assert.match(summary, /Over goal/);
  assert.match(warnings[0], /10m 01s/);
});

const companion = { ...release, head: { ...release.head, ref: 'release/dev-40' } };
const linkedPull = devPull(40, devCommit, '2026-01-01T09:59:00Z');
const matchingTrees = { [sha]: 't'.repeat(40), [devCommit]: 't'.repeat(40) };

test('starts a companion release at the linked dev PR when both final Git trees match', async () => {
  const { summary, warnings } = await run([quality, rollout('2026-01-01T10:08:00Z')], {
    release: companion, linkedPull, trees: matchingTrees,
  });
  assert.match(summary, /First dev PR #40 · Release PR #42/);
  assert.match(summary, /PR opened → production smoke \| 9m 00s/);
  assert.deepEqual(warnings, []);
});

test('rejects a companion when the merged dev tree differs or the dev PR merges after main', async () => {
  for (const options of [
    { linkedPull, trees: { ...matchingTrees, [devCommit]: 'u'.repeat(40) } },
    { linkedPull: { ...linkedPull, merged_at: '2026-01-01T10:07:00Z' }, trees: matchingTrees },
  ]) {
    const { summary, warnings } = await run([quality, rollout('2026-01-01T10:08:00Z')], {
      release: companion, ...options,
    });
    assert.match(summary, /First dev PR unconfirmed/);
    assert.equal(warnings.length, 1);
  }
});
