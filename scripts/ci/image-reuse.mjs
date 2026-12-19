import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sha = /^[a-f0-9]{40}$/;
const digest = /^sha256:[a-f0-9]{64}$/;
const components = ['app','nginx'];
const { rules, documentation } = JSON.parse(readFileSync('.github/ci-impact.json','utf8'));
const mapped = [...documentation,...rules.flatMap(rule=>rule.paths)];
const command = (file,...args) => execFileSync(file,args,{encoding:'utf8',timeout:90000,stdio:['ignore','pipe','pipe']});

// Treat the impact plan as a lower bound. COPY . . includes almost the entire
// tree. Reuse app layers only for files explicitly excluded by its Dockerfile.
export function reusable(images,paths) {
  if (!paths.length || !Array.isArray(images) || images.some(item=>!components.includes(item?.name))) return [];
  for (const path of paths) {
    if (!mapped.some(key=>key.endsWith('/') ? path.startsWith(key) : path===key) ||
        /[\x00-\x1f]|(^|\/)(?:Dockerfile[^/]*|\.dockerignore|package(?:-lock)?\.json)$/.test(path)) return [];
  }
  return components.filter(component=>!images.some(item=>item.name===component) &&
    (component==='app' ? paths.every(path=>['nginx.conf','README.md'].includes(path)) : !paths.includes('nginx.conf')));
}

export function trustedRun(runs,repo,base) {
  const run = [...runs].sort((a,b)=>b.id-a.id)[0];
  assert.ok(run && Number.isSafeInteger(run.id) && Number.isSafeInteger(run.run_attempt));
  assert.ok(run.path==='.github/workflows/docker.yml' && run.event==='push' && run.head_branch==='main');
  assert.ok(run.head_repository?.full_name===repo && run.head_sha===base);
  assert.ok(run.status==='completed' && run.conclusion==='success');
  return run;
}

function repository(component,repo) {
  return 'ghcr.io/'+(component==='app'?repo:repo.split('/')[0]+'/casn-nginx').toLowerCase();
}

export function receiptRefs(receipt,run,repo,tree) {
  assert.ok(receipt.run===String(run.id) && receipt.attempt===String(run.run_attempt));
  assert.ok(receipt.revision===run.head_sha && receipt.tree===tree);
  const refs={};
  for (const component of components) {
    const prefix=repository(component,repo)+'@';
    const ref=receipt[component];
    assert.ok(ref.startsWith(prefix) && digest.test(ref.slice(prefix.length)));
    refs[component]=ref;
  }
  return refs;
}

export function sourceRevision(labels,base) {
  assert.equal(labels['org.opencontainers.image.revision'],base);
  const source=labels['io.casn.source-revision'] ?? labels['io.casn.tested-revision'] ?? base;
  assert.match(source,sha);
  return source;
}

function validLayers(before) {
  assert.ok(Array.isArray(before) && before.length && before.every(layer=>digest.test(layer)));
}

export function verifyLayers(before,after) {
  validLayers(before);
  assert.deepEqual(after,before);
}

function deployedRefs(base,repo,dir) {
  const query='repos/'+repo+'/actions/workflows/docker.yml/runs?event=push&branch=main&head_sha='+base;
  const run=trustedRun(JSON.parse(command('gh','api',query)).workflow_runs,repo,base);
  const name='casn-deployed-'+run.id+'-'+run.run_attempt;
  command('gh','run','download',String(run.id),'-R',repo,'-n',name,'-D',dir);
  const receipt=JSON.parse(readFileSync(join(dir,'deployed.json'),'utf8'));
  return receiptRefs(receipt,run,repo,command('git','rev-parse',base+'^{tree}').trim());
}

function inspect(ref) {
  command('docker','pull','--platform','linux/amd64',ref);
  return JSON.parse(command('docker','image','inspect',ref))[0];
}

function prepare(env) {
  const {BASE_SHA:base,GITHUB_SHA:head,GITHUB_REPOSITORY:repo}=env;
  assert.match(base,sha);
  assert.equal(command('git','rev-parse','HEAD').trim(),head);
  assert.equal(command('git','rev-parse','HEAD^1').trim(),base);
  const paths=command('git','diff','--name-only','--no-renames','-z',base,head,'--').split('\0').filter(Boolean);
  const wanted=reusable(JSON.parse(env.IMAGES),paths);
  if (!wanted.length) return;
  const dir=mkdtempSync(join(env.RUNNER_TEMP,'casn-reuse-'));
  const refs=deployedRefs(base,repo,dir);
  const evidence={};
  for (const component of wanted) {
    const parent=refs[component];
    const image=inspect(parent);
    const source=sourceRevision(image.Config.Labels,base);
    validLayers(image.RootFS.Layers);
    const file=join(dir,component+'.Dockerfile');
    writeFileSync(file,'FROM '+parent+'\nLABEL io.casn.source-revision="'+source+'" io.casn.parent-digest="'+parent.split('@')[1]+'"\n');
    evidence[component]={parent,source,file,layers:image.RootFS.Layers};
  }
  const record=join(dir,'evidence.json');
  writeFileSync(record,JSON.stringify(evidence));
  const outputs=Object.entries(evidence).map(([name,value])=>name+'_file='+value.file);
  appendFileSync(env.GITHUB_OUTPUT,[...outputs,'evidence='+record,''].join('\n'));
  console.log('Reusing deployed filesystem layers for '+wanted.join(', ')+' from '+base);
}

function verify(env) {
  const evidence=JSON.parse(readFileSync(env.EVIDENCE,'utf8'));
  for (const [component,previous] of Object.entries(evidence)) {
    assert.ok(components.includes(component));
    const id=env[component.toUpperCase()+'_DIGEST'];
    assert.match(id,digest);
    const image=inspect(repository(component,env.GITHUB_REPOSITORY)+'@'+id);
    assert.equal(sourceRevision(image.Config.Labels,env.GITHUB_SHA),previous.source);
    assert.equal(image.Config.Labels['io.casn.parent-digest'],previous.parent.split('@')[1]);
    verifyLayers(previous.layers,image.RootFS.Layers);
    console.log(component+' retains layers from '+previous.parent+' (original source '+previous.source+')');
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv[2]==='verify') verify(process.env);
  else if (process.argv[2]==='prepare') {
    try { prepare(process.env); }
    catch { console.warn('Exact base deployment evidence unavailable. Building both images from source.'); }
  } else throw new Error('Expected prepare or verify');
}
