const targetSeconds = 600;
const productionJobs = new Set(['deploy-production', 'deploy-promoted']);
const productionSmoke = 'Deploy and verify immutable release';

function duration(seconds) {
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

async function firstIntegrationPull(github, coordinates, release, branch, repository) {
  if (release.head.repo?.full_name.toLowerCase() !== repository) return undefined;

  const commits = await github.paginate('GET /repos/{owner}/{repo}/pulls/{pull_number}/commits', {
    ...coordinates, pull_number: release.number,
  });
  // This endpoint can truncate releases of 250 commits or more.
  if (commits.length >= 250 || commits.at(-1)?.sha !== release.head.sha) return undefined;

  let first;
  for (const { sha } of commits) {
    const linked = await github.paginate('GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls', {
      ...coordinates, commit_sha: sha,
    });
    for (const pull of linked) {
      const openedAt = Date.parse(pull.created_at);
      const integratedAt = Date.parse(pull.merged_at);
      if (pull.base.ref === branch && pull.base.repo.full_name.toLowerCase() === repository &&
          pull.merge_commit_sha === sha && openedAt <= integratedAt &&
          integratedAt <= Date.parse(release.merged_at) &&
          (!first || openedAt < Date.parse(first.created_at))) {
        first = pull;
      }
    }
  }
  return first;
}

async function companionOrigin(github, coordinates, release, branch, repository, number) {
  if (release.head.repo?.full_name.toLowerCase() !== repository) return undefined;

  const { data: pull } = await github.rest.pulls.get({ ...coordinates, pull_number: number });
  const openedAt = Date.parse(pull.created_at);
  const mergedAt = Date.parse(pull.merged_at);
  if (pull.number !== number || pull.base.ref !== branch ||
      pull.base.repo.full_name.toLowerCase() !== repository || !pull.merge_commit_sha ||
      !(openedAt <= Date.parse(release.created_at) && openedAt <= mergedAt &&
        mergedAt <= Date.parse(release.merged_at))) return undefined;

  const [integration, production] = await Promise.all([
    github.rest.git.getCommit({ ...coordinates, commit_sha: pull.merge_commit_sha }),
    github.rest.git.getCommit({ ...coordinates, commit_sha: release.merge_commit_sha }),
  ]);
  if (integration.data.tree.sha !== production.data.tree.sha) return undefined;
  return pull;
}

module.exports = async function reportPrMain({ github, context, core, integrationBranch = 'dev' }) {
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

  let origin = pull;
  const companion = /^release\/dev-([1-9][0-9]*)$/.exec(pull.head?.ref ?? '');
  const usesIntegrationBranch = pull.head?.ref === integrationBranch || Boolean(companion);
  if (usesIntegrationBranch) {
    const coordinates = { owner, repo };
    origin = companion
      ? await companionOrigin(github, coordinates, pull, integrationBranch, repository, Number(companion[1]))
      : await firstIntegrationPull(github, coordinates, pull, integrationBranch, repository);
    if (!origin) {
      const message = `PR #${pull.number}: First ${integrationBranch} PR unconfirmed. Delivery time is incomplete.`;
      core.warning(message);
      await core.summary.addRaw(message).write();
      return;
    }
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
  const openedAt = Date.parse(origin.created_at);
  const mergedAt = Date.parse(pull.merged_at);
  if (!(openedAt <= mergedAt && mergedAt <= greenAt && mergedAt <= smokeAt)) {
    const message = `PR #${pull.number} has incomplete or inconsistent timing data.`;
    core.warning(message);
    await core.summary.addRaw(message).write();
    return;
  }

  const total = (Math.max(greenAt, smokeAt) - openedAt) / 1000;
  const withinGoal = total < targetSeconds;
  if (!withinGoal) {
    core.warning(`PR #${pull.number} took ${duration(total)} to reach green main and finish production smoke, missing the under-10-minute goal.`);
  }

  await core.summary.addRaw([
    `## PR #${pull.number} to production smoke on \`${run.head_branch}\``,
    '',
    usesIntegrationBranch
      ? `First ${integrationBranch} PR #${origin.number} · Release PR #${pull.number}`
      : `Starting PR #${pull.number}`,
    '',
    '| Phase | Duration |',
    '| --- | ---: |',
    `| PR opened → merge | ${duration((mergedAt - openedAt) / 1000)} |`,
    `| PR opened → green main | ${duration((greenAt - openedAt) / 1000)} |`,
    `| Merge → production smoke | ${duration((smokeAt - mergedAt) / 1000)} |`,
    `| PR opened → production smoke | ${duration((smokeAt - openedAt) / 1000)} |`,
    `| PR opened → green main and production smoke | ${duration(total)} |`,
    '',
    `**${withinGoal ? 'Within goal' : 'Over goal'}** · Goal: under 10m 00s · CI attempt: ${run.run_attempt}`,
  ].join('\n')).write();
};
