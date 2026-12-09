/** @jest-environment node */

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

function loadYaml(path: string) {
  return parse(readFileSync(path, 'utf8'));
}

describe('production promotion', () => {
  it('promotes only the exact main push after all application and image checks passed', () => {
    const { jobs } = loadYaml('.github/workflows/docker.yml');
    const promotion = jobs['deploy-production'];
    expect(promotion.needs).toEqual(['quality', 'build-and-push']);
    expect(promotion.if).toContain("github.event_name == 'push'");
    expect(promotion.if).toContain("github.ref == 'refs/heads/main'");
    expect(promotion.steps.at(-1).uses).toBe('./.github/actions/deploy-release');
    expect(promotion.env.APP_REVISION).toBe('${{ github.sha }}');
    expect(promotion.env.APP_IMAGE).toContain('needs.build-and-push.outputs.app_digest');
    expect(promotion.env.NGINX_IMAGE).toContain('needs.build-and-push.outputs.nginx_digest');
    expect(jobs['build-and-push'].needs).toEqual(expect.arrayContaining([
      'quality', 'test', 'coverage', 'directus-smoke', 'snapshot-roundtrip',
    ]));
  });

  it('runs the snapshot round trip off the coverage path', () => {
    const { jobs } = loadYaml('.github/workflows/docker.yml');
    const snapshotTest = 'test/integration/snapshot/roundtrip.test.ts';
    expect(jobs['snapshot-roundtrip'].needs).toEqual(['quality', 'release-candidate']);
    expect(jobs['snapshot-roundtrip'].steps.some((step: {run?: string}) =>
      step.run?.includes('--runTestsByPath ' + snapshotTest))).toBe(true);
    expect(jobs.coverage.steps.some((step: {run?: string}) =>
      step.run?.includes("--testPathPatterns='^(?!.*test/integration/snapshot/roundtrip[.]test[.]ts$)'"))).toBe(true);
  });

  it('keeps the release health check and the independent manual gates', () => {
    const workflow = loadYaml('.github/workflows/deploy.yml');
    expect(workflow.on.workflow_dispatch).toBeDefined();
    expect(workflow.jobs.deploy.needs).toEqual(['quality', 'test', 'directus-smoke']);
    expect(workflow.jobs.deploy.steps[1].uses).toBe('./.github/actions/deploy-release');
    const action = loadYaml('.github/actions/deploy-release/action.yml');
    const health = action.runs.steps.find((step: {name: string}) => step.name === 'Health check');
    expect(health.uses).toBe('appleboy/ssh-action@v1.0.3');
    expect(health.with.script).toContain('verify-health.sh "$APP_REVISION" proxy');
  });
});
