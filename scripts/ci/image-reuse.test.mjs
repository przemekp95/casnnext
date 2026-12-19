import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reusable, receiptRefs, trustedRun, sourceRevision, verifyLayers } from './image-reuse.mjs';

const base = '1'.repeat(40);
const tree = '2'.repeat(40);
const source = '3'.repeat(40);
const digest = 'sha256:' + '4'.repeat(64);
const repo = 'org/casnnext';
const run = { id: 21, run_attempt: 2, head_sha: base, head_branch: 'main', event: 'push',
  path: '.github/workflows/docker.yml', status: 'completed', conclusion: 'success', head_repository: { full_name: repo } };
const receipt = { run: '21', attempt: '2', revision: base, tree,
  app: 'ghcr.io/org/casnnext@' + digest, nginx: 'ghcr.io/org/casn-nginx@' + digest };

test('only proven unchanged inputs use a previous image', () => {
  const app = [{name:'app'}], nginx = [{name:'nginx'}];
  assert.deepEqual(reusable(app,['app/a.tsx']), ['nginx']);
  assert.deepEqual(reusable(nginx,['nginx.conf']), ['app']);
  assert.deepEqual(reusable([],['README.md']), ['app','nginx']);
  assert.deepEqual(reusable([],['directus/config.yaml']), ['nginx']);
  assert.deepEqual(reusable([...app,...nginx],['app/a.tsx','nginx.conf']), []);
  for (const path of ['Dockerfile.nginx','Dockerfile','package-lock.json','.dockerignore','.github/workflows/docker.yml','unknown']) {
    assert.deepEqual(reusable([], [path]), []);
  }
  assert.deepEqual(reusable([],['nginx.conf','app/file.ts']), []);
  assert.deepEqual(reusable([],[]), []);
  assert.deepEqual(reusable([{name:'unknown'}],['README.md']), []);
});

test('rejects stale, foreign and failed evidence without searching older runs', () => {
  assert.deepEqual(trustedRun([run],repo,base),run);
  for (const patch of [{conclusion:'failure'},{event:'pull_request'},{head_sha:source},{head_branch:'dev'},
    {path:'other.yml'},{status:'queued'},{head_repository:{full_name:'other'}}]) {
    assert.throws(()=>trustedRun([run,{...run,id:22,...patch}],repo,base));
  }
  assert.deepEqual(receiptRefs(receipt,run,repo,tree), {app:receipt.app,nginx:receipt.nginx});
  for (const patch of [{run:'20'},{attempt:'1'},{revision:source},{tree:source},{app:'ghcr.io/org/casnnext:main'},
    {nginx:receipt.app},{app:receipt.app+'\nBAD'}]) assert.throws(()=>receiptRefs({...receipt,...patch},run,repo,tree));
});

test('OCI revision identifies the release, original source and layers survive repeated promotion', () => {
  const labels = {'org.opencontainers.image.revision':base,'io.casn.source-revision':source};
  assert.equal(sourceRevision(labels,base),source);
  assert.throws(()=>sourceRevision(labels,tree));
  assert.throws(()=>sourceRevision({...labels,'io.casn.source-revision':'bad'},base));
  const layers=[digest];
  verifyLayers(layers,layers);
  assert.throws(()=>verifyLayers(layers,[]));
  assert.throws(()=>verifyLayers(layers,[digest,digest]));
});

test('both publication paths use selection and verify layers before deployment', () => {
  const workflow = readFileSync('.github/workflows/docker.yml','utf8');
  assert.equal(workflow.match(/node scripts\/ci\/image-reuse.mjs prepare/g)?.length,2);
  assert.equal(workflow.match(/node scripts\/ci\/image-reuse.mjs verify/g)?.length,2);
  for (const component of ['app','nginx']) assert.equal(workflow.split('steps.reuse.outputs.'+component+'_file').length,3);
  assert.match(readFileSync('Dockerfile','utf8'), /COPY --exclude=nginx.conf \. \./);
  const action = readFileSync('.github/actions/deploy-release/action.yml','utf8');
  assert.ok(action.indexOf('casn-deployed-')>action.indexOf('name: Health check'));
});

test('candidate preparation binds the exact receipt and a changed layer blocks publication evidence', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const dir=mkdtempSync(join(tmpdir(),'candidate-proof-'));
  const fake=(name,body)=>writeFileSync(join(dir,name),'#!/bin/sh\nset -eu\n'+body,{mode:0o700});
  try {
    fake('git',`case "$*" in
      'rev-parse HEAD') echo "$GITHUB_SHA";;
      'rev-parse HEAD^1') echo "$BASE_SHA";;
      'rev-parse '*) echo "$TREE";;
      'diff '*) printf 'app/page.tsx\\0';;
      *) exit 2;;
    esac`);
    fake('gh',`case "$1" in
      api) echo "$RUNS";;
      run) for arg in "$@"; do output="$arg";done; echo "$RECEIPT" > "$output/deployed.json";;
      *) exit 2;;
    esac`);
    fake('docker','case "$1" in pull) exit 0;; image) echo "$IMAGE";; *) exit 2;; esac');
    const output=join(dir,'outputs');
    const image=(revision,layers)=>JSON.stringify([{Config:{Labels:{'org.opencontainers.image.revision':revision,
      'io.casn.source-revision':source,'io.casn.parent-digest':digest}},RootFS:{Layers:layers}}]);
    const env={PATH:dir,BASE_SHA:base,GITHUB_SHA:tree,GITHUB_REPOSITORY:repo,TREE:tree,
      IMAGES:'[{"name":"app"}]',RUNNER_TEMP:dir,GITHUB_OUTPUT:output,RECEIPT:JSON.stringify(receipt),
      RUNS:JSON.stringify({workflow_runs:[run]}), IMAGE:image(base,[digest])};
    const invoke=(mode,patch)=>spawnSync(process.execPath,['scripts/ci/image-reuse.mjs',mode],{env:{...env,...patch},encoding:'utf8'});
    writeFileSync(output,'');
    assert.equal(invoke('prepare',{RECEIPT:'{}'}).status,0);
    assert.equal(readFileSync(output,'utf8'),'');
    assert.equal(invoke('prepare',{}).status,0);
    const entries=Object.fromEntries(readFileSync(output,'utf8').trim().split('\n').map(line=>line.split('=')));
    assert.equal(entries.app_file,undefined);
    assert.ok(readFileSync(entries.nginx_file,'utf8').startsWith('FROM '+receipt.nginx+'\n'));
    const options={EVIDENCE:entries.evidence,NGINX_DIGEST:digest,IMAGE:image(tree,[digest])};
    assert.equal(invoke('verify',options).status,0);
    assert.notEqual(invoke('verify',{...options,IMAGE:image(tree,[])}).status,0);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
