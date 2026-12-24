import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { checkFolder, collect, packages } from '../../scripts/release/files.mjs';
import { current, fill, folder, root } from './project.mjs';

const app = `Support-${current}-macos-aarch64.app.tar.gz`;

test('a release has one AppImage, one installer and two Mac files for each processor', () => {
  assert.deepEqual(packages('1.2.3'), [
    'Support-1.2.3-linux-aarch64.AppImage',
    'Support-1.2.3-linux-x86_64.AppImage',
    'Support-1.2.3-macos-aarch64.app.tar.gz',
    'Support-1.2.3-macos-aarch64.dmg',
    'Support-1.2.3-macos-x86_64.app.tar.gz',
    'Support-1.2.3-macos-x86_64.dmg',
    'Support-1.2.3-windows-arm64.exe',
    'Support-1.2.3-windows-x64.exe',
  ]);
});

test('a missing, an additional, a wrongly named and an empty file are refused', (t) => {
  const cases = [
    [(path) => rmSync(join(path, app)), new RegExp(`missing: ${app}`)],
    [(path) => writeFileSync(join(path, 'latest.json'), '{}'), /not part of a release: latest\.json/],
    [
      (path) => renameSync(join(path, app), join(path, `Support-${current}-macos-arm64.app.tar.gz`)),
      /missing: \S+macos-aarch64\.app\.tar\.gz\nnot part of a release: \S+macos-arm64\.app\.tar\.gz/,
    ],
    [(path) => writeFileSync(join(path, app), ''), /empty or not a file/],
  ];
  for (const [change, message] of cases) {
    const path = fill(folder(t));
    assert.doesNotThrow(() => checkFolder(path));
    change(path);
    assert.throws(() => checkFolder(path), message);
    // The workflow calls the same check through the command line.
    const result = spawnSync(process.execPath, [join(root, 'scripts/release.mjs'), 'collect', path], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});

test('collect writes a list that sha256sum accepts', (t) => {
  const path = fill(folder(t));
  collect(path);
  const list = readFileSync(join(path, 'SHA256SUMS'), 'utf8');
  assert.equal(list.match(/^[0-9a-f]{64} {2}Support-\S+$/gm).length, packages().length);
  const sums = spawnSync('shasum', ['-a', '256', '--check', '--strict', 'SHA256SUMS'], { cwd: path, encoding: 'utf8' });
  assert.equal(sums.status, 0, sums.stderr);
});

test('a signed release needs a proof for every file and for the list', (t) => {
  const path = fill(folder(t));
  collect(path);
  for (const name of [...packages(), 'SHA256SUMS']) writeFileSync(join(path, `${name}.sigstore.json`), '{}');
  assert.doesNotThrow(() => checkFolder(path, { signed: true }));
  rmSync(join(path, 'SHA256SUMS.sigstore.json'));
  assert.throws(() => checkFolder(path, { signed: true }), /missing: SHA256SUMS\.sigstore\.json/);
  writeFileSync(join(path, 'SHA256SUMS.sigstore.json'), '{}');
  writeFileSync(join(path, app), 'changed after the list was written');
  assert.throws(() => checkFolder(path, { signed: true }), /SHA256SUMS does not describe these files/);
});
