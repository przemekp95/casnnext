/** @jest-environment node */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const workflow = readFileSync(
  join(process.cwd(), ".github/workflows/docker.yml"),
  "utf8",
);
const deploymentWorkflow = readFileSync(
  join(process.cwd(), ".github/workflows/deploy.yml"),
  "utf8",
);

type WorkflowStep = { name: string; run?: string };

describe("CI/CD workflow", () => {
  it("publishes main images for an explicit main workflow dispatch", () => {
    const mainPublishCondition =
      "if: (github.event_name == 'push' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/'))) || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main')";

    expect(workflow.split(mainPublishCondition)).toHaveLength(5);
    expect(
      workflow.match(
        /type=raw,value=main,enable=\$\{\{ github\.ref == 'refs\/heads\/main' \}\}/g,
      ),
    ).toHaveLength(2);
  });

  it("installs age before snapshot tests in build and deployment workflows", () => {
    const snapshotSteps: WorkflowStep[] = parse(workflow).jobs["snapshot-roundtrip"].steps;
    const snapshotSetup = snapshotSteps.findIndex(({ name }) => name === "Install snapshot dependencies");
    const snapshotTest = snapshotSteps.findIndex(({ run }) => run?.includes("snapshot/roundtrip.test.ts"));
    expect(snapshotSetup).toBeGreaterThanOrEqual(0);
    expect(snapshotSetup).toBeLessThan(snapshotTest);
    expect(snapshotSteps[snapshotSetup].run).toMatch(/install-test-tools[.]sh age\b/);

    const deploymentSteps: WorkflowStep[] = parse(deploymentWorkflow).jobs.test.steps;
    const deploymentSetup = deploymentSteps.findIndex(({ name }) => name === "Install snapshot and policy dependencies");
    const deploymentTest = deploymentSteps.findIndex(({ run }) => run?.includes("npm run test:ci"));
    expect(deploymentSetup).toBeGreaterThanOrEqual(0);
    expect(deploymentSetup).toBeLessThan(deploymentTest);
    expect(deploymentSteps[deploymentSetup].run).toMatch(/apt-get install --yes age\b/);
  });
});
