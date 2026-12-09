const targetSeconds = 600;
const productionJobs = new Set(['deploy-production', 'deploy-promoted']);
const productionSmoke = 'Deploy and verify immutable release';

function duration(seconds) {
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

module.exports = async function reportPrMain({ github, context, core }) {
  const run = context.payload.workflow_run;
  const { owner, repo } = context.repo;
  const repository = `${owner}/${repo}`.toLowerCase();
  const pulls = await github.paginate('GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls', {
    owner, repo, commit_sha: run.head_sha,
  });
  const matches = pulls.filter(pull =>
    pull.merged_at && pull.merge_commit_sha === run.head_sha &&
    pull.base.ref === run.head_branch && pull.base.repo.full_name.toLowerCase() === repository
  );
  if (matches.length !== 1) {
    await core.summary.addRaw('No matching merged PR could be uniquely identified for this commit.').write();
    return;
  }

  const [pull] = matches;
  if (run.conclusion !== 'success') {
    const message = `PR #${pull.number} has not reached green (${run.conclusion}).`;
    core.warning(message);
    await core.summary.addRaw(message).write();
    return;
  }

  const jobs = await github.paginate('GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs', {
    owner, repo, run_id: run.id, attempt_number: run.run_attempt,
  });
  const greenAt = Math.max(...jobs
    .filter(job => job.conclusion === 'success' && !productionJobs.has(job.name))
    .map(job => Date.parse(job.completed_at)));
  const verifiedReleases = jobs
    .filter(job => job.conclusion === 'success' && productionJobs.has(job.name))
    .flatMap(job => (job.steps ?? []).filter(step =>
      step.name === productionSmoke && step.conclusion === 'success'
    ));
  if (verifiedReleases.length !== 1) {
    const message = `PR #${pull.number} has no successful production smoke that can be uniquely identified.`;
    core.warning(message);
    await core.summary.addRaw(message).write();
    return;
  }

  const smokeAt = Date.parse(verifiedReleases[0].completed_at);
  const openedAt = Date.parse(pull.created_at);
  const mergedAt = Date.parse(pull.merged_at);
  if (!(openedAt <= mergedAt && mergedAt <= greenAt && mergedAt <= smokeAt)) {
    const message = `PR #${pull.number} has incomplete or inconsistent timing data.`;
    core.warning(message);
    await core.summary.addRaw(message).write();
    return;
  }

  const total = (smokeAt - openedAt) / 1000;
  const withinGoal = total < targetSeconds;
  if (!withinGoal) {
    core.warning(`PR #${pull.number} took ${duration(total)} to finish production smoke, missing the under-10-minute goal.`);
  }

  await core.summary.addRaw([
    `## PR #${pull.number} to production smoke on \`${run.head_branch}\``,
    '',
    '| Phase | Duration |',
    '| --- | ---: |',
    `| PR opened → merge | ${duration((mergedAt - openedAt) / 1000)} |`,
    `| PR opened → green main | ${duration((greenAt - openedAt) / 1000)} |`,
    `| Merge → production smoke | ${duration((smokeAt - mergedAt) / 1000)} |`,
    `| PR opened → production smoke | ${duration(total)} |`,
    '',
    `**${withinGoal ? 'Within goal' : 'Over goal'}** · Goal: under 10m 00s · CI attempt: ${run.run_attempt}`,
  ].join('\n')).write();
};
