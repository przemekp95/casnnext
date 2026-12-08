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
      'quality', 'test', 'coverage', 'directus-smoke',
    ]));
  });

  it('keeps the release health check and the independent manual gates', () => {
    const workflow = loadYaml('.github/workflows/deploy.yml');
    expect(workflow.on.workflow_dispatch).toBeDefined();
    expect(workflow.jobs.deploy.needs).toEqual(['quality', 'test', 'directus-smoke']);
    expect(workflow.jobs.deploy.steps[1].uses).toBe('./.github/actions/deploy-release');
    const action = loadYaml('.github/actions/deploy-release/action.yml');
    expect(action.runs.steps.map((step: {name: string}) => step.name))
      .toContain('Verify public production revision');
  });
});
