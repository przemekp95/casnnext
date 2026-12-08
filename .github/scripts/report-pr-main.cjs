const targetSeconds = 600;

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
  const completed = jobs
    .filter(job => job.conclusion !== 'skipped' && job.completed_at)
    .map(job => Date.parse(job.completed_at));
  const finishedAt = Math.max(...completed);
  const startedAt = Date.parse(pull.created_at);
  const mergedAt = Date.parse(pull.merged_at);
  if (!(startedAt <= mergedAt && mergedAt <= finishedAt) || !Number.isFinite(finishedAt)) {
    const message = `PR #${pull.number} has incomplete or inconsistent timing data.`;
    core.warning(message);
    await core.summary.addRaw(message).write();
    return;
  }

  const untilMerge = (mergedAt - startedAt) / 1000;
  const afterMerge = (finishedAt - mergedAt) / 1000;
  const total = untilMerge + afterMerge;
  const result = total <= targetSeconds ? 'Within goal' : 'Over goal';
  if (total > targetSeconds) {
    core.warning(`PR #${pull.number} took ${duration(total)} to reach green, above the 10-minute goal.`);
  }

  await core.summary.addRaw([
    `## PR #${pull.number} to green on \`${run.head_branch}\``,
    '',
    '| Phase | Duration |',
    '| --- | ---: |',
    `| PR opened → merge | ${duration(untilMerge)} |`,
    `| Merge → green | ${duration(afterMerge)} |`,
    `| Total | ${duration(total)} |`,
    '',
    `**${result}** · Goal: 10m 00s · CI attempt: ${run.run_attempt}`,
  ].join('\n')).write();
};
