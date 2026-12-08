import { readFileSync } from 'node:fs';

const sha = /^[0-9a-f]{40}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const workflow = '.github/workflows/docker.yml';
const required = ['quality', 'test', 'coverage', 'directus-smoke', 'snapshot-roundtrip', 'dependency-audit', 'pr-images', 'build-and-push'];

function eligiblePull(pulls, context) {
  const matches = pulls.filter((pr) => pr.merged_at && pr.merge_commit_sha === context.revision &&
    pr.base.ref === 'main' && pr.head.repo?.full_name === context.repository);
  return matches.length === 1 ? matches[0] : undefined;
}

function successfulRun(runs, pr, repository) {
  const latest = runs.filter((run) => run.path === workflow && run.event === 'pull_request' &&
    run.head_repository?.full_name === repository && run.head_sha === pr.head.sha)
    .sort((left, right) => right.id - left.id)[0];
  return latest?.status === 'completed' && latest.conclusion === 'success' ? latest : undefined;
}

const { context, pulls = [], runs = [], jobs = [], artifact } = JSON.parse(readFileSync(0, 'utf8'));
const pull = eligiblePull(pulls, context);
const run = pull && successfulRun(runs, pull, context.repository);
let output = {};
if (process.argv[2] === 'pull') {
  output = pull ? { head: pull.head.sha } : {};
} else if (process.argv[2] === 'run') {
  output = run ? { run: run.id, attempt: run.run_attempt } : {};
} else if (run && required.every((name) =>
  jobs.some((job) => job.name === name && job.status === 'completed' && job.conclusion === 'success')) &&
  artifact?.run === String(run.id) && artifact.attempt === String(run.run_attempt) &&
  artifact.pr === String(pull.number) && artifact.head === pull.head.sha &&
  artifact.base === context.before && artifact.tree === context.tree && sha.test(artifact.checkout) &&
  digest.test(artifact.app) && digest.test(artifact.nginx)) {
  output = { run: run.id, attempt: run.run_attempt, checkout: artifact.checkout,
    app: artifact.app, nginx: artifact.nginx };
}
console.log(JSON.stringify(output));
