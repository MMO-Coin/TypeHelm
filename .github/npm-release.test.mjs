import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {check, newer, publish, source, verifyArchive} from './npm-release.mjs';
import {changelog, damm, fixtureSources, packReports, validateReports} from './release-reports.mjs';
import {addWrites, verifiedProgram} from './release-fixture.mjs';

const version = JSON.parse(readFileSync('package.json')).version;
const commit = 'a'.repeat(40);
const tgz = Buffer.from('fixture');
const digest = data => createHash('sha256').update(data).digest('hex');
const meta = {name: '@typehelm/cli', version, dist: {
  integrity: 'sha512-' + createHash('sha512').update(tgz).digest('base64'),
  tarball: 'https://registry.npmjs.org/@typehelm/cli/-/cli-' + version + '.tgz'
}};

// Synthetic reports stay in this mocked test process.
function fixture(pins = damm) {
  const h = digest(tgz);
  const tools = {agave:'3.1.10',platformTools:'v1.52',clang:'clang version fixture'};
  const manifest = Buffer.from(JSON.stringify({compiler:version, sources:{root:'repo', commit},
    toolchain:{clang:tools.clang,platformTools:tools.platformTools,host:'linux-x64',node:'v24.24.0',
      typescript:'6.0.3',runtime:h,builtins:h},
    corpus:{roots:['test','showcase/test'],files:3,sha256:h},
    references:{'test/programs/test.so':h,...Object.fromEntries(pins.map(p=>['test/programs/'+p.file,p.hash]))},
    programs:{'examples/a.ts':{so:h,c:h,idl:h,bytes:1}}}));
  const comparison = Buffer.from(['TypeSOL 0.51.0 to TypeHelm ' + version + ' (' + commit + ')',
    'Sources: ' + commit,'reference: test/golden/typesol-0.51.0.json (linux-x64); this host: linux-x64',
    '  same      examples/a.ts (1 bytes)',"no difference: every program builds to the reference's bytes"].join('\n'));
  const group = {files:1,passed:2};
  const summary = Buffer.from(JSON.stringify({commit,compiler:'@typehelm/cli',version,platform:'linux-x64',node:'v24.24.0',
    seed:1,dockerTests:1,testedToolchain:tools,v3:{programs:1,dockerMatched:1,toolchain:{...tools,platformTools:'v1.56'}},
    archive:{file:'typehelm-cli-'+version+'.tgz',sha256:h}, manifest:{file:'manifest.json',sha256:digest(manifest)},
    comparison:{file:'binary-diff.txt',sha256:digest(comparison)},groups:{core:group,showcase:group,percolatorV16:group},
    passed:6,files:3,failed:0,skipped:0,starters:['counter','vault','escrow','token-launchpad','staking','nft-marketplace','amm','vesting','dao','payment-gateway','gaming-rewards'],golden:1,
    legacy:{commit,programs:1,platformTools:'v1.52'}}));
  return [summary,manifest,comparison];
}

test('only forward stable versions can publish', () => {
  assert.ok(newer('0.100.0', 'v0.99.9'));
  assert.ok(!newer('1.0.0', 'v1.0.0'));
  assert.ok(!newer('1.0.0', 'v2.0.0'));
  for (const bad of ['1.0.0-beta.1', '01.2.3', '../1.0.0', 'v1.2.3'])
    assert.throws(() => newer(bad, 'v0.0.1'));
});

test('a full retest requires manual read-only mode and a stable version', async t => {
  const env = {...process.env};
  t.after(() => {
    for (const key of ['FRESH_VERSION','REHEARSAL','GITHUB_EVENT_NAME']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  Object.assign(process.env, {FRESH_VERSION:'0.54.0', REHEARSAL:'true', GITHUB_EVENT_NAME:'schedule'});
  await assert.rejects(check, /workflow_dispatch/);
  process.env.GITHUB_EVENT_NAME = 'workflow_dispatch';
  process.env.REHEARSAL = 'false';
  await assert.rejects(check, /rehearsal mode/);
  process.env.REHEARSAL = 'true';
  process.env.FRESH_VERSION = '../main';
  await assert.rejects(check, {code:'ERR_ASSERTION', actual:'../main'});
});

test('reject changed bytes, commit or version', () => {
  assert.equal(verifyArchive(meta, tgz, version, commit), digest(tgz));
  assert.throws(() => verifyArchive(meta, Buffer.from('wrong'), version, commit));
  assert.throws(() => verifyArchive({...meta, gitHead: 'b'.repeat(40)}, tgz, version, commit));
  assert.throws(() => verifyArchive(meta, tgz, '9.9.9', commit));
});

test('reject stale, damaged, incomplete and failed reports', () => {
  const [summary, manifest, diff] = fixture();
  const check = files => validateReports(files, version, commit, digest(tgz));
  for (const change of [{failed:1},{skipped:1},{passed:999},{version:'9.9.9'},{commit:'b'.repeat(40)},
                         {v3:null},{archive:{}},{token:'private'}]) {
    const changed = Buffer.from(JSON.stringify({...JSON.parse(summary), ...change}));
    assert.throws(() => check([changed, manifest, diff]));
  }
  assert.throws(() => check([summary, manifest]));
  assert.throws(() => check([summary, manifest, Buffer.from('different')]));
  assert.throws(() => check([summary, Buffer.from('{}'), diff]));
});

test('original fixture rejects missing, conflicting, corrupt or unrelated writes', () => {
  const accounts = ['FW5EXDLKNafCAqpThFxDwyjdKNeKxZsopBmm4VURjRDL','BPFLoaderUpgradeab1e11111111111111111111111'];
  // Synthetic loader instruction with a three-byte payload at offset zero.
  const ix = {programIdIndex:1,accounts:[0],data:'BcrMA6SqZZvyxjJG51nugiKbU'};
  const tx = {meta:{err:null},transaction:{message:{accountKeys:accounts,instructions:[ix]}}};
  const writes = new Map();
  addWrites(writes,[{...tx,meta:{err:'failed'}},
    {...tx,transaction:{message:{accountKeys:['other',accounts[1]],instructions:[ix]}}}]);
  assert.equal(writes.size,0);
  addWrites(writes,[tx,tx]);
  assert.deepEqual(writes.get(0),Buffer.from('abcdef','hex'));
  assert.throws(()=>verifiedProgram(writes),/differs/);
  writes.set(8,Buffer.from('a'));
  assert.throws(()=>verifiedProgram(writes),/Missing/);
  writes.set(0,Buffer.from('bad'));
  assert.throws(()=>addWrites(writes,[tx]));
});

test('pin only the two reviewed mainnet fixtures and require both in the manifest', () => {
  const rows = damm.map(p=>'| `'+p.file+'` | `'+p.id+'` | fixture | license | no (fetch) | `'+p.old+'` |');
  const original = rows.join('\n')+'\nother\n';
  const revised = fixtureSources(original);
  assert.equal(fixtureSources(revised),revised);
  assert.ok(revised.endsWith('\nother\n'));
  for (const p of damm) {
    assert.ok(revised.includes(p.hash));
    assert.throws(()=>fixtureSources(original.replace(p.old,'0'.repeat(64))));
    assert.throws(()=>fixtureSources(original.replace(p.id,'wrong')));
    if (version==='0.61.0') assert.throws(()=>validateReports(fixture(damm.filter(x=>x!==p)),version,commit,digest(tgz)));
  }
  assert.throws(()=>fixtureSources(original+rows[0]));
});

test('select one changelog section and pin relative links', () => {
  const notes = '## 1.2.3 - 2026-12-01\n\n[Guide](docs/guide.md)\n\n## 1.2.2 - 2026-11-30\n\nPrevious';
  assert.match(changelog(notes,'1.2.3'), /blob\/v1\.2\.3\/docs\/guide\.md/);
  assert.doesNotMatch(changelog(notes,'1.2.3'), /Previous/);
  assert.throws(() => changelog(notes,'1.2.4'));
  assert.throws(() => changelog(notes+'\n'+notes,'1.2.3'));
});

test('accept a tagged ancestor with only the new release record and automation edits', t => {
  const dir = mkdtempSync(join(tmpdir(),'release-source-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const git = (...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8',input:''}).trim();
  git('init','-q');
  const tree=git('mktree');
  const commitTree=(tree,...args)=>git('-c','user.name=Test','-c','user.email=test@example.invalid',
    '-c','commit.gpgsign=false','commit-tree',tree,...args,'-m','fixture');
  const tag=commitTree(tree);
  git('update-ref','HEAD',tag);
  git('update-ref','refs/tags/v'+version,tag);
  source(version,tag,tag,dir);
  const blob=git('hash-object','-w','--stdin');
  function add(file) {
    git('update-index','--add','--cacheinfo','100644',blob,file);
    return git('write-tree');
  }
  add('.github/npm-release.mjs');
  const metadata=add('releases/typehelm/'+version+'.json');
  const head=commitTree(metadata,'-p',tag);
  source(version,tag,head,dir);
  assert.throws(()=>source(version,tag,commitTree(metadata),dir));
  assert.throws(()=>source(version,tag,commitTree(add('src/index.ts'),'-p',tag),dir),/Unexpected change/);
  git('update-ref','refs/tags/v'+version,head);
  assert.throws(()=>source(version,tag,head,dir));
});

for (const tagged of [false,true]) test('mock release with pre-existing tag: '+tagged, async t => {
  t.mock.method(console, 'log', () => {});
  const env = {...process.env};
  const dir = mkdtempSync(join(tmpdir(),'release-check-'));
  t.after(() => {
    rmSync(dir,{recursive:true,force:true});
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env,env);
  });
  const head=tagged?'c'.repeat(40):commit;
  Object.assign(process.env, {GH_TOKEN: 'test', GITHUB_REPOSITORY: 'MMO-Coin/TypeHelm',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: head, COMMIT:commit, VERSION: version, DIGEST: digest(tgz), REPORTS:packReports(fixture())});
  let tag = null, draft, uploads = 0, published = false, interrupted = true;
  const json = obj => Response.json(obj);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const {hostname, pathname, searchParams} = new URL(url);
    if (hostname === 'registry.npmjs.org') {
      assert.ok(!options.headers?.Authorization);
      return url === meta.dist.tarball ? new Response(tgz) : json(meta);
    }
    assert.equal(options.headers.Authorization, 'Bearer test');
    const path = pathname.replace('/repos/MMO-Coin/TypeHelm', '');
    if (path === '/git/ref/heads/main') return json({object: {sha: head}});
    if (path === '/releases/latest') return json({tag_name: 'v0.0.0'});
    if (path.startsWith('/git/ref/tags/')) return tag ? json({}) : new Response('', {status: 404});
    if (path.startsWith('/commits/')) return json({sha: tag});
    if (path === '/releases' && options.method === 'GET') return json(draft ? [draft] : []);
    if (path === '/releases' && options.method === 'POST') {
      assert.ok(!draft);
      draft = {...JSON.parse(options.body), id: 12, assets: [], author: {login: 'github-actions[bot]'}};
      assert.equal(draft.target_commitish,commit);
      assert.ok(draft.draft);
      assert.ok(draft.body.includes('468782174 and 484841442'));
      assert.ok(draft.body.startsWith('> [!WARNING]'));
      assert.match(draft.body,/485053726.*six migration tests failed.*6066/);
      assert.ok(draft.body.includes('## '+version+' - ') && draft.body.includes('All 6 tests passed'));
      return json(draft);
    }
    if (path === '/releases/12/assets') {
      assert.equal(hostname, 'uploads.github.com');
      if (draft.assets.length === 1 && interrupted) throw Error('simulated upload interruption');
      const asset = {name: searchParams.get('name'), digest: 'sha256:' + digest(options.body), state: 'uploaded'};
      draft.assets.push(asset);
      uploads++;
      return json(asset);
    }
    if (path === '/releases/12' && options.method === 'GET') return json(draft);
    if (path === '/releases/12' && options.method === 'PATCH') {
      assert.equal(uploads, 7);
      assert.deepEqual(draft.assets.map(a => a.name).sort(), ['CHANGELOG.md','TypeHelm.html','binary-diff.txt','manifest.json',
        'typehelm-cli-'+version+'.tgz','typehelm-cli-'+version+'.tgz.sha256','verification.json']);
      tag = commit;
      published = true;
      return json({...draft, draft: false});
    }
    throw Error('Unexpected request ' + path);
  });
  process.env.GITHUB_OUTPUT = join(dir,'probe');
  process.env.FRESH_VERSION = '';
  tag = tagged ? commit : null;
  await check();
  assert.equal(readFileSync(process.env.GITHUB_OUTPUT,'utf8'),'version='+version+'\ncommit='+commit+'\n');
  tag = 'b'.repeat(40);
  await assert.rejects(publish, /Tag points elsewhere/);
  assert.equal(draft, undefined);
  tag = null;
  if (tagged) {
    await assert.rejects(publish,/Verified tag disappeared/);
    tag=commit;
  }
  await assert.rejects(publish, /simulated upload interruption/);
  assert.ok(!published);
  interrupted = false;
  await publish();
  assert.ok(published);
  assert.equal(uploads, 7);
});
