import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {newer, publish, verifyArchive} from './npm-release.mjs';

const version = JSON.parse(readFileSync('package.json')).version;
const commit = 'a'.repeat(40);
const tgz = Buffer.from('fixture');
const digest = data => createHash('sha256').update(data).digest('hex');
const meta = {name: '@typehelm/cli', version, dist: {
  integrity: 'sha512-' + createHash('sha512').update(tgz).digest('base64'),
  tarball: 'https://registry.npmjs.org/@typehelm/cli/-/cli-' + version + '.tgz'
}};

test('only forward stable versions can publish', () => {
  assert.ok(newer('0.100.0', 'v0.99.9'));
  assert.ok(!newer('1.0.0', 'v1.0.0'));
  assert.ok(!newer('1.0.0', 'v2.0.0'));
  for (const bad of ['1.0.0-beta.1', '01.2.3', '../1.0.0', 'v1.2.3'])
    assert.throws(() => newer(bad, 'v0.0.1'));
});

test('reject changed bytes, commit or version', () => {
  assert.equal(verifyArchive(meta, tgz, version, commit), digest(tgz));
  assert.throws(() => verifyArchive(meta, Buffer.from('wrong'), version, commit));
  assert.throws(() => verifyArchive({...meta, gitHead: 'b'.repeat(40)}, tgz, version, commit));
  assert.throws(() => verifyArchive(meta, tgz, '9.9.9', commit));
});

test('dry run with simulated GitHub and npm servers', async t => {
  t.mock.method(console, 'log', () => {});
  const env = {...process.env};
  t.after(() => { process.env = env; });
  Object.assign(process.env, {GH_TOKEN: 'test', GITHUB_REPOSITORY: 'MMO-Coin/TypeHelm',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: commit, VERSION: version, DIGEST: digest(tgz)});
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
    if (path === '/git/ref/heads/main') return json({object: {sha: commit}});
    if (path === '/releases/latest') return json({tag_name: 'v0.0.0'});
    if (path.startsWith('/git/ref/tags/')) return tag ? json({}) : new Response('', {status: 404});
    if (path.startsWith('/commits/')) return json({sha: tag});
    if (path === '/releases' && options.method === 'GET') return json(draft ? [draft] : []);
    if (path === '/releases' && options.method === 'POST') {
      assert.ok(!draft);
      draft = {...JSON.parse(options.body), id: 12, assets: [], author: {login: 'github-actions[bot]'}};
      assert.ok(draft.draft);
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
      assert.equal(uploads, 3);
      tag = commit;
      published = true;
      return json({...draft, draft: false});
    }
    throw Error('Unexpected request ' + path);
  });
  tag = 'b'.repeat(40);
  await assert.rejects(publish, /Tag points elsewhere/);
  assert.equal(draft, undefined);
  tag = null;
  await assert.rejects(publish, /simulated upload interruption/);
  assert.ok(!published);
  interrupted = false;
  await publish();
  assert.ok(published);
  assert.equal(uploads, 3);
});
