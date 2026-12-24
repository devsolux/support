// Signs and packs a small app with stand-ins for Apple's tools: no keychain, no certificate and no network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hostTarget } from '../../scripts/release/project.mjs';
import { checkEntries, entries, newestApp } from '../../scripts/release/macos.mjs';
import { folder, project } from './project.mjs';

const mac = { skip: process.platform !== 'darwin' && 'The app is packed only on macOS.' };
const target = process.platform === 'darwin' ? hostTarget() : '';
const secrets = {
  APPLE_CERTIFICATE: Buffer.from('synthetic certificate').toString('base64'),
  APPLE_CERTIFICATE_PASSWORD: 'certificate "password" \\ synthetic',
  APPLE_ID: 'synthetic-id@example.invalid',
  APPLE_PASSWORD: 'synthetic-app-password',
  APPLE_TEAM_ID: 'BJN7MCFNM8',
  APPLE_API_KEY: 'SYNTHKEY01',
  APPLE_API_ISSUER: 'synthetic-issuer',
  APPLE_API_PRIVATE_KEY: 'synthetic private key',
};
const PRIVATE = ['APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD', 'APPLE_PASSWORD', 'APPLE_API_PRIVATE_KEY'];
const pick = (...names) => Object.fromEntries(names.map((name) => [name, secrets[name]]));
const certificate = pick('APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD');
const IDENTITY = `  1) ${'A'.repeat(40)} "Developer ID Application: DevSolux (BJN7MCFNM8)"`;

const record = 'env >> "$HOME/environment"\n';
const programs = {
  // Remembers how the last file of each name was signed.
  codesign: `${record}name=$(basename "\${@: -1}")
case "$*" in
  *--verify*) exit 0 ;;
  *--display*)
    if [ -n "$OLD_SIGNATURE" ]; then printf '%b\\n' "$OLD_SIGNATURE" >&2; exit 0; fi
    cat "$HOME/signed-$name" >&2 ;;
  *"--sign - "*) printf 'Identifier=com.support.desktop\\nSignature=adhoc\\n' > "$HOME/signed-$name" ;;
  *)
    flags=0x0
    case "$*" in *"--options runtime"*) flags='0x10000(runtime)' ;; esac
    printf 'Identifier=com.support.desktop\\nCodeDirectory v=20500 flags=%s\\nAuthority=Developer ID Application: DevSolux\\n%s\\nTeamIdentifier=BJN7MCFNM8\\n' "$flags" "\${TIMESTAMP-Timestamp=now}" > "$HOME/signed-$name" ;;
esac`,
  security: `${record}case "$1" in
  -i)
    input=$(cat); echo "$input" >> "$HOME/keychain-input"
    touch "$RUNNER_TEMP/support-release-keys/signing.keychain-db"
    if [ -n "$WRONG_PASSWORD" ]; then echo 'security: SecKeychainItemImport: MAC verification failed' >&2; fi ;;
  list-keychains) if [ "$#" = 3 ]; then echo '    "/synthetic/login.keychain-db"'; fi ;;
  find-identity) printf '%b\\n' "$IDENTITIES" ;;
  delete-keychain) rm -f "$2" ;;
esac`,
  xcrun: `${record}case "$*" in
  *store-credentials*) cat >> "$HOME/notary-input"; if [ -n "$REFUSED_LOGIN" ]; then echo 'HTTP status code: 401' >&2; exit 69; fi ;;
  *"notarytool submit"*) echo "{\\"id\\":\\"synthetic-id\\",\\"status\\":\\"\${NOTARY:-Accepted}\\"}" ;;
  *"notarytool log"*) echo 'synthetic log: the binary is not signed' ;;
  *"stapler validate"*) test -z "$NO_TICKET" ;;
esac`,
  spctl: record,
  lipo: process.arch === 'arm64' ? 'echo arm64' : 'echo x86_64',
  hdiutil: `case "$1" in
  create) while [ "$1" != -srcfolder ]; do shift; done; source=$2; tar -cf "\${@: -1}" -C "$source" . ;;
  attach) while [ "$1" != -mountpoint ]; do shift; done; tar -xf "$3" -C "$2" ;;
esac`,
  gh: `case "$1" in
  api) printf '%s\\n' "$RELEASES" ;;
  release) while [ "$1" != --pattern ]; do shift; done; tar -czf "$4/$2" -C "$HOME/src-tauri/target/release/bundle/macos" Support.app ;;
esac`,
};

function app(t) {
  const f = project(t, { programs });
  const contents = join(f.path, 'src-tauri/target/release/bundle/macos/Support.app/Contents');
  mkdirSync(join(contents, 'MacOS'), { recursive: true });
  mkdirSync(join(contents, 'Resources'));
  writeFileSync(join(contents, 'MacOS/support'), Buffer.concat([Buffer.from('cffaedfe', 'hex'), randomBytes(9000)]));
  const values = {
    CFBundleIdentifier: 'com.support.desktop',
    CFBundleShortVersionString: f.version,
    CFBundleExecutable: 'support',
    LSMinimumSystemVersion: '13.0',
  };
  const info = (change = {}) =>
    writeFileSync(
      join(contents, 'Info.plist'),
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${Object.entries({ ...values, ...change })
        .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
        .join('')}</dict></plist>\n`,
    );
  info();
  const pack = (plan, notary, env = {}) =>
    f.release(['pack', target], { MACOS_PLAN: plan, MACOS_NOTARY: notary, IDENTITIES: IDENTITY, ...env });
  const files = () =>
    ['.app.tar.gz', '.dmg'].map((ending) => `src-tauri/target/release-files/Support-${f.version}-${target}${ending}`);
  // A secret in an argument is visible to every process, and one in the environment reaches programs without need.
  const clean = () => {
    for (const name of PRIVATE)
      for (const place of [f.calls(), f.written('environment')])
        assert.ok(!place.includes(secrets[name]), `${name} reached an argument or a program.`);
    assert.ok(!existsSync(join(f.path, 'support-release-keys')), 'The key folder still exists.');
  };
  return { ...f, contents, info, pack, files, clean };
}

test('without a certificate both files get an ad-hoc signature without runtime and timestamp', mac, (t) => {
  const f = app(t);
  const result = f.pack('ad-hoc', '');
  assert.equal(result.status, 0, result.stderr);
  for (const file of f.files()) assert.ok(existsSync(join(f.path, file)), file);
  const signed = f
    .calls()
    .split('\n')
    .filter((line) => line.includes('--sign '));
  assert.equal(signed.length, 2);
  for (const line of signed) assert.doesNotMatch(line, /--deep|--options|--timestamp/);
  assert.doesNotMatch(f.calls(), /notarytool|^security -i/m);
  f.clean();
});

test('a certificate alone signs with runtime and timestamp and does not notarize', mac, (t) => {
  const f = app(t);
  const result = f.pack('developer-id', '', certificate);
  assert.equal(result.status, 0, result.stderr);
  const [first] = f
    .calls()
    .split('\n')
    .filter((line) => line.includes('--sign '));
  assert.match(
    first,
    new RegExp(`--sign ${'A'.repeat(40)} .*--timestamp --options runtime --identifier com\\.support\\.desktop`),
  );
  assert.doesNotMatch(first, /--deep/);
  assert.doesNotMatch(f.calls(), /notarytool|stapler/);
  assert.match(f.calls(), /^security delete-keychain/m);
  assert.ok(f.written('keychain-input').includes('-P "certificate \\"password\\" \\\\ synthetic"'));
  f.clean();
});

test('with an Apple ID or an API key the app and the image are notarized and stapled', mac, (t) => {
  for (const [notary, credentials] of [
    ['apple-id', pick('APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID')],
    ['api-key', pick('APPLE_API_KEY', 'APPLE_API_ISSUER', 'APPLE_API_PRIVATE_KEY')],
  ]) {
    const f = app(t);
    const result = f.pack('notarized', notary, { ...certificate, ...credentials });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.calls().match(/notarytool submit .*--wait --timeout 30m/g).length, 2);
    assert.equal(f.calls().match(/stapler staple/g).length, 2);
    // The archive is made after the ticket is attached to the app.
    assert.match(f.calls(), /stapler staple \S.*Support\.app[\s\S]*hdiutil create[\s\S]*stapler staple .*\.dmg/);
    assert.equal(f.written('notary-input').trim(), notary === 'apple-id' ? secrets.APPLE_PASSWORD : '');
    f.clean();
  }
});

test('a secret that does not work stops and never falls back to a weaker signature', mac, (t) => {
  const login = pick('APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID');
  const cases = [
    [{ WRONG_PASSWORD: '1' }, /refused the certificate: .*MAC verification failed/],
    [{ IDENTITIES: '     0 valid identities found' }, /one valid Developer ID Application identity, not 0/],
    [{ IDENTITIES: `${IDENTITY}\\n${IDENTITY.replace('1)', '2)')}` }, /identity, not 2/],
    [{ IDENTITIES: IDENTITY.replace('BJN7MCFNM8', 'OTHERTEAM1') }, /belongs to another team/],
    [{ REFUSED_LOGIN: '1' }, /Apple refused the Apple ID: .*401/],
    [{ NOTARY: 'Invalid' }, /synthetic log: the binary is not signed[\s\S]*Apple did not notarize .*: Invalid/],
    [{ NO_TICKET: '1' }, /xcrun failed/],
    [{ TIMESTAMP: '' }, /has no timestamp/],
  ];
  for (const [env, message] of cases) {
    const f = app(t);
    const result = f.pack('notarized', 'apple-id', { ...certificate, ...login, ...env });
    assert.equal(result.status, 1, JSON.stringify(env));
    assert.match(result.stderr, message);
    assert.doesNotMatch(f.calls(), /--sign - /);
    f.clean();
  }
});

test('an app that SoluxHub would refuse stops', mac, (t) => {
  const cases = [
    [{ CFBundleIdentifier: 'com.other' }, /CFBundleIdentifier is com\.other/],
    [{ CFBundleShortVersionString: '9.8.6' }, /CFBundleShortVersionString is 9\.8\.6/],
    [{ LSMinimumSystemVersion: '15.0' }, /LSMinimumSystemVersion is 15\.0/],
  ];
  for (const [change, message] of cases) {
    const f = app(t);
    f.info(change);
    const result = f.pack('ad-hoc', '');
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
  const resources = [
    [(path) => writeFileSync(join(path, 'zeros'), Buffer.alloc(5_000_000)), /more than the limit/],
    [(path) => symlinkSync('/etc/hosts', join(path, 'link')), /links to \/etc\/hosts, outside the app/],
    [(path) => symlinkSync('../../../outside', join(path, 'link')), /outside the app/],
  ];
  for (const [change, message] of resources) {
    const f = app(t);
    change(join(f.contents, 'Resources'));
    assert.match(f.pack('ad-hoc', '').stderr, message);
  }
  const f = app(t);
  writeFileSync(join(f.contents, 'Resources/helper'), Buffer.from('cffaedfe00', 'hex'));
  assert.match(f.pack('ad-hoc', '').stderr, /Only Contents\/MacOS\/support is expected/);
});

test('hidden ._ files, a second entry at the top and names that differ only in case are found', mac, (t) => {
  const path = folder(t);
  const long = `Contents/Resources/${'long-name/'.repeat(15)}`;
  mkdirSync(join(path, 'Support.app', long), { recursive: true });
  writeFileSync(join(path, 'Support.app', long, 'file'), 'content');
  symlinkSync('file', join(path, 'Support.app', long, 'link'));
  const pack = (env, ...names) => {
    const archive = join(path, 'app.tar.gz');
    const result = spawnSync('tar', ['-czf', archive, '-C', path, ...names], { env: { ...process.env, ...env } });
    assert.equal(result.status, 0);
    return entries(archive);
  };
  const plain = pack({ COPYFILE_DISABLE: '1' }, 'Support.app');
  assert.ok(plain.some(({ name, size }) => name === `Support.app/${long}file` && size === 7));
  assert.ok(plain.some(({ name, link }) => name === `Support.app/${long}link` && link === 'file'));
  assert.doesNotThrow(() => checkEntries(plain, 10_000));

  spawnSync('xattr', ['-w', 'com.example.synthetic', '1', join(path, 'Support.app/Contents')]);
  assert.throws(() => checkEntries(pack({}, 'Support.app'), 10_000), /contains (?:.*\/)?\._/);
  assert.doesNotThrow(() => checkEntries(pack({ COPYFILE_DISABLE: '1' }, 'Support.app'), 10_000));

  writeFileSync(join(path, 'second'), '');
  assert.throws(
    () => checkEntries(pack({ COPYFILE_DISABLE: '1' }, 'Support.app', 'second'), 10_000),
    /second is not inside/,
  );
  const twice = ['Support.app', 'Support.app/a', 'Support.app/A'].map((name) => ({
    name,
    type: '5',
    size: 0,
    link: '',
  }));
  assert.throws(() => checkEntries(twice, 10_000), /differ only in their case/);
});

test('a signature must not get weaker than in the last release', mac, (t) => {
  const arch = target.replace('macos-', '');
  const RELEASES = JSON.stringify([
    { tag: 'v1.0.0', draft: false, prerelease: false, names: [`Support_1.0.0_${arch}.app.tar.gz`] },
  ]);
  const developer = 'Authority=Developer ID Application: DevSolux';
  const cases = [
    ['notarized', { OLD_SIGNATURE: developer }, 0],
    ['developer-id', { OLD_SIGNATURE: developer }, 1],
    ['developer-id', { OLD_SIGNATURE: developer, NO_TICKET: '1' }, 0],
    ['ad-hoc', { OLD_SIGNATURE: developer, NO_TICKET: '1' }, 1],
    ['ad-hoc', { OLD_SIGNATURE: 'Signature=adhoc' }, 0],
  ];
  const f = app(t);
  for (const [MACOS_PLAN, env, status] of cases) {
    const result = f.release(['baseline', target], { MACOS_PLAN, RELEASES, ...env });
    assert.equal(result.status, status, `${MACOS_PLAN} ${JSON.stringify(env)} ${result.stderr}`);
    if (status) assert.match(result.stderr, /SoluxHub would refuse the update/);
  }
  assert.match(f.release(['baseline', target], { RELEASES: '[]' }).stdout, /nothing to compare/);
});

test('the last release is found by version, also under an old file name', () => {
  const release = (tag, names, more) => ({ tag, names, draft: false, prerelease: false, ...more });
  const releases = [
    release('v1.0.0', [
      'Support_1.0.0_aarch64.dmg',
      'Support_1.0.0_x64.dmg',
      'Support_1.0.0_aarch64.dmg.sigstore.json',
    ]),
    release('v1.10.0', ['Support-1.10.0-macos-aarch64.dmg', 'Support-1.10.0-macos-aarch64.app.tar.gz']),
    release('v1.9.0', ['Support-1.9.0-macos-x86_64.app.tar.gz']),
    release('v2.0.0', ['Support-2.0.0-macos-aarch64.dmg'], { draft: true }),
    release('v3.0.0', ['Support-3.0.0-macos-aarch64.dmg'], { prerelease: true }),
  ];
  assert.deepEqual(newestApp('macos-aarch64', releases), {
    tag: 'v1.10.0',
    name: 'Support-1.10.0-macos-aarch64.app.tar.gz',
  });
  assert.equal(newestApp('macos-x86_64', releases).tag, 'v1.9.0');
  assert.equal(newestApp('macos-x86_64', releases.slice(0, 2)).name, 'Support_1.0.0_x64.dmg');
  assert.equal(newestApp('macos-aarch64', []), undefined);
});

test('the keys are always deleted by a step of their own', mac, (t) => {
  const f = app(t);
  mkdirSync(join(f.path, 'support-release-keys'));
  writeFileSync(join(f.path, 'support-release-keys/signing.keychain-db'), '');
  assert.equal(f.release(['forget-keys']).status, 0);
  assert.ok(!existsSync(join(f.path, 'support-release-keys')));
  assert.match(f.calls(), /^security delete-keychain/m);
  assert.equal(f.release(['forget-keys']).status, 0);
  assert.equal(readFileSync(join(f.path, 'calls'), 'utf8').match(/delete-keychain/g).length, 1);
});
