#!/usr/bin/env bash
set -euo pipefail

readonly DEPLOY_WORKFLOW='.github/workflows/deploy.yml'
readonly CI_WORKFLOW='.github/workflows/docker.yml'
readonly DEPLOY_ACTION='.github/actions/deploy-release/action.yml'
readonly ARTIFACT_ENV_WRITER='scripts/deploy/write-artifact-env.sh'
readonly REGISTRY_LOGIN='scripts/deploy/login-registry.sh'
readonly REMOTE_DEPLOY='scripts/deploy/remote-deploy.sh'
readonly REMOTE_DEPLOY_TEST='scripts/ci/remote-deploy-rollback-test.sh'
readonly DEPLOYMENT_MUTATION_CHECK='scripts/ci/assert-no-deployment-db-mutation.sh'
readonly DEPLOY_MIGRATION_POLICY='scripts/ci/deploy-workflow-migration-policy.mjs'
readonly DEPLOY_MIGRATION_POLICY_TEST='scripts/ci/deploy-workflow-migration-policy.test.mjs'
readonly HEALTH_VERIFIER='scripts/deploy/verify-health.sh'
readonly ACTIONLINT_IMAGE='rhysd/actionlint:1.7.7@sha256:887a259a5a534f3c4f36cb02dca341673c6089431057242cdc931e9f133147e9'
readonly APP_IMAGE_FIXTURE='ghcr.io/example/casn@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
readonly NGINX_IMAGE_FIXTURE='ghcr.io/example/casn-nginx@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
readonly REVISION_FIXTURE='cccccccccccccccccccccccccccccccccccccccc'

policy_tmp_dir="$(mktemp -d)"
cleanup() {
  rm -rf "$policy_tmp_dir"
}
trap cleanup EXIT

ssh_deploy_block="$policy_tmp_dir/ssh-deploy-block.yml"
awk '
  /- name: Deploy via SSH/ { in_deploy=1 }
  /- name: Reject unimplemented Portainer-only deployment/ { in_deploy=0 }
  in_deploy { print }
' "$DEPLOY_ACTION" >"$ssh_deploy_block"

health_check_block="$policy_tmp_dir/health-check-block.yml"
awk '
  /- name: Health check/ { in_health=1 }
  in_health { print }
' "$DEPLOY_ACTION" >"$health_check_block"

forbidden_fixture="$policy_tmp_dir/forbidden-remote-deploy.sh"
printf '%s\n' '#!/usr/bin/env bash' 'npm run migration:run' >"$forbidden_fixture"
if "$DEPLOYMENT_MUTATION_CHECK" "$forbidden_fixture" >/dev/null 2>&1; then
  echo 'Deployment mutation checker accepted a forbidden migration command.' >&2
  exit 1
fi
"$DEPLOYMENT_MUTATION_CHECK" "$REMOTE_DEPLOY" scripts/deploy/rolling-deploy.sh "$DEPLOY_ACTION" "$ssh_deploy_block"
bash scripts/ci/rollout-nginx.test.sh
bash scripts/ci/casn-image-retention.test.sh

assert_single_assignment() {
  local key="$1"
  local env_file="$2"
  local assignment_count
  assignment_count="$(awk -v target="$key" '$0 ~ "^[[:space:]]*(export[[:space:]]+)?" target "[[:space:]]*=" {count++} END {print count+0}' "$env_file")"
  if [[ "$assignment_count" != '1' ]]; then
    echo "$key must have exactly one Compose-valid assignment, found: $assignment_count" >&2
    return 1
  fi
}

if rg -n '^  push:' "$DEPLOY_WORKFLOW"; then
  echo 'Deployment workflow must require explicit immutable artifact inputs.' >&2
  exit 1
fi

if rg -n '(docker pull|App image:|Nginx image:).*:(main|dev|latest)([^[:alnum:]_-]|$)' "$DEPLOY_WORKFLOW" "$DEPLOY_ACTION"; then
  echo 'Deployment workflow advertises or pulls a mutable production image.' >&2
  exit 1
fi

if rg -n "ghcr\\.io/[^[:space:]\"']+:(main|dev|latest)([^[:alnum:]_-]|$)" "$DEPLOY_WORKFLOW" "$DEPLOY_ACTION"; then
  echo 'Deployment workflow contains a mutable GHCR production image.' >&2
  exit 1
fi

if rg -n 'HEALTH_CHECK_URL' "$DEPLOY_WORKFLOW" "$DEPLOY_ACTION" "$REMOTE_DEPLOY"; then
  echo 'Deployment must use the fixed exact-revision health verifier.' >&2
  exit 1
fi

for required_source in \
  'app_image:' \
  'nginx_image:' \
  'app_revision:' \
  'authenticate-only' \
  'DEPLOY_OPERATION: ${{ inputs.operation }}' \
  "EXPECTED_APP_REVISION: \${{ github.sha }}" \
  'ghcr_token: ${{ secrets.GHCR_TOKEN }}' \
  'GHCR_USERNAME: ${{ github.repository_owner }}' \
  'uses: ./.github/actions/deploy-release'; do
  if ! rg -Fq "$required_source" "$DEPLOY_WORKFLOW"; then
    echo "Manual deployment is missing immutable-artifact control: $required_source" >&2
    exit 1
  fi
done

for required_source in \
  'envs: APP_IMAGE,NGINX_IMAGE,APP_REVISION,EXPECTED_APP_REVISION,GHCR_TOKEN,GHCR_USERNAME,DEPLOY_OPERATION,DEPLOY_PATH,DEPLOY_STRATEGY' \
  'git show "$APP_REVISION:scripts/deploy/remote-deploy.sh"' \
  'git show "$APP_REVISION:scripts/deploy/verify-health.sh"' \
  'HEALTH_VERIFIER="$health_verifier_script" "$remote_deploy_script"' \
  'scripts/deploy/login-registry.sh' \
  'org.opencontainers.image.revision'; do
  if ! rg -Fq "$required_source" "$DEPLOY_ACTION"; then
    echo "Shared deployment is missing immutable-artifact control: $required_source" >&2
    exit 1
  fi
done

for required_health_source in \
  "if: \${{ env.DEPLOY_OPERATION == 'deploy' && env.DEPLOY_HOST != '' }}" \
  'envs: APP_REVISION,DEPLOY_PATH' \
  'scripts/deploy/verify-health.sh "$APP_REVISION" proxy'; do
  if ! rg -Fq "$required_health_source" "$health_check_block"; then
    echo "Deployment workflow is missing origin health-gate control: $required_health_source" >&2
    exit 1
  fi
done

node - "$CI_WORKFLOW" "$DEPLOY_ACTION" <<'NODE'
const fs = require('node:fs');
const { parse } = require('yaml');
const assert = require('node:assert/strict');

const workflow = parse(fs.readFileSync(process.argv[2], 'utf8'));
const action = parse(fs.readFileSync(process.argv[3], 'utf8'));
const jobs = workflow.jobs;
const promote = jobs['deploy-production'];
const images = jobs['build-and-push'];
const promoted = jobs['deploy-promoted'];
const promotion = jobs['promote-pr-images'];

assert.equal(promote.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
assert.deepEqual(promote.needs, ['quality', 'build-and-push']);
assert.equal(promote.environment, 'production');
assert.equal(promoted.if, promote.if);
assert.equal(promoted.environment, promote.environment);
assert.deepEqual(promoted.needs, ['quality', 'promote-pr-images']);
assert.deepEqual(promotion.needs, ['quality', 'release-candidate']);
assert.equal(promotion.if, "github.event_name == 'push' && github.ref == 'refs/heads/main' && needs.release-candidate.outputs.run != ''");
assert.equal(promoted.steps.at(-1).uses, promote.steps.at(-1).uses);
assert.equal(promoted.env.APP_REVISION, promote.env.APP_REVISION);
assert.equal(promoted.env.EXPECTED_APP_REVISION, promote.env.EXPECTED_APP_REVISION);
assert.equal(promoted.env.DEPLOY_STRATEGY, 'rolling');
assert.equal(promote.env.DEPLOY_STRATEGY, 'rolling');
assert.equal(promote.env.APP_REVISION, '${{ github.sha }}');
assert.equal(promote.env.EXPECTED_APP_REVISION, '${{ github.sha }}');
for (const required of ['quality', 'test', 'coverage', 'directus-smoke', 'snapshot-roundtrip', 'dependency-audit']) {
  assert.ok(images.needs.includes(required));
  if (required !== 'quality') {
    assert.ok(jobs[required].needs.includes('release-candidate'));
    assert.equal(jobs[required].if, "needs.release-candidate.outputs.run == ''");
  }
}
for (const image of ['app', 'nginx']) {
  assert.equal(images.outputs[image + '_digest'], '${{ steps.' + image + '-main.outputs.digest }}');
  const step = images.steps.find(({ id }) => id === image + '-main');
  assert.equal(step.with.push, true);
  assert.ok(promoted.env[image.toUpperCase() + '_IMAGE'].endsWith('@${{ needs.promote-pr-images.outputs.' + image + '_digest }}'));
  assert.ok(promote.env[image.toUpperCase() + '_IMAGE'].endsWith('@${{ needs.build-and-push.outputs.' + image + '_digest }}'));
}
assert.equal(promote.steps.at(-1).uses, './.github/actions/deploy-release');
assert.equal(action.runs.using, 'composite');
assert.ok(action.runs.steps.every(step => !step.run || step.shell === 'bash'));
const health = action.runs.steps.find(step => step.name === 'Health check');
assert.equal(health.uses, 'appleboy/ssh-action@v1.0.3');
NODE

node "$DEPLOY_MIGRATION_POLICY_TEST"
node "$DEPLOY_MIGRATION_POLICY" "$DEPLOY_WORKFLOW"

if ! rg -Fq '"$HEALTH_VERIFIER" "$revision"' "$REMOTE_DEPLOY"; then
  echo 'Remote deployment must health-gate candidate and rollback releases by exact revision.' >&2
  exit 1
fi

if [[ ! -x "$ARTIFACT_ENV_WRITER" ]]; then
  echo "$ARTIFACT_ENV_WRITER must exist and be executable" >&2
  exit 1
fi

if [[ ! -x "$REGISTRY_LOGIN" ]]; then
  echo "$REGISTRY_LOGIN must exist and be executable" >&2
  exit 1
fi

if [[ ! -x "$REMOTE_DEPLOY" || ! -x "$REMOTE_DEPLOY_TEST" || ! -x "$DEPLOYMENT_MUTATION_CHECK" || ! -x "$HEALTH_VERIFIER" ]]; then
  echo 'Remote deployment, rollback test, mutation boundary checker, and health verifier must be executable.' >&2
  exit 1
fi

"$REMOTE_DEPLOY_TEST"
fake_docker="$policy_tmp_dir/docker"
fake_docker_args="$policy_tmp_dir/docker-args"
fake_docker_stdin="$policy_tmp_dir/docker-stdin"
printf '%s\n' \
  '#!/bin/sh' \
  'set -eu' \
  'printf "%s\\n" "$@" > "$FAKE_DOCKER_ARGS"' \
  'cat > "$FAKE_DOCKER_STDIN"' > "$fake_docker"
chmod 700 "$fake_docker"

GHCR_TOKEN='registry-policy-secret' \
GHCR_USERNAME='registry-policy-user' \
DOCKER_BIN="$fake_docker" \
FAKE_DOCKER_ARGS="$fake_docker_args" \
FAKE_DOCKER_STDIN="$fake_docker_stdin" \
  "$REGISTRY_LOGIN"

printf '%s\n' login ghcr.io --username registry-policy-user --password-stdin > "$policy_tmp_dir/expected-docker-args"
cmp "$policy_tmp_dir/expected-docker-args" "$fake_docker_args"
test "$(cat "$fake_docker_stdin")" = 'registry-policy-secret'

deployment_env="$policy_tmp_dir/deployment.env"
printf '%s\n' \
  'MYSQL_PASSWORD=preserve-this-secret' \
  'MYSQL_ROOT_PASSWORD=compose-policy-root-secret' \
  'MYSQL_DATABASE=casn_policy' \
  'MYSQL_USER=casn_policy_user' \
  'DIRECTUS_KEY=compose-policy-directus-key' \
  'DIRECTUS_SECRET=compose-policy-directus-secret' \
  'DIRECTUS_ADMIN_EMAIL=compose-policy-operator@example.invalid' \
  'DIRECTUS_ADMIN_PASSWORD=compose-policy-admin-secret' \
  'REVALIDATE_SECRET=preserve-this-too' \
  'NEXTAUTH_SECRET=compose-policy-nextauth-secret' \
  'APP_IMAGE=old-app-value' \
  'APP_IMAGE=duplicate-old-app-value' \
  '  export APP_IMAGE=ghcr.io/example/casn:main' \
  'NGINX_IMAGE=old-nginx-value' \
  ' export NGINX_IMAGE=ghcr.io/example/casn-nginx:main' \
  'APP_REVISION=old-revision' \
  '  export APP_REVISION=dddddddddddddddddddddddddddddddddddddddd' \
  '# APP_IMAGE=commented-value-must-survive' \
  'UNRELATED_SETTING=preserve-this-value' >"$deployment_env"
chmod 600 "$deployment_env"

APP_IMAGE="$APP_IMAGE_FIXTURE" \
NGINX_IMAGE="$NGINX_IMAGE_FIXTURE" \
APP_REVISION="$REVISION_FIXTURE" \
EXPECTED_APP_REVISION="$REVISION_FIXTURE" \
  "$ARTIFACT_ENV_WRITER" "$deployment_env"

test "$(stat -c '%a' "$deployment_env")" = '600'
assert_single_assignment APP_IMAGE "$deployment_env"
assert_single_assignment NGINX_IMAGE "$deployment_env"
assert_single_assignment APP_REVISION "$deployment_env"
rg -Fxq "APP_IMAGE=$APP_IMAGE_FIXTURE" "$deployment_env"
rg -Fxq "NGINX_IMAGE=$NGINX_IMAGE_FIXTURE" "$deployment_env"
rg -Fxq "APP_REVISION=$REVISION_FIXTURE" "$deployment_env"
rg -Fxq 'MYSQL_PASSWORD=preserve-this-secret' "$deployment_env"
rg -Fxq 'REVALIDATE_SECRET=preserve-this-too' "$deployment_env"
rg -Fxq '# APP_IMAGE=commented-value-must-survive' "$deployment_env"
rg -Fxq 'UNRELATED_SETTING=preserve-this-value' "$deployment_env"

rendered_compose="$policy_tmp_dir/rewritten-compose.json"
env -i PATH="$PATH" docker compose \
  --env-file "$deployment_env" \
  -f docker-compose.portainer.yml \
  config --format json >"$rendered_compose"
jq -e \
  --arg app_image "$APP_IMAGE_FIXTURE" \
  --arg nginx_image "$NGINX_IMAGE_FIXTURE" \
  --arg app_revision "$REVISION_FIXTURE" \
  '.services.app.image == $app_image
    and .services.nginx.image == $nginx_image
    and .services.app.environment.APP_REVISION == $app_revision' \
  "$rendered_compose" >/dev/null

if APP_IMAGE='ghcr.io/example/casn:main' \
  NGINX_IMAGE="$NGINX_IMAGE_FIXTURE" \
  APP_REVISION="$REVISION_FIXTURE" \
  EXPECTED_APP_REVISION="$REVISION_FIXTURE" \
  "$ARTIFACT_ENV_WRITER" "$deployment_env" >/dev/null 2>&1; then
  echo 'Artifact environment writer accepted a mutable app image.' >&2
  exit 1
fi

if APP_IMAGE="$APP_IMAGE_FIXTURE" \
  NGINX_IMAGE='ghcr.io/example/casn-nginx:main' \
  APP_REVISION="$REVISION_FIXTURE" \
  EXPECTED_APP_REVISION="$REVISION_FIXTURE" \
  "$ARTIFACT_ENV_WRITER" "$deployment_env" >/dev/null 2>&1; then
  echo 'Artifact environment writer accepted a mutable nginx image.' >&2
  exit 1
fi

if APP_IMAGE="$APP_IMAGE_FIXTURE" \
  NGINX_IMAGE="$NGINX_IMAGE_FIXTURE" \
  APP_REVISION='ccccccccccccccccccccccccccccccccccccccc' \
  EXPECTED_APP_REVISION='ccccccccccccccccccccccccccccccccccccccc' \
  "$ARTIFACT_ENV_WRITER" "$deployment_env" >/dev/null 2>&1; then
  echo 'Artifact environment writer accepted a non-40-hex application revision.' >&2
  exit 1
fi

if APP_IMAGE="$APP_IMAGE_FIXTURE" \
  NGINX_IMAGE="$NGINX_IMAGE_FIXTURE" \
  APP_REVISION="$REVISION_FIXTURE" \
  EXPECTED_APP_REVISION='dddddddddddddddddddddddddddddddddddddddd' \
  "$ARTIFACT_ENV_WRITER" "$deployment_env" >/dev/null 2>&1; then
  echo 'Artifact environment writer accepted a mismatched application revision.' >&2
  exit 1
fi

if command -v actionlint >/dev/null 2>&1; then
  actionlint "$DEPLOY_WORKFLOW" .github/workflows/docker.yml
else
  docker run --rm -v "$PWD:/repo:ro" -w /repo "$ACTIONLINT_IMAGE" \
    -color=false "$DEPLOY_WORKFLOW" .github/workflows/docker.yml
fi

echo 'Deployment artifact policy passed.'
