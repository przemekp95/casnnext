/** @jest-environment node */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const sha = (character: string) => character.repeat(40);
const digest = 'sha256:' + 'c'.repeat(64);
const context = { repository: 'owner/casnnext', revision: sha('a'), before: sha('b'), tree: sha('c') };
const pr = { number: 12, merge_commit_sha: context.revision, merged_at: '2026-12-08T10:00:00Z',
  base: { ref: 'main' }, head: { sha: sha('d'), repo: { full_name: context.repository } } };
const run = { id: 42, run_attempt: 2, path: '.github/workflows/docker.yml', event: 'pull_request',
  head_sha: pr.head.sha, head_repository: { full_name: context.repository }, conclusion: 'success',
  status: 'completed' };
const jobs = ['quality', 'test', 'coverage', 'directus-smoke', 'snapshot-roundtrip', 'dependency-audit', 'pr-images', 'build-and-push']
  .map((name) => ({ name, status: 'completed', conclusion: 'success' }));
const artifact = { run: '42', attempt: '2', pr: '12', head: pr.head.sha, base: context.before,
  tree: context.tree, checkout: sha('e'), app: digest, nginx: digest };

function resolve(overrides: object = {}) {
  const result = spawnSync(process.execPath, ['scripts/ci/pr-release-candidate.mjs'], {
    input: JSON.stringify({ context, pulls: [pr], runs: [run], jobs, artifact, ...overrides }),
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

it('selects only the successful run for the same repository and merges the exact tested tree', () => {
  expect(resolve()).toEqual({ run: 42, attempt: 2, checkout: artifact.checkout, app: digest, nginx: digest });
  expect(resolve({ pulls: [{ ...pr, merge_commit_sha: sha('f') }] })).toEqual({});
  expect(resolve({ pulls: [{ ...pr, head: { ...pr.head, repo: { full_name: 'fork/casnnext' } } }] })).toEqual({});
  expect(resolve({ runs: [run, { ...run, id: 43, conclusion: 'failure' }] })).toEqual({});
  expect(resolve({ jobs: jobs.filter(({ name }) => name !== 'coverage') })).toEqual({});
  expect(resolve({ jobs: jobs.filter(({ name }) => name !== 'dependency-audit') })).toEqual({});
  expect(resolve({ jobs: jobs.map((job) => ({ ...job, conclusion: job.name === 'test' ? 'skipped' : 'success' })) })).toEqual({});
  expect(resolve({ artifact: { ...artifact, tree: sha('f') } })).toEqual({});
  expect(resolve({ artifact: { ...artifact, base: sha('f') } })).toEqual({});
  expect(resolve({ artifact: { ...artifact, attempt: '1' } })).toEqual({});
  expect(resolve({ artifact: { ...artifact, pr: '13' } })).toEqual({});
  expect(resolve({ artifact: { ...artifact, nginx: 'main' } })).toEqual({});
});

it('keeps forks read-only and both production paths subject to their own gates', () => {
  const { jobs } = parse(readFileSync('.github/workflows/docker.yml', 'utf8'));
  expect(jobs['pr-images'].steps.find((step: { id?: string }) => step.id === 'app-pr').with.push)
    .toContain('github.event.pull_request.head.repo.full_name == github.repository');
  expect(jobs['build-and-push'].needs).toContain('pr-images');
  expect(jobs['deploy-production'].needs).toEqual(['quality', 'build-and-push']);
  expect(jobs['deploy-promoted'].needs).toEqual(['quality', 'promote-pr-images']);
  expect(jobs['deploy-promoted'].if).toBe(jobs['deploy-production'].if);
  expect(jobs['promote-pr-images'].if).toContain("needs.release-candidate.outputs.run != ''");
  expect(jobs.coverage.if).toContain("needs.release-candidate.outputs.run == ''");
});

it('verifies the pinned ripgrep archive before using it and retains the Ubuntu fallback', () => {
  const { jobs } = parse(readFileSync('.github/workflows/docker.yml', 'utf8'));
  const step = jobs.quality.steps.find(({ name }: { name: string }) => name === 'Install ripgrep');
  expect(step.run).toContain('/ripgrep/releases/download/15.1.0/');
  expect(step.run).toContain('1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599');
  expect(step.run).toContain('sha256sum --check');
  expect(step.run.indexOf('sha256sum --check')).toBeLessThan(step.run.indexOf('tar -xzf'));
  expect(step.run).toContain('sudo apt-get update && sudo apt-get install --yes ripgrep');
});

it('keeps audit and encrypted recovery on the release gate without delaying integration setup', () => {
  const { jobs } = parse(readFileSync('.github/workflows/docker.yml', 'utf8'));
  const audit = jobs['dependency-audit'];
  expect(audit.needs).toEqual(['quality', 'release-candidate']);
  expect(audit.if).toBe(jobs.test.if);
  expect(audit.steps.find(({ run }: { run?: string }) => run === 'npm run audit:policy').env.AUDIT_FAIL_ON_APP)
    .toBe('high');
  expect(jobs.test.steps.some(({ run }: { run?: string }) => run === 'npm run audit:policy')).toBe(false);
  expect(jobs['build-and-push'].needs).toEqual(expect.arrayContaining(['dependency-audit', 'snapshot-roundtrip']));

  const snapshot = jobs['snapshot-roundtrip'];
  expect(snapshot.steps.at(-1).run).toContain('test/integration/snapshot/roundtrip.test.ts');
});

it('uses the same checksum-verified tool bootstrap for snapshot, integration and coverage jobs', () => {
  const { jobs } = parse(readFileSync('.github/workflows/docker.yml', 'utf8'));
  expect(jobs['snapshot-roundtrip'].steps.find(({ name }: { name: string }) => name === 'Install snapshot dependencies').run)
    .toBe('bash scripts/ci/install-test-tools.sh age');
  for (const job of [jobs.test, jobs.coverage]) {
    expect(job.steps.find(({ name }: { name: string }) => name === 'Install snapshot and policy dependencies').run)
      .toBe('bash scripts/ci/install-test-tools.sh age rg');
  }
  const install = readFileSync('scripts/ci/install-test-tools.sh', 'utf8');
  expect(install).toContain('/age/releases/download/v1.3.1/');
  expect(install).toContain('bdc69c09cbdd6cf8b1f333d372a1f58247b3a33146406333e30c0f26e8f51377');
  expect(install).toContain('1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599');
  expect(install.indexOf('sha256sum --check')).toBeLessThan(install.indexOf('tar -xzf'));
});
