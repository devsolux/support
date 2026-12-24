import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DISTRIBUTIONS, FALLBACK_HOOK, checkImage } from '../../scripts/release/linux.mjs';
import { SWITCHES, signCommand } from '../../scripts/release/windows.mjs';
import { hostTarget } from '../../scripts/release/project.mjs';
import { folder, standIns } from './project.mjs';

/** The smallest AppImage that the check can read: a header, program headers, section headers and their content. */
function appImage({ type = 2, machine = 183, header = 1, update = '', code = 'runtime' } = {}) {
  const contents = { '': '', '.text': code, '.upd_info': update.padEnd(16, '\0'), '.shstrtab': '' };
  const names = Object.keys(contents);
  contents['.shstrtab'] = names.map((name) => `${name}\0`).join('');
  const image = Buffer.alloc(1024);
  image.write('\x7fELF\x02\x01\x01\0AI', 'latin1');
  image[10] = type;
  image.writeUInt16LE(machine, 18);
  image.writeBigUInt64LE(64n, 32);
  image.writeBigUInt64LE(128n, 40);
  for (const [at, value] of [
    [54, 56],
    [56, 1],
    [58, 64],
    [60, names.length],
    [62, names.length - 1],
  ])
    image.writeUInt16LE(value, at);
  image.writeUInt32LE(header, 64);
  let offset = 512;
  names.forEach((name, index) => {
    const start = 128 + index * 64;
    image.writeUInt32LE(contents['.shstrtab'].indexOf(`${name}\0`), start);
    image.writeBigUInt64LE(BigInt(offset), start + 24);
    image.writeBigUInt64LE(BigInt(contents[name].length), start + 32);
    offset += image.write(contents[name], offset, 'latin1');
  });
  return image;
}

test('an AppImage has type 2, a static runtime, the right processor and no update information', () => {
  const runtime = appImage();
  assert.doesNotThrow(() => checkImage('linux-aarch64', appImage(), runtime));
  const cases = [
    [{ type: 1 }, /no AppImage of type 2/],
    [{ machine: 62 }, /not built for linux-aarch64/],
    [{ header: 3 }, /not static/],
    [{ update: 'zsync|https' }, /contains update information/],
    [{ code: 'another' }, /not contain the pinned runtime/],
  ];
  for (const [change, message] of cases)
    assert.throws(() => checkImage('linux-aarch64', appImage(change), runtime), message);
});

test('the AppImage starts on three distributions whose images are pinned', () => {
  assert.deepEqual(Object.keys(DISTRIBUTIONS), ['debian', 'fedora', 'rhel']);
  for (const file of Object.values(DISTRIBUTIONS)) assert.match(file, /^FROM \S+@sha256:[0-9a-f]{64}\n/);
});

test('Windows files are signed with SHA-256 and a timestamp, and the command names no secret', () => {
  const { cmd, args } = signCommand({ tool: 'signtool.exe', library: 'azure.dll', account: 'account.json' });
  assert.equal(cmd, 'signtool.exe');
  const line = args.join(' ');
  for (const part of ['/fd SHA256', '/tr http://timestamp.acs.microsoft.com /td SHA256', '/dlib azure.dll'])
    assert.ok(line.includes(part), part);
  assert.equal(args.at(-1), '%1');
});

test('the installer is tried with the switches of SoluxHub', () => {
  assert.deepEqual(SWITCHES, ['/S', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CURRENTUSER']);
});

test('each computer has one target of its own', () => {
  const cases = { 'darwin arm64': 'macos-aarch64', 'linux x64': 'linux-x86_64', 'win32 arm64': 'windows-arm64' };
  for (const [computer, target] of Object.entries(cases)) assert.equal(hostTarget(...computer.split(' ')), target);
  assert.throws(() => hostTarget('freebsd', 'x64'), /has no release/);
});

test('the AppImage uses its own copy only of a library that the system does not have', (t) => {
  const path = folder(t);
  const inside = join(path, 'usr/fallback');
  for (const name of ['libasound.so.2', 'libgmp.so.10']) mkdirSync(join(inside, name), { recursive: true });
  const paths = (known, before = '') => {
    const { env } = standIns(path, { ldconfig: `echo '${known}'` });
    const script = `set -e\nthis_dir='${path}'\n${FALLBACK_HOOK}printf %s "$LD_LIBRARY_PATH"`;
    const { status, stdout } = spawnSync('bash', ['-c', script], {
      env: { ...env, LD_LIBRARY_PATH: before },
      encoding: 'utf8',
    });
    assert.equal(status, 0);
    return stdout;
  };
  const sound = '\tlibasound.so.2 (libc6,AArch64) => /lib64/libasound.so.2';
  assert.equal(paths(sound), join(inside, 'libgmp.so.10'));
  assert.equal(paths(`${sound}\n\tlibgmp.so.10 (libc6,x86-64) => /lib64/libgmp.so.10`), '');
  // A 32-bit copy does not count, and a value that was set before stays first.
  assert.equal(
    paths('\tlibasound.so.2 (libc6) => /lib/libasound.so.2', '/before'),
    ['/before', join(inside, 'libasound.so.2'), join(inside, 'libgmp.so.10')].join(':'),
  );
});
