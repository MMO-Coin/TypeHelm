import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lstatSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {gzipSync, gunzipSync} from 'node:zlib';
import {originalV1} from './release-fixture.mjs';

export const reportNames = ['verification.json', 'manifest.json', 'binary-diff.txt'];
const sizeLimit = 256 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const positive = n => assert.ok(Number.isSafeInteger(n) && n > 0);
const hex = /^[a-f0-9]{64}$/;
const fields = (obj, keys) => assert.deepEqual(Object.keys(obj).sort(), keys.split(' ').sort());
const fixture = /^[a-zA-Z0-9_./-]+$/;

// Mainnet ELF dumps verified on 2027-01-02. These fetched test programs
// changed after the sources in the npm release were recorded.
export const damm = [
  {file:'meteora_damm_v1.so', id:'Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB', slot:468782174,
   old:originalV1, hash:originalV1},
  {file:'meteora_damm_v2.so', id:'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG', slot:484841442,
   old:'ca7a32627e284798de74eab2c8c3fe5c904c02b282f93a3314d5ad5bc92e5a67',
   hash:'d4fc8fcaab6d71d1515be7350324d5b767ccc3a68d16fd272809503b79e3c72f'}
];

export function fixtureSources(text) {
  const lines = text.split('\n');
  for (const pin of damm) {
    const rows = lines.filter(line => line.startsWith('| `'+pin.file+'` | '));
    assert.equal(rows.length,1);
    const row = rows[0];
    assert.equal(row.split('`')[3], pin.id);
    assert.ok(row.endsWith('| no (fetch) | `'+pin.old+'` |') ||
              row.endsWith('| no (fetch) | `'+pin.hash+'` |'), 'Review the upstream pin for '+pin.file);
    lines[lines.indexOf(row)] = row.replace(pin.old,pin.hash);
  }
  return lines.join('\n');
}

export function changelog(markdown, version) {
  const sections = markdown.replaceAll('\r\n', '\n').split(/^## /m).slice(1);
  const hits = sections.filter(section => section.startsWith(version + ' - '));
  assert.equal(hits.length, 1, 'Missing or duplicate changelog entry');
  const [heading, ...lines] = hits[0].split('\n');
  assert.match(heading.slice(version.length), /^ - \d{4}-\d{2}-\d{2}$/);
  const root = 'https://github.com/MMO-Coin/TypeHelm/blob/v' + version + '/';
  const changes = lines.join('\n').trim()
    .replaceAll('https://github.com/MMO-Coin/TypeHelm/blob/main/', root)
    .replace(/\]\((?:\.\/)?((?:docs\/|benchmarks\/|README\.md)[^)\s]*)\)/g, '](' + root + '$1)');
  assert.ok(changes && changes.length < 50000, 'Empty or oversized changelog');
  return '## ' + heading + '\n\n' + changes;
}

export function fromDirectory(dir) {
  return reportNames.map(name => {
    const file = join(dir, name);
    const info = lstatSync(file);
    assert.ok(info.isFile() && info.nlink === 1 && info.size <= sizeLimit);
    return readFileSync(file);
  });
}

// GitHub job outputs avoid storing private build logs or uploading artifact bundles.
export function packReports(files) {
  const encoded = gzipSync(JSON.stringify(files.map(b => b.toString('utf8')))).toString('base64');
  assert.ok(encoded.length < 110000, 'Reports too large for one environment variable');
  return encoded;
}

export function unpackReports(value) {
  assert.ok(value && value.length < 110000);
  const rows = JSON.parse(gunzipSync(Buffer.from(value, 'base64'), {maxOutputLength: 4 * sizeLimit}));
  assert.ok(Array.isArray(rows) && rows.length === reportNames.length);
  return rows.map(s => {
    assert.equal(typeof s, 'string');
    return Buffer.from(s);
  });
}

export function validateReports(files, version, commit, digest) {
  assert.equal(files.length, 3);
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.match(digest, hex);
  for (const file of files) {
    assert.ok(file.length && file.length <= sizeLimit);
    assert.doesNotMatch(file.toString(), /(?:\/home\/|\/Users\/|\/tmp\/|[A-Za-z]:\\|-----BEGIN |gh[pousr]_|github_pat_|npm_[a-zA-Z0-9]{20}|\x00)/i);
  }
  const [summary, manifest, comparison] = files;
  const r = JSON.parse(summary);
  fields(r, 'commit compiler version platform node seed dockerTests testedToolchain v3 archive manifest comparison groups passed files failed skipped starters golden legacy');
  assert.equal(r.version, version);
  assert.equal(r.commit, commit);
  assert.equal(r.compiler, '@typehelm/cli');
  assert.equal(r.platform, 'linux-x64');
  assert.match(r.node, /^v\d+\.\d+\.\d+$/);
  assert.deepEqual(r.archive, {file: 'typehelm-cli-' + version + '.tgz', sha256: digest});
  assert.deepEqual(r.manifest, {file: 'manifest.json', sha256: hash(manifest)});
  assert.deepEqual(r.comparison, {file: 'binary-diff.txt', sha256: hash(comparison)});
  assert.equal(r.failed, 0);
  assert.equal(r.skipped, 0);
  const [major, minor] = version.split('.').map(Number);
  const apps = major > 0 || minor >= 58
    ? ['token-launchpad','staking','nft-marketplace','amm','vesting','dao','payment-gateway','gaming-rewards'] : [];
  assert.deepEqual(r.starters, ['counter', 'vault', 'escrow', ...apps]);
  fields(r.groups, 'core showcase percolatorV16');
  let passed = 0, count = 0;
  for (const group of Object.values(r.groups)) {
    fields(group, 'files passed');
    positive(group.files);
    positive(group.passed);
    assert.ok(group.passed >= group.files);
    count += group.files;
    passed += group.passed;
  }
  assert.equal(r.passed, passed);
  assert.equal(r.files, count);
  positive(r.dockerTests);
  assert.ok(r.dockerTests <= r.groups.core.passed);
  positive(r.golden);
  positive(r.seed);
  fields(r.legacy, 'commit programs platformTools');
  fields(r.v3, 'programs dockerMatched toolchain');
  positive(r.legacy.programs);
  assert.equal(r.v3.programs, r.legacy.programs);
  assert.equal(r.v3.dockerMatched, r.v3.programs);
  assert.match(r.legacy.commit, /^[a-f0-9]{40}$/);
  for (const tools of [r.testedToolchain, r.v3.toolchain]) {
    fields(tools, 'agave platformTools clang');
    assert.match(tools.agave, /^\d+\.\d+\.\d+$/);
    assert.match(tools.platformTools, /^v\d+\.\d+$/);
    assert.match(tools.clang, /^clang version [^\r\n]{1,200}$/);
  }
  assert.equal(r.legacy.platformTools, r.testedToolchain.platformTools);
  const m = JSON.parse(manifest);
  fields(m, 'compiler toolchain sources programs references corpus');
  assert.deepEqual(m.sources, {root:'repo', commit});
  assert.equal(m.compiler, version);
  fields(m.toolchain, 'clang platformTools node typescript runtime builtins host');
  for (const key of ['clang', 'platformTools']) assert.equal(m.toolchain[key], r.testedToolchain[key]);
  assert.equal(m.toolchain.node, r.node);
  assert.equal(m.toolchain.host, r.platform);
  assert.match(m.toolchain.typescript, /^\d+\.\d+\.\d+$/);
  for (const key of ['runtime', 'builtins']) assert.match(m.toolchain[key], hex);
  fields(m.corpus, 'roots files sha256');
  assert.deepEqual(m.corpus.roots, ['test','showcase/test']);
  positive(m.corpus.files);
  assert.match(m.corpus.sha256, hex);
  positive(Object.keys(m.references).length);
  if (version === '0.61.0') {
    for (const pin of damm) assert.equal(m.references['test/programs/'+pin.file],pin.hash,pin.file);
  }
  for (const [name, h] of Object.entries(m.references)) {
    assert.match(name, /^test\/programs\/[a-zA-Z0-9_-]+\.so$/);
    assert.match(h, hex);
  }
  let programs = 0;
  for (const [name, item] of Object.entries(m.programs)) {
    assert.match(name, fixture);
    if ('error' in item) {
      // The manifest also lists helper modules that have no program entrypoint.
      fields(item, 'error');
      assert.match(item.error, /^\.\/[^\r\n]{1,512}$/);
    } else {
      fields(item, 'so idl c bytes');
      positive(item.bytes);
      for (const key of ['so', 'idl', 'c']) assert.match(item[key], hex);
      programs++;
    }
  }
  assert.ok(programs >= r.golden);
  const lines = comparison.toString().trimEnd().split('\n');
  assert.equal(lines.shift(), 'TypeSOL 0.51.0 to TypeHelm ' + version + ' (' + commit + ')');
  assert.equal(lines.shift(), 'Sources: ' + r.legacy.commit);
  assert.equal(lines.shift(), 'reference: test/golden/typesol-0.51.0.json (linux-x64); this host: linux-x64');
  assert.equal(lines.pop(), "no difference: every program builds to the reference's bytes");
  assert.equal(lines.length, r.legacy.programs);
  for (const line of lines) assert.match(line, /^  same +[\w./-]+ \(\d+ bytes\)$/);
  return r;
}

export function releaseFiles(bytes, reports, version, commit, digest, markdown, html) {
  assert.equal(hash(bytes), digest);
  const r = validateReports(reports, version, commit, digest);
  const changes = changelog(markdown, version);
  const name = r.archive.file;
  const refs = JSON.parse(reports[1]).references;
  const updated = damm.every(pin => refs['test/programs/'+pin.file] === pin.hash);
  const files = new Map([
    [name, bytes], [name + '.sha256', Buffer.from(digest + '  ' + name + '\n')],
    ['TypeHelm.html', html], ['CHANGELOG.md', Buffer.from(changes + '\n')],
    ...reportNames.map((key, i) => [key, reports[i]])
  ]);
  const body = [
    ...(updated ? ['> [!WARNING]\n> **Meteora DAMM v1 compatibility**\n' +
      '> The migration tests passed with the original DAMM v1 program from slot ' + damm[0].slot + '. ' +
      'When we tested TypeHelm 0.61.0 with the newer mainnet program from slot 485053726, [six migration tests failed](https://github.com/MMO-Coin/TypeHelm/actions/runs/53286525257/job/165021194784) with error 6066. ' +
      'Check your migration against the deployed program before using it on mainnet.'] : []),
    changes,
    '## Installation',
    '    npm install --save-dev --save-exact typehelm@npm:@typehelm/cli@' + version + '\n    npx --no-install typehelm --version',
    '## Verification',
    'All ' + r.passed.toLocaleString('en-US') + ' tests passed across ' + r.files + ' files on Linux x64. None were skipped. ' +
      'All ' + r.v3.dockerMatched + ' SBPF v3 builds matched Docker and loaded in LiteSVM. ' +
      'The TypeSOL 0.51.0 comparison matched all ' + r.legacy.programs + ' programs.',
    ...(updated ? ['Tests used the Meteora DAMM v1 and v2 programs from mainnet slots ' +
      damm[0].slot + ' and ' + damm[1].slot + ', respectively. See manifest.json for both SHA-256 hashes.'] : []),
    'The npm archive matches the package rebuilt from commit ' + commit + '. ' +
      'Download TypeHelm.html to try the examples offline.',
    '[View on npm](https://www.npmjs.com/package/@typehelm/cli/v/' + version + ') · ' +
      '[Full changelog](https://github.com/MMO-Coin/TypeHelm/blob/v' + version + '/CHANGELOG.md)',
    'SHA-256 for ' + name + '\n\n    ' + digest
  ].join('\n\n');
  return {files, body};
}
