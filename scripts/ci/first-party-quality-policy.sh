#!/usr/bin/env bash
set -euo pipefail

readonly root="$1"

fail() { printf '[first-party-quality] %s\n' "$1" >&2; exit 1; }

is_excluded_source() {
  local path="$1"
  case "$path" in
    .next/*|node_modules/*|coverage/*|dist/*|app/generated/*|*.d.ts|*.d.mts|*.d.cts|lib/generated/*|lib/vendor/*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

tracked_source_files() {
  local path
  local -a tracked_files=()
  mapfile -d '' -t tracked_files < <(
    git -C "$root" ls-files -z -- '*.ts' '*.tsx' '*.js' '*.jsx' '*.cjs' '*.mjs' '*.mts' '*.cts'
  )

  for path in "${tracked_files[@]}"; do
    is_excluded_source "$path" && continue
    printf '%s\0' "$root/$path"
  done
}

check_source_suppressions() {
  local -a source_files=()
  mapfile -d '' -t source_files < <(tracked_source_files)
  ((${#source_files[@]})) || return

  if rg -n --pcre2 'eslint-(?:disable|enable)(?:-[[:alnum:]-]+)?|@ts-(?:ignore|nocheck|expect-error)\b' -- "${source_files[@]}"; then
    fail 'inline-eslint-directive'
  fi

  if rg -n --pcre2 '\b(?:it|test|describe)\s*\.\s*(?:skip|only)\s*\(' -- "${source_files[@]}"; then
    fail 'focused-or-skipped-test'
  fi

  if rg -n --pcre2 '\?\s*describe\s*:\s*describe\s*\.\s*(?:skip|only)\b' -- "${source_files[@]}"; then
    fail 'conditional-suite'
  fi

  if rg -n --pcre2 'if\s*\(\s*[A-Za-z_$][A-Za-z0-9_$]*(?:\s*\.\s*(?:length|[A-Za-z_$][A-Za-z0-9_$]*))?\s*\)\s*(?:\{\s*)?expect\s*\(' -- "${source_files[@]}"; then
    fail 'conditional-assertion'
  fi
}

check_eslint_config() {
  local -a configs=()
  local -a source_files=()
  mapfile -d '' -t configs < <(
    git -C "$root" ls-files -z -- \
      'eslint.config.js' 'eslint.config.cjs' 'eslint.config.mjs' 'eslint.config.ts' \
      '.eslintrc' '.eslintrc.js' '.eslintrc.cjs' '.eslintrc.mjs' '.eslintrc.json'
  )
  [[ ${#configs[@]} -eq 1 && ${configs[0]} == 'eslint.config.mjs' ]] || fail 'effective-eslint-config'
  mapfile -d '' -t source_files < <(tracked_source_files)

  if ! node - "$root" "${source_files[@]}" <<'NODE'
const { createRequire } = require('module');
const { pathToFileURL } = require('url');
const path = require('path');

const [rootArgument, ...files] = process.argv.slice(2);
const root = path.resolve(rootArgument);
const requireFromRoot = createRequire(path.join(root, 'package.json'));
const { ESLint } = requireFromRoot('eslint');
const configFile = path.join(root, 'eslint.config.mjs');
const severity = (value) => {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === 'error') return 2;
  if (raw === 'warn') return 1;
  if (raw === 'off') return 0;
  return raw;
};
const nonHookRules = [
  '@typescript-eslint/no-explicit-any',
  '@typescript-eslint/no-require-imports',
  '@typescript-eslint/no-unused-vars',
  '@typescript-eslint/ban-ts-comment',
  '@typescript-eslint/no-var-requires',
  '@next/next/no-assign-module-variable',
  '@next/next/no-css-tags',
];
const hookRules = ['react-hooks/error-boundaries', 'react-hooks/set-state-in-effect'];
const hookExtensions = new Set(['.js', '.jsx', '.mjs', '.ts', '.tsx', '.mts', '.cts']);

(async () => {
  const loaded = await import(pathToFileURL(configFile).href);
  const items = Array.isArray(loaded.default) ? loaded.default : [loaded.default];
  const names = items.map((item) => item?.name).filter(Boolean);
  const requiredNames = [
    'casn/strict-first-party',
    'casn/react-hook-supported-files',
    'casn/next-image-mock',
  ];
  const hasExpectedTail = requiredNames.every((name, index) => items.at(index - requiredNames.length)?.name === name);
  const mockBlock = items.find((item) => item?.name === 'casn/next-image-mock');
  const hasExactMockBlock = mockBlock
    && Object.keys(mockBlock).sort().join(',') === 'files,name,rules'
    && Array.isArray(mockBlock.files)
    && mockBlock.files.length === 1
    && mockBlock.files[0] === 'test/__mocks__/nextImageMock.tsx'
    && Object.keys(mockBlock.rules ?? {}).length === 1
    && mockBlock.rules?.['@next/next/no-img-element'] === 'off';
  const disabledImageRuleBlocks = items.filter((item) => severity(item?.rules?.['@next/next/no-img-element']) === 0);
  if (requiredNames.some((name) => names.filter((candidate) => candidate === name).length !== 1)
    || !hasExpectedTail || !hasExactMockBlock || disabledImageRuleBlocks.length !== 1
    || disabledImageRuleBlocks[0] !== mockBlock) {
    process.exitCode = 1;
    return;
  }

  const eslint = new ESLint({ cwd: root, overrideConfigFile: configFile });
  for (const file of files) {
    const config = await eslint.calculateConfigForFile(file);
    if (nonHookRules.some((rule) => severity(config.rules?.[rule]) !== 2)) {
      process.exitCode = 1;
      return;
    }
    for (const rule of hookRules) {
      const expected = hookExtensions.has(path.extname(file)) ? 2 : undefined;
      if (expected === 2 && severity(config.rules?.[rule]) !== 2) {
        process.exitCode = 1;
        return;
      }
      if (expected === undefined && config.rules?.[rule] !== undefined) {
        process.exitCode = 1;
        return;
      }
    }
    const expectedImageSeverity = path.relative(root, file) === 'test/__mocks__/nextImageMock.tsx' ? 0 : 2;
    if (severity(config.rules?.['@next/next/no-img-element']) !== expectedImageSeverity) {
      process.exitCode = 1;
      return;
    }
  }
})().catch(() => { process.exitCode = 1; });
NODE
  then
    fail 'effective-eslint-config'
  fi
}

check_package_scripts() {
  local -a npm_config_files=()
  mapfile -d '' -t npm_config_files < <(
    git -C "$root" ls-files -z | while IFS= read -r -d '' path; do
      case "$path" in
        .npmrc|*/.npmrc) printf '%s\0' "$root/$path" ;;
      esac
    done
  )
  if ! node - "$root/package.json" "${npm_config_files[@]}" <<'NODE'
const fs = require('fs');

const [packageFile, ...npmConfigFiles] = process.argv.slice(2);
const packageJson = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
const rootNpmConfig = packageFile.replace(/package\.json$/, '.npmrc');
let hasSafeRootNpmConfig = false;
const scripts = packageJson.scripts ?? {};
const allowedLifecycleHooks = new Map([
  ['prebuild', 'bash scripts/check-posts.sh'],
  ['postbuild', 'node scripts/prepare-tmp.mjs'],
]);
const requiredPreflightScripts = new Map([
  ['build:runtime', 'tsc -p tsconfig.runtime.json'],
  ['quality:policy', 'bash scripts/ci/quality-debt-policy.sh'],
  ['runtime:policy:test', 'bash scripts/ci/runtime-source-policy-test.sh'],
  ['runtime:policy', 'bash scripts/ci/runtime-source-policy.sh . all'],
]);
const unprefixedLifecycleHooks = new Set(['dependencies', 'install', 'publish', 'version']);

for (const [name, command] of requiredPreflightScripts) {
  if (scripts[name] !== command) process.exit(1);
}

for (const [name, command] of Object.entries(scripts)) {
  if (!/^(?:pre|post)/.test(name) && !unprefixedLifecycleHooks.has(name)) continue;
  if (allowedLifecycleHooks.get(name) !== command) process.exit(1);
}

for (const npmConfigFile of npmConfigFiles) {
  if (!fs.lstatSync(npmConfigFile).isFile()) process.exit(1);
  const lines = fs.readFileSync(npmConfigFile, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) process.exit(1);
    const key = trimmed.slice(0, separator).trim().toLowerCase().replaceAll('_', '-');
    const value = trimmed.slice(separator + 1).trim().toLowerCase();
    if (key !== 'strict-allow-scripts' || value !== 'true') process.exit(1);
    if (npmConfigFile === rootNpmConfig) hasSafeRootNpmConfig = true;
  }
}
if (!hasSafeRootNpmConfig) process.exit(1);
NODE
  then
    fail 'npm-execution-contract'
  fi
  if ! node - "$root/package.json" <<'NODE'
const fs = require('fs');
const packageJson = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
process.exit(packageJson.scripts?.['first-party-quality:policy'] === 'bash scripts/ci/first-party-quality-policy.sh .' ? 0 : 1);
NODE
  then
    fail 'first-party-policy-alias'
  fi
  if ! node - "$root/package.json" <<'NODE'
const fs = require('fs');
const packageJson = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
process.exit(packageJson.scripts?.lint === 'eslint . --ext .ts,.tsx,.js,.jsx,.cjs,.mjs,.mts,.cts --max-warnings 0' ? 0 : 1);
NODE
  then
    fail 'lint-must-reject-warnings'
  fi
}

# Permit this exact pinned bootstrap in addition to the Ubuntu package install.
readonly RIPGREP_BOOTSTRAP="$(cat <<'RIPGREP'
if ! command -v rg >/dev/null; then
  tool_dir="$(mktemp -d "$RUNNER_TEMP/ripgrep.XXXXXX")"
  archive="$tool_dir/ripgrep.tar.gz"
  if curl --proto '=https' --retry 2 --max-time 25 -fsSLo "$archive" \
    https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/ripgrep-15.1.0-x86_64-unknown-linux-musl.tar.gz; then
    printf '%s  %s\n' '1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599' "$archive" | sha256sum --check
    tar -xzf "$archive" --directory "$tool_dir" --strip-components=1 ripgrep-15.1.0-x86_64-unknown-linux-musl/rg
    "$tool_dir/rg" --version
    printf '%s\n' "$tool_dir" >> "$GITHUB_PATH"
  else
    sudo apt-get update && sudo apt-get install --yes ripgrep
  fi
fi
RIPGREP
)"

check_publish_deploy_dependencies() {
  local workflow="$1"

  if ! node - "$root" "$root/$workflow" "$RIPGREP_BOOTSTRAP" <<'NODE'
const fs = require('fs');
const { createRequire } = require('module');
const path = require('path');

const [rootArgument, workflowFile, ripgrepBootstrap] = process.argv.slice(2);
const root = path.resolve(rootArgument);
const requireFromRoot = createRequire(path.join(root, 'package.json'));
const YAML = requireFromRoot('yaml');
const workflow = YAML.parse(fs.readFileSync(workflowFile, 'utf8'));
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasExactKeys = (value, keys) => isPlainObject(value)
  && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const allowedInheritedEnv = new Set([
  'APP_IMAGE_NAME',
  'CODECOV_TOKEN',
  'COVERAGE_EXCELLENT_LINES',
  'COVERAGE_MIN_LINES',
  'NGINX_IMAGE_NAME',
  'REGISTRY',
]);
const hasOnlyAllowedInheritedEnv = (env) => env === undefined
  || (isPlainObject(env) && Object.keys(env).every((name) => allowedInheritedEnv.has(name)));
const hasReadOnlyContentsPermission = (permissions) => hasExactKeys(permissions, ['contents'])
  && permissions.contents === 'read';
const hasStepName = (step) => typeof step.name === 'string' && step.name.trim() !== '';
const isExactCheckoutStep = (step) => hasExactKeys(step, ['name', 'uses']) && hasStepName(step)
  && step.uses === 'actions/checkout@v4';
const isExactSetupNodeStep = (step) => hasExactKeys(step, ['name', 'uses', 'with']) && hasStepName(step)
  && step.uses === 'actions/setup-node@v4' && hasExactKeys(step.with, ['cache', 'node-version'])
  && step.with.cache === 'npm' && step.with['node-version'] === '22';
const isExactRunStep = (step, command) => hasExactKeys(step, ['name', 'run']) && hasStepName(step)
  && step.run === command;
const isExactRipgrepStep = (step) => isExactRunStep(step, ripgrepBootstrap)
  || isExactRunStep(step, 'sudo apt-get update && sudo apt-get install --yes ripgrep');
const isExactWorkflowGateJob = (job) => isPlainObject(job)
  && Object.keys(job).every((key) => ['env', 'permissions', 'runs-on', 'steps'].includes(key))
  && job['runs-on'] === 'ubuntu-latest' && hasReadOnlyContentsPermission(job.permissions)
  && hasOnlyAllowedInheritedEnv(job.env) && Array.isArray(job.steps) && job.steps.length === 8
  && isExactCheckoutStep(job.steps[0]) && isExactSetupNodeStep(job.steps[1])
  && isExactRipgrepStep(job.steps[2])
  && isExactRunStep(job.steps[3], 'npm ci --ignore-scripts')
  && isExactRunStep(job.steps[4], 'bash scripts/ci/first-party-quality-policy.sh .')
  && isExactRunStep(job.steps[5], 'npm run build:runtime')
  && isExactRunStep(job.steps[6], 'npm run lint')
  && isExactRunStep(job.steps[7], 'npm run quality:policy');
const bypassesFailedDependency = (condition) => {
  if (condition === undefined) return false;
  if (typeof condition !== 'string') return true;
  const expression = condition.trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').trim();
  if (/needs\s*(?:\.\s*quality|\[\s*['"]quality['"]\s*\])\s*(?:\.\s*result|\[\s*['"]result['"]\s*\])/i.test(expression)) {
    return true;
  }
  const statusChecks = expression.match(/\b(?:always|cancelled|failure|success)\s*\(\s*\)/gi) ?? [];
  if (statusChecks.length === 0) return false;
  return expression.toLowerCase() !== 'success()';
};

if (!isPlainObject(workflow) || !isPlainObject(workflow.jobs)) process.exit(0);

for (const [jobId, job] of Object.entries(workflow.jobs)) {
  if (!isPlainObject(job)) process.exit(1);
  if (jobId === 'quality') continue;

  const needs = typeof job.needs === 'string' ? [job.needs] : job.needs;
  if (!Array.isArray(needs) || !needs.includes('quality') || bypassesFailedDependency(job.if)) {
    process.exit(1);
  }
}
if (!isExactWorkflowGateJob(workflow.jobs.quality)) process.exit(1);
NODE
  then
    fail 'workflow-quality-dependency'
  fi
}

check_docker_triggers() {
  if ! node - "$root" "$root/.github/workflows/docker.yml" <<'NODE'
const fs = require('fs');
const { createRequire } = require('module');
const path = require('path');

const [rootArgument, workflowFile] = process.argv.slice(2);
const root = path.resolve(rootArgument);
const requireFromRoot = createRequire(path.join(root, 'package.json'));
const YAML = requireFromRoot('yaml');
const workflow = YAML.parse(fs.readFileSync(workflowFile, 'utf8'));
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const includesEvery = (values, required) => Array.isArray(values)
  && required.every((value) => values.includes(value));
const rejectsSourceFilters = (configuration) => isPlainObject(configuration)
  && (['paths', 'paths-ignore', 'branches-ignore', 'tags-ignore']
    .some((key) => Object.hasOwn(configuration, key))
    || ['branches', 'tags'].some((key) => Array.isArray(configuration[key])
      && configuration[key].some((pattern) => typeof pattern === 'string'
        && pattern.trim().startsWith('!'))));
const coversBranches = (configuration) => configuration === null
  || (isPlainObject(configuration)
    && !rejectsSourceFilters(configuration)
    && (!Object.hasOwn(configuration, 'branches')
      || includesEvery(configuration.branches, ['main', 'dev'])));
const coversReleaseTags = (configuration) => configuration === null
  || (isPlainObject(configuration)
    && !rejectsSourceFilters(configuration)
    && (!Object.hasOwn(configuration, 'tags') || includesEvery(configuration.tags, ['v*'])));

if (!isPlainObject(workflow) || !isPlainObject(workflow.on)
  || !Object.hasOwn(workflow.on, 'push') || !Object.hasOwn(workflow.on, 'pull_request')
  || !coversBranches(workflow.on.push) || !coversReleaseTags(workflow.on.push)
  || !coversBranches(workflow.on.pull_request)) {
  process.exit(1);
}
NODE
  then
    fail 'docker-trigger-policy'
  fi
}

check_workflow() {
  local workflow="$1"
  local document_kind="$2"
  [[ -f "$root/$workflow" ]] || fail 'workflow-must-run-quality'

  if ! node - "$root" "$root/$workflow" "$document_kind" "$RIPGREP_BOOTSTRAP" <<'NODE'
const fs = require('fs');
const { createRequire } = require('module');
const path = require('path');

const [rootArgument, workflowFile, documentKind, ripgrepBootstrap] = process.argv.slice(2);
const root = path.resolve(rootArgument);
const requireFromRoot = createRequire(path.join(root, 'package.json'));
const YAML = requireFromRoot('yaml');
const workflow = YAML.parse(fs.readFileSync(workflowFile, 'utf8'));
const stepGroups = [];
let invalid = false;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasExactKeys = (value, keys) => isPlainObject(value)
  && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const allowedInheritedEnv = new Set([
  'APP_IMAGE_NAME',
  'CODECOV_TOKEN',
  'COVERAGE_EXCELLENT_LINES',
  'COVERAGE_MIN_LINES',
  'NGINX_IMAGE_NAME',
  'REGISTRY',
]);
const hasOnlyAllowedInheritedEnv = (env) => env === undefined
  || (isPlainObject(env)
    && Object.keys(env).every((name) => allowedInheritedEnv.has(name)));
const allowedTriggers = new Set(['pull_request', 'push', 'workflow_dispatch']);
const hasActiveTrigger = (document) => Object.hasOwn(document, 'on')
  && isPlainObject(document.on)
  && Object.keys(document.on).length > 0
  && Object.entries(document.on).every(([trigger, configuration]) => allowedTriggers.has(trigger)
    && (configuration === null || isPlainObject(configuration)));
const hasReadOnlyContentsPermission = (permissions) => hasExactKeys(permissions, ['contents'])
  && permissions.contents === 'read';
const hasStepName = (step) => typeof step.name === 'string' && step.name.trim() !== '';
const isExactCheckoutStep = (step) => hasExactKeys(step, ['name', 'uses']) && hasStepName(step)
  && step.uses === 'actions/checkout@v4';
const isExactSetupNodeStep = (step) => hasExactKeys(step, ['name', 'uses', 'with']) && hasStepName(step)
  && step.uses === 'actions/setup-node@v4'
  && hasExactKeys(step.with, ['cache', 'node-version'])
  && step.with.cache === 'npm' && step.with['node-version'] === '22';
const isExactRunStep = (step, command) => hasExactKeys(step, ['name', 'run']) && hasStepName(step)
  && step.run === command;
const isExactRipgrepStep = (step) => isExactRunStep(step, ripgrepBootstrap)
  || isExactRunStep(step, 'sudo apt-get update && sudo apt-get install --yes ripgrep');
const isExactWorkflowGateJob = (job) => {
  if (!isPlainObject(job) || !Object.keys(job).every((key) => ['env', 'permissions', 'runs-on', 'steps'].includes(key))
    || job['runs-on'] !== 'ubuntu-latest' || !hasReadOnlyContentsPermission(job.permissions)
    || !hasOnlyAllowedInheritedEnv(job.env) || !Array.isArray(job.steps) || job.steps.length !== 8) {
    return false;
  }
  return isExactCheckoutStep(job.steps[0])
    && isExactSetupNodeStep(job.steps[1])
    && isExactRipgrepStep(job.steps[2])
    && isExactRunStep(job.steps[3], 'npm ci --ignore-scripts')
    && isExactRunStep(job.steps[4], 'bash scripts/ci/first-party-quality-policy.sh .')
    && isExactRunStep(job.steps[5], 'npm run build:runtime')
    && isExactRunStep(job.steps[6], 'npm run lint')
    && isExactRunStep(job.steps[7], 'npm run quality:policy');
};
const isExactCompositeGateStep = (step) => hasExactKeys(step, ['name', 'run', 'shell'])
  && hasStepName(step) && step.shell === 'bash';

if (documentKind === 'composite') {
  if (!isPlainObject(workflow) || workflow?.runs?.using !== 'composite' || !Array.isArray(workflow.runs.steps)
    || Object.hasOwn(workflow, 'jobs') || Object.hasOwn(workflow, 'on')
    || Object.hasOwn(workflow, 'env') || Object.hasOwn(workflow, 'defaults')) {
    invalid = true;
  } else {
    stepGroups.push({ steps: workflow.runs.steps, isComposite: true });
  }
} else if (documentKind === 'workflow') {
  if (!isPlainObject(workflow) || !hasActiveTrigger(workflow) || !isPlainObject(workflow.jobs)
    || Object.keys(workflow.jobs).length === 0 || Object.hasOwn(workflow, 'runs')
    || Object.values(workflow.jobs).some((job) => !isPlainObject(job))) {
    invalid = true;
  } else {
    invalid ||= Object.hasOwn(workflow, 'defaults') || !hasOnlyAllowedInheritedEnv(workflow.env);
    for (const job of Object.values(workflow.jobs)) {
      if (Array.isArray(job?.steps)) stepGroups.push({ steps: job.steps, job, isComposite: false });
    }
  }
} else {
  invalid = true;
}

const lintLike = /\bnpm\s+run\s+lint(?:\b|:)/;
const policyLike = /\bnpm\s+run\s+quality:policy\b/;
const exactCommands = new Set(['npm run lint', 'npm run quality:policy']);
invalid ||= stepGroups.length === 0;
const occurrences = [];

for (const group of stepGroups) {
  const { steps } = group;
  for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
    const step = steps[stepIndex];
    if (!isPlainObject(step) || typeof step.run !== 'string') continue;
    const commands = step.run.split(/\r?\n/).map((command) => command.trim()).filter(Boolean);
    const relevant = commands.some((command) => lintLike.test(command) || policyLike.test(command));
    if (!relevant) continue;
    if (commands.some((command) => !exactCommands.has(command))) {
      invalid = true;
      continue;
    }
    commands.forEach((command, commandIndex) => occurrences.push({ group, stepIndex, commandIndex, command }));
  }
}

const lintCommands = occurrences.filter(({ command }) => command === 'npm run lint');
const policyCommands = occurrences.filter(({ command }) => command === 'npm run quality:policy');
const adjacent = lintCommands.length === 1 && policyCommands.length === 1
  && lintCommands[0].group === policyCommands[0].group
  && ((lintCommands[0].stepIndex === policyCommands[0].stepIndex
      && policyCommands[0].commandIndex === lintCommands[0].commandIndex + 1)
    || (policyCommands[0].stepIndex === lintCommands[0].stepIndex + 1 && policyCommands[0].commandIndex === 0));
if (adjacent && documentKind === 'composite') {
  invalid ||= lintCommands[0].stepIndex !== 0 || lintCommands[0].commandIndex !== 0
    || policyCommands[0].stepIndex !== 0 || policyCommands[0].commandIndex !== 1
    || !isExactCompositeGateStep(lintCommands[0].group.steps[0]);
}
if (adjacent && documentKind === 'workflow') {
  invalid ||= lintCommands[0].stepIndex !== 6 || lintCommands[0].commandIndex !== 0
    || policyCommands[0].stepIndex !== 7 || policyCommands[0].commandIndex !== 0
    || !isExactWorkflowGateJob(lintCommands[0].group.job);
}
process.exit(invalid || !adjacent ? 1 : 0);
NODE
  then
    fail 'workflow-must-run-quality'
  fi
}

check_source_suppressions
check_eslint_config
check_package_scripts
check_workflow '.github/workflows/quality-checks/action.yml' composite
check_workflow '.github/workflows/docker.yml' workflow
check_docker_triggers
check_workflow '.github/workflows/deploy.yml' workflow

while IFS= read -r -d '' workflow; do
  relative_workflow="${workflow#./}"
  workflow_name="${relative_workflow#.github/workflows/}"
  [[ "$workflow_name" == */* ]] && continue
  case "$workflow_name" in
    shared-ci.yml)
      # Only the reviewed read-only policy caller may run independently.
      [[ "$(sha256sum "$root/$relative_workflow" | cut -d ' ' -f 1)" == 'c69cb00dd4ce308c4ac04cff55bc8221c604bd70cd58d53296fb466dadec6c52' ]] \
        || fail 'ungated-workflow-exception'
      continue
      ;;
    pr-main-timing.yml)
      # Read-only reporting runs after CI/CD completes and cannot publish or deploy.
      [[ "$(sha256sum "$root/$relative_workflow" | cut -d ' ' -f 1)" == '97934ede3277acee684fa32100dc6f916b1e88299bb837b7622a72d476ae7fe0' ]] \
        || fail 'ungated-workflow-exception'
      continue
      ;;
    mysql-service.yml)
      [[ "$(sha256sum "$root/$relative_workflow" | cut -d ' ' -f 1)" == '721e6255653e2261697b55a345996d1117695b7facf62cbdc2baa8bb3acb7412' ]] \
        || fail 'ungated-workflow-exception'
      continue
      ;;
    refresh-dev-main-pr.yml)
      [[ "$(sha256sum "$root/$relative_workflow" | cut -d ' ' -f 1)" == 'c7c469a2da2515062f144bf4288bf328b78465d0d651e91d407791622a0a9a7c' ]] \
        || fail 'ungated-workflow-exception'
      continue
      ;;
  esac
  check_publish_deploy_dependencies "$relative_workflow"
done < <(git -C "$root" ls-files -z -- '.github/workflows/*.yml' '.github/workflows/*.yaml')

echo 'First-party quality policy passed.'
