// Only the publish job receives a write token. It never installs dependencies,
// executes the candidate, or extracts the archive downloaded from npm.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFileSync, readFileSync, readdirSync} from 'node:fs';
import {fromDirectory, packReports, releaseFiles, unpackReports} from './release-reports.mjs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const env = process.env;
const repo = 'MMO-Coin/TypeHelm';
const api = 'https://api.github.com/repos/' + repo;
const uploads = 'https://uploads.github.com/repos/' + repo;
const registry = 'https://registry.npmjs.org/@typehelm%2fcli/latest';
const stable = /^(0|[1-9][0-9]{0,6})\.(0|[1-9][0-9]{0,6})\.(0|[1-9][0-9]{0,6})$/;
const sha = /^[a-f0-9]{40}$/;
const hash = data => createHash('sha256').update(data).digest('hex');
const filename = v => 'typehelm-cli-' + v + '.tgz';
const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, key + '=' + value + '\n');
const read = file => readFileSync(file, 'utf8');

export function newer(version, tag) {
  assert.match(version, stable);
  assert.ok(tag.startsWith('v') && stable.test(tag.slice(1)), 'Unexpected stable release tag');
  const old = tag.slice(1).split('.').map(Number);
  const nums = version.split('.').map(Number);
  const i = nums.findIndex((n, i) => n !== old[i]);
  return i >= 0 && nums[i] > old[i];
}

async function request(url, options = {}, missing = false) {
  const response = await fetch(url, {...options, redirect: 'error', signal: AbortSignal.timeout(30000)});
  if (missing && response.status === 404) return null;
  if (!response.ok) throw Error('HTTP ' + response.status + ' from ' + new URL(url).pathname);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    assert.ok(size <= 12000000, 'Unexpected response size');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function github(path, method = 'GET', data, missing = false) {
  assert.ok(env.GH_TOKEN);
  const upload = Buffer.isBuffer(data);
  const headers = {Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json'};
  if (data) headers['Content-Type'] = upload ? 'application/octet-stream' : 'application/json';
  const raw = await request((upload ? uploads : api) + path, {
    method, headers, body: upload ? data : JSON.stringify(data)
  }, missing);
  return raw && JSON.parse(raw);
}

async function latest(pinned) {
  if (pinned) assert.match(pinned, stable);
  const url = pinned ? registry.replace(/latest$/, pinned) : registry;
  const meta = JSON.parse(await request(url, {headers: {'Cache-Control': 'no-cache'}}));
  assert.equal(meta.name, '@typehelm/cli');
  assert.equal(typeof meta.version, 'string');
  return meta;
}

export function verifyArchive(meta, archive, version, commit) {
  assert.match(version, stable);
  assert.match(commit, sha);
  assert.equal(meta.version, version, 'npm latest changed');
  if (meta.gitHead) assert.equal(meta.gitHead, commit, 'npm gitHead differs');
  assert.equal(meta.dist.integrity, 'sha512-' + createHash('sha512').update(archive).digest('base64'));
  return hash(archive);
}

async function download(meta, version, commit) {
  assert.match(version, stable);
  const url = 'https://registry.npmjs.org/@typehelm/cli/-/cli-' + version + '.tgz';
  assert.equal(meta.dist.tarball, url);
  const bytes = await request(url);
  return {bytes, digest: verifyArchive(meta, bytes, version, commit)};
}

function checkSource(version, dir) {
  const pkg = JSON.parse(read(join(dir, 'package.json')));
  assert.equal(pkg.name, '@typehelm/cli');
  assert.equal(pkg.version, version, 'Push the matching release commit to main first');
  assert.ok(!pkg.private && pkg.publishConfig.access === 'public');
  assert.equal(pkg.publishConfig.tag ?? 'latest', 'latest');
  assert.equal(pkg.packageManager, 'pnpm@11.9.0');
}

export async function check() {
  if (env.FRESH_VERSION) {
    assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch');
    assert.equal(env.REHEARSAL, 'true', 'Full retests require rehearsal mode');
    const version = env.FRESH_VERSION;
    assert.match(version, stable);
    const tag = 'v' + version;
    const release = await github('/releases/tags/' + tag);
    assert.ok(!release.draft && !release.prerelease && release.tag_name === tag);
    const commit = (await github('/commits/' + tag)).sha;
    assert.match(commit, sha);
    const {digest} = await download(await latest(version), version, commit);
    assert.equal(release.assets.find(a => a.name === filename(version))?.digest, 'sha256:' + digest);
    output('historical', 'true');
    output('version', version);
    output('commit', commit);
    console.log('Read-only full retest of ' + tag + ' at ' + commit);
    return;
  }
  const {version} = await latest();
  if (!stable.test(version)) return console.log('Skipping a prerelease or unsupported version.');
  const previous = await github('/releases/latest');
  const tag = 'v' + version;
  let commit = env.GITHUB_SHA;
  if (!newer(version, previous.tag_name)) {
    if (env.REHEARSAL !== 'true' || tag !== previous.tag_name)
      return console.log('No new stable release. GitHub is at ' + previous.tag_name);
    commit = (await github('/commits/' + tag)).sha;
    output('historical', 'true');
  } else {
    checkSource(version, '.');
    const ref = await github('/git/ref/tags/' + tag, 'GET', undefined, true);
    if (ref) commit = (await github('/commits/' + tag)).sha;
  }
  assert.match(commit, sha);
  output('version', version);
  output('commit', commit);
  console.log('Checking ' + tag + ' at ' + commit);
}

// The post-publish record lives in releases/, which npm packs. Rebuild the
// tagged tree before that record was added. Only allow known metadata drift.
export function source(version = env.VERSION, commit = env.COMMIT, head = env.GITHUB_SHA, dir = 'candidate') {
  assert.match(version, stable);
  assert.match(commit, sha);
  assert.match(head, sha);
  const git = (...args) => execFileSync('git', args, {cwd:dir,encoding:'utf8'});
  assert.equal(git('rev-parse','HEAD').trim(),commit);
  if (head === commit) return;
  assert.equal(git('rev-parse','refs/tags/v'+version+'^{commit}').trim(),commit);
  git('merge-base','--is-ancestor',commit,head);
  const allowed = new Set(['releases/typehelm/'+version+'.json','.github/npm-release.mjs',
    '.github/npm-release.test.mjs','.github/workflows/npm-release.yml','.github/release-preflight.sh',
    '.github/release-reports.mjs','.github/release-fixture.mjs']);
  for (const file of git('diff','--no-renames','--name-only','-z',commit,head,'--').split('\0').filter(Boolean))
    assert.ok(allowed.has(file),'Unexpected change since release tag: '+file);
}

async function compare() {
  const {VERSION: version, COMMIT: commit} = env;
  assert.match(version, stable);
  checkSource(version, 'candidate');
  const {bytes, digest} = await download(await latest(env.FRESH_VERSION), version, commit);
  const local = readFileSync(join(env.RUNNER_TEMP, 'check', filename(version)));
  assert.ok(local.equals(bytes), 'The rebuilt archive differs from npm. Refusing to release.');
  console.log('Rebuilt archive matches npm byte for byte. SHA-256 ' + digest);
  output('digest', digest);
}

export function portable(dir = '.') {
  const file = name => read(join(dir, 'playground', name));
  const html = file('index.html')
    .replace('<link rel="stylesheet" href="style.css">', () => '<style>' + file('style.css') + '</style>')
    .replace(/<script src="(runs|app)\.js"><\/script>/g, (_, name) => '<script>' + file(name + '.js') + '</script>');
  assert.ok(html.includes('<style>') && !html.includes('<script src=') && html.includes('const playground = '));
  return Buffer.from(html);
}

async function assemble() {
  const {VERSION: v, COMMIT: commit, DIGEST: digest, RUNNER_TEMP: tmp} = env;
  assert.match(v, stable);
  const historical = env.HISTORICAL === 'true' && !env.FRESH_VERSION;
  const dir = historical ? join(tmp, 'history') : join('candidate', 'out', 'candidate');
  const entries = historical ? ['.'] : readdirSync(dir);
  assert.equal(entries.length, 1, 'Expected one preflight result');
  const source = join(dir, entries[0]);
  const reports = fromDirectory(source);
  const bytes = readFileSync(join(historical ? join(tmp, 'check') : source, filename(v)));
  const encoded = packReports(reports);
  const {files, body} = releaseFiles(bytes, unpackReports(encoded), v, commit, digest,
    read('candidate/CHANGELOG.md'), portable('candidate'));
  console.log('Validated ' + [...files.keys()].join(', ') + ' for ' + commit);
  appendFileSync(env.GITHUB_STEP_SUMMARY, (historical ? 'Rehearsal with previously published reports' : 'Fresh release preflight') +
    '\n\n' + body + '\n');
  // Historical data cannot cross the publishing boundary.
  if (env.HISTORICAL !== 'true' && !env.FRESH_VERSION) output('reports', encoded);
}

async function guard(version, commit) {
  assert.equal((await github('/git/ref/heads/main')).object.sha, env.GITHUB_SHA, 'main advanced');
  assert.ok(newer(version, (await github('/releases/latest')).tag_name), 'Already released or rolled back');
  const ref = await github('/git/ref/tags/v' + version, 'GET', undefined, true);
  if (ref) assert.equal((await github('/commits/v' + version)).sha, commit, 'Tag points elsewhere');
  else assert.equal(commit,env.GITHUB_SHA,'Verified tag disappeared');
}

export async function publish() {
  const {VERSION: v, COMMIT: commit, DIGEST: digest} = env;
  assert.equal(env.GITHUB_REPOSITORY, repo);
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.match(commit, sha);
  assert.match(v, stable);
  assert.match(digest, /^[a-f0-9]{64}$/);
  checkSource(v, '.');
  await guard(v, commit);
  const archive = await download(await latest(), v, commit);
  assert.equal(archive.digest, digest, 'Package changed after verification');
  const {files, body} = releaseFiles(archive.bytes, unpackReports(env.REPORTS), v, commit, digest,
    read('CHANGELOG.md'), portable());
  const tag = 'v' + v;
  const title = 'TypeHelm ' + v;
  // Resume only a draft created by this workflow for these exact bytes.
  const existing = (await github('/releases?per_page=100')).filter(r => r.tag_name === tag);
  assert.ok(existing.length <= 1);
  const draft = existing[0] ?? await github('/releases', 'POST', {
    tag_name: tag, target_commitish: commit, name: title, body, draft: true, prerelease: false
  });
  assert.ok(draft.draft && !draft.prerelease && draft.author.login === 'github-actions[bot]' &&
    draft.target_commitish === commit && draft.body === body && draft.name === title && draft.tag_name === tag,
    'Conflicting release or draft, review it manually');
  assert.ok(Number.isSafeInteger(draft.id));
  const path = '/releases/' + draft.id;
  for (const [file, data] of files) {
    const asset = draft.assets.find(a => a.name === file) ??
      await github(path + '/assets?name=' + encodeURIComponent(file), 'POST', data);
    assert.equal(asset.state, 'uploaded');
    assert.equal(asset.digest, 'sha256:' + hash(data));
  }
  const fresh = await github(path);
  assert.ok(fresh.draft && fresh.body === body && fresh.target_commitish === commit && fresh.tag_name === tag);
  assert.equal(fresh.assets.length, files.size);
  for (const [file, data] of files)
    assert.equal(fresh.assets.find(a => a.name === file)?.digest, 'sha256:' + hash(data));
  await guard(v, commit);
  verifyArchive(await latest(), archive.bytes, v, commit);
  const release = await github(path, 'PATCH', {draft: false, prerelease: false, make_latest: 'true'});
  assert.ok(!release.draft && release.tag_name === tag);
  assert.equal((await github('/commits/' + tag)).sha, commit);
  console.log('Published ' + tag);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  assert.ok(['check', 'source', 'compare', 'assemble', 'publish'].includes(command));
  await ({check, source, compare, assemble, publish})[command]();
}
