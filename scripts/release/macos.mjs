// Signs, notarizes, packs and checks the Mac app. Nothing inside the app changes after its signature.
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  APP,
  APP_ID,
  NEWEST_MINIMUM_MACOS,
  PROGRAM,
  REPOSITORY,
  TEAM,
  capture,
  compareVersions,
  crossArguments,
  fileName,
  filesFolder,
  outputFolder,
  output,
  root,
  run,
  sleep,
  tauri,
  temporary,
  version,
  withoutSecrets,
} from './project.mjs';
import { STABLE } from './version.mjs';
import { STRENGTH } from './plan.mjs';
import { startAndQuit, reportsVersion } from './start.mjs';

const ARCHITECTURE = { 'macos-aarch64': 'arm64', 'macos-x86_64': 'x86_64' };
const BUNDLE = `${APP}.app`;
const MAIN = `Contents/MacOS/${PROGRAM}`;
/** Shorter than the job, which notarizes twice and compiles before that. */
const NOTARY_LIMIT = '30m';
/** The step that always runs deletes this folder, also after a failure. */
const keysFolder = () => join(process.env.RUNNER_TEMP || tmpdir(), 'support-release-keys');
const keychainPath = () => join(keysFolder(), 'signing.keychain-db');
const PROFILE = 'support-release';

export const appPath = (target) => join(outputFolder(target), 'bundle/macos', BUNDLE);

/** Lets Tauri assemble the app. The signature comes afterwards, so this needs no secret. */
export function bundle(target) {
  tauri(['bundle', '--bundles', 'app', '--no-sign', ...crossArguments(target)]);
}

/** Quotes a value for the commands that `security -i` reads. Arguments would be visible to every process. */
const quoted = (value) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

function security(commands) {
  const result = capture('security', ['-i'], { input: `${commands.join('\n')}\n` });
  // Interactive mode always ends with 0, so its error output decides.
  if (!result.ok || /^\S+: returned -?\d+/m.test(result.stderr) || /^security: /m.test(result.stderr))
    throw new Error(`The keychain refused the certificate: ${result.stderr.trim()}`);
}

const searchList = () =>
  output('security', ['list-keychains', '-d', 'user'])
    .split('\n')
    .map((line) => line.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);

/** Imports the certificate into a keychain of its own and returns its only Developer ID. */
function openKeychain(env) {
  rmSync(keysFolder(), { recursive: true, force: true });
  mkdirSync(keysFolder(), { recursive: true, mode: 0o700 });
  const keychain = keychainPath();
  const password = randomBytes(24).toString('hex');
  const certificate = join(keysFolder(), 'certificate.p12');
  const data = Buffer.from(env.APPLE_CERTIFICATE, 'base64');
  writeFileSync(certificate, data, { mode: 0o600 });
  try {
    security([
      `create-keychain -p ${quoted(password)} ${quoted(keychain)}`,
      `set-keychain-settings -u -t 7200 ${quoted(keychain)}`,
      `unlock-keychain -p ${quoted(password)} ${quoted(keychain)}`,
      `import ${quoted(certificate)} -k ${quoted(keychain)} -f pkcs12 -P ${quoted(env.APPLE_CERTIFICATE_PASSWORD)} -T /usr/bin/codesign`,
      `set-key-partition-list -S apple-tool:,apple:,codesign: -s -k ${quoted(password)} ${quoted(keychain)}`,
    ]);
  } finally {
    rmSync(certificate, { force: true });
  }
  run('security', ['list-keychains', '-d', 'user', '-s', keychain, ...searchList()]);
  const identities = output('security', ['find-identity', '-v', '-p', 'codesigning', keychain])
    .split('\n')
    .map((line) => /^\s*\d+\) ([0-9A-F]{40}) "(Developer ID Application: .+)"$/.exec(line))
    .filter(Boolean);
  if (identities.length !== 1)
    throw new Error(
      `The certificate has to contain one valid Developer ID Application identity, not ${identities.length}.`,
    );
  const [, identity, name] = identities[0];
  if (!name.endsWith(`(${TEAM})`)) throw new Error(`The certificate belongs to another team than ${TEAM}: ${name}`);
  return { keychain, identity };
}

/** Removes the keychain and every key file. Safe to call when nothing exists. */
export function forgetKeys() {
  if (existsSync(keychainPath())) {
    const others = searchList().filter((path) => !path.includes('support-release-keys'));
    capture('security', ['list-keychains', '-d', 'user', '-s', ...others]);
    capture('security', ['delete-keychain', keychainPath()]);
  }
  rmSync(keysFolder(), { recursive: true, force: true });
}

/** Hands the credentials to notarytool once and returns the arguments that use them. */
function notaryLogin(notary, keychain, env) {
  if (notary === 'api-key') {
    const key = join(keysFolder(), 'AuthKey.p8');
    writeFileSync(key, `${env.APPLE_API_PRIVATE_KEY.trim()}\n`, { mode: 0o600 });
    return ['--key', key, '--key-id', env.APPLE_API_KEY, '--issuer', env.APPLE_API_ISSUER];
  }
  // Without --password notarytool asks for it and reads the answer from stdin.
  const login = ['--apple-id', env.APPLE_ID, '--team-id', env.APPLE_TEAM_ID, '--keychain', keychain];
  const stored = capture('xcrun', ['notarytool', 'store-credentials', PROFILE, ...login], {
    input: `${env.APPLE_PASSWORD}\n`,
  });
  if (!stored.ok) throw new Error(`Apple refused the Apple ID: ${(stored.stderr || stored.stdout).trim().slice(-600)}`);
  return ['--keychain-profile', PROFILE, '--keychain', keychain];
}

function submit(path, login) {
  const args = ['notarytool', 'submit', path, ...login, '--wait', '--timeout', NOTARY_LIMIT, '--output-format', 'json'];
  const result = capture('xcrun', args);
  let answer = {};
  try {
    answer = JSON.parse(result.stdout);
  } catch {
    // An error before the upload is plain text, which the message below shows.
  }
  if (result.ok && answer.status === 'Accepted') return;
  if (answer.id) console.error(capture('xcrun', ['notarytool', 'log', answer.id, ...login]).stdout);
  const reason = answer.status ?? (result.stderr || result.stdout).trim().slice(-600);
  throw new Error(`Apple did not notarize ${relative(root, path)}: ${reason}`);
}

async function staple(path) {
  // The ticket sometimes reaches Apple's servers a moment after the answer.
  for (const wait of [5, 15, 30, 0]) {
    if (capture('xcrun', ['stapler', 'staple', path]).ok) return;
    await sleep(wait * 1000);
  }
  throw new Error(`Apple's ticket could not be attached to ${relative(root, path)}.`);
}

const isMachO = (path) => {
  const magic = readFileSync(path).subarray(0, 4).toString('hex');
  return ['cffaedfe', 'cefaedfe', 'cafebabe', 'cafebabf'].includes(magic);
};

function walk(folder, visit, prefix = '') {
  for (const name of readdirSync(join(folder, prefix))) {
    const path = join(prefix, name);
    const found = lstatSync(join(folder, path));
    visit(path, found);
    if (found.isDirectory()) walk(folder, visit, path);
  }
}

export function programs(app) {
  const found = [];
  walk(app, (path, entry) => {
    if (entry.isFile() && isMachO(join(app, path))) found.push(path);
  });
  return found;
}

/** Reads how a finished app is signed. */
export function strengthOf(app) {
  const { ok, stderr } = capture('codesign', ['--display', '--verbose=4', app]);
  if (!ok) return 'none';
  if (/^Signature=adhoc$/m.test(stderr)) return 'ad-hoc';
  if (!/^Authority=Developer ID Application: /m.test(stderr)) return 'none';
  return capture('xcrun', ['stapler', 'validate', app]).ok ? 'notarized' : 'developer-id';
}

/** Holds a finished app or image to the plan. The exit code of a build proves nothing about it. */
export function checkSignature(path, plan) {
  const isApp = path.endsWith('.app');
  run('codesign', ['--verify', ...(isApp ? ['--deep'] : []), '--strict', '--verbose=2', path]);
  const { stderr } = capture('codesign', ['--display', '--verbose=4', path]);
  const need = (pattern, what) => {
    if (!pattern.test(stderr)) throw new Error(`The signature of ${path} has no ${what}.\n${stderr}`);
  };
  if (isApp) need(new RegExp(`^Identifier=${APP_ID.replaceAll('.', '\\.')}$`, 'm'), `identifier ${APP_ID}`);
  if (plan === 'ad-hoc') return need(/^Signature=adhoc$/m, 'ad-hoc seal');
  need(/^Authority=Developer ID Application: /m, 'Developer ID');
  need(new RegExp(`^TeamIdentifier=${TEAM}$`, 'm'), `team ${TEAM}`);
  need(/^Timestamp=/m, 'timestamp');
  if (isApp) need(/^CodeDirectory .*flags=\S*\bruntime\b/m, 'hardened runtime');
  if (plan !== 'notarized') return undefined;
  run('xcrun', ['stapler', 'validate', path]);
  const type = isApp ? ['--type', 'execute'] : ['--type', 'open', '--context', 'context:primary-signature'];
  return run('spctl', ['--assess', ...type, '--verbose=2', path]);
}

/** Signs the app and makes both files of it. `plan` and `notary` come from the first job. */
export async function pack(target, { plan = 'ad-hoc', notary = '', env = process.env } = {}) {
  const app = appPath(target);
  const inside = programs(app);
  // Another program would need its own signature and identifier before the app gets its own.
  if (inside.join() !== MAIN) throw new Error(`Only ${MAIN} is expected in the app, not ${inside.join(', ')}.`);
  mkdirSync(filesFolder, { recursive: true });
  const archive = join(filesFolder, fileName(target, '.app.tar.gz'));
  const image = join(filesFolder, fileName(target, '.dmg'));
  try {
    const entitlements = ['--entitlements', join(root, 'src-tauri/entitlements.plist')];
    let sign = ['--sign', '-'];
    let runtime = [];
    let login;
    if (plan !== 'ad-hoc') {
      const { keychain, identity } = openKeychain(env);
      sign = ['--sign', identity, '--keychain', keychain, '--timestamp'];
      // Without a name an app with the hardened runtime may not start.
      runtime = ['--options', 'runtime'];
      if (plan === 'notarized') login = notaryLogin(notary, keychain, env);
    }
    run('codesign', ['--force', ...sign, ...runtime, '--identifier', APP_ID, ...entitlements, app]);
    if (login)
      await temporary(async (folder) => {
        const upload = join(folder, `${APP}.zip`);
        run('ditto', ['-c', '-k', '--keepParent', app, upload]);
        submit(upload, login);
        await staple(app);
      });
    checkSignature(app, plan);

    // Without this variable tar adds hidden ._ files, and SoluxHub refuses the package.
    const plain = { ...withoutSecrets(), COPYFILE_DISABLE: '1' };
    run('tar', ['-czf', archive, '-C', dirname(app), BUNDLE], { env: plain });
    await makeImage(app, image);
    run('codesign', ['--force', ...sign, image]);
    if (login) {
      submit(image, login);
      await staple(image);
    }
    checkSignature(image, plan);
  } finally {
    forgetKeys();
  }
  checkPackage(target, archive, plan);
  checkImage(target, image, plan);
}

const makeImage = (app, image) =>
  temporary(async (folder) => {
    run('ditto', [app, join(folder, BUNDLE)]);
    symlinkSync('/Applications', join(folder, 'Applications'));
    const args = ['create', '-quiet', '-ov', '-volname', APP, '-srcfolder', folder, '-fs', 'HFS+', '-format', 'UDZO'];
    // hdiutil reports a busy volume while the system still indexes the last one.
    for (const wait of [3, 6, 12, 0]) {
      if (capture('hdiutil', [...args, image]).ok) return;
      await sleep(wait * 1000);
    }
    throw new Error('hdiutil could not create the disk image.');
  });

/** Reads the entries of a .tar.gz as they are. The tar of macOS never shows ._ files, but SoluxHub sees and refuses them. */
export function entries(archive) {
  const data = gunzipSync(readFileSync(archive));
  const found = [];
  let extended = {};
  for (let next = 0; next + 512 <= data.length && data[next] !== 0;) {
    const at = next;
    const text = (start, length) => data.toString('utf8', at + start, at + start + length).split('\0', 1)[0];
    const type = text(156, 1) || '0';
    const size = Number(extended.size ?? parseInt(text(124, 12), 8));
    const body = data.subarray(at + 512, at + 512 + size);
    next = at + 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      // Each record is "<length> <key>=<value>\n". Only these three keys change what the next entry is.
      extended = {};
      for (let start = 0; start < body.length;) {
        const length = parseInt(body.toString('latin1', start, start + 20), 10);
        const [, key, value] = /^\d+ ([^=]+)=([\s\S]*)\n$/.exec(body.toString('utf8', start, start + length)) ?? [];
        if (['path', 'linkpath', 'size'].includes(key)) extended[key] = value;
        start += length;
      }
      continue;
    }
    const prefix = text(345, 155);
    const name = extended.path ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
    found.push({ name: name.replace(/\/$/, ''), type, size, link: extended.linkpath ?? text(157, 100) });
    extended = {};
  }
  return found;
}

const KINDS = { 0: 'file', 2: 'link', 5: 'folder' };

/** The rules of SoluxHub for the package itself. */
export function checkEntries(list, packed) {
  const spelled = new Map();
  let bytes = 0;
  for (const { name, type, size, link } of list) {
    if (name.split('/').some((part) => part.startsWith('._'))) throw new Error(`The package contains ${name}.`);
    if (name !== BUNDLE && !name.startsWith(`${BUNDLE}/`)) throw new Error(`${name} is not inside ${BUNDLE}.`);
    if (!KINDS[type]) throw new Error(`${name} is neither a folder, a file nor a link.`);
    if (KINDS[type] === 'link' && (isAbsolute(link) || !`${join(dirname(name), link)}/`.startsWith(`${BUNDLE}/`)))
      throw new Error(`${name} links to ${link}, outside the app.`);
    const other = spelled.get(name.toLowerCase());
    if (other !== undefined) throw new Error(`${other} and ${name} differ only in their case.`);
    spelled.set(name.toLowerCase(), name);
    bytes += size;
  }
  if (!list.length || list.length > 100_000)
    throw new Error(`The package has ${list.length} entries, not 1 to 100,000.`);
  const limit = Math.min(packed * 10, 2_000_000_000);
  if (bytes > limit) throw new Error(`The unpacked app has ${bytes} bytes, more than the limit of ${limit}.`);
}

/** Checks the package like SoluxHub, then the app that comes out of it. */
export function checkPackage(target, archive, plan) {
  checkEntries(entries(archive), statSync(archive).size);
  temporary((folder) => {
    run('tar', ['-xzf', archive, '-C', folder]);
    checkApp(target, join(folder, BUNDLE), plan);
  });
}

export function checkApp(target, app, plan) {
  const info = JSON.parse(output('plutil', ['-convert', 'json', '-o', '-', join(app, 'Contents/Info.plist')]));
  const expected = { CFBundleIdentifier: APP_ID, CFBundleShortVersionString: version, CFBundleExecutable: PROGRAM };
  for (const [key, value] of Object.entries(expected))
    if (info[key] !== value) throw new Error(`${key} is ${info[key]} instead of ${value}.`);
  const full = (text) => `${text}.0.0`.split('.').slice(0, 3).join('.');
  const minimum = info.LSMinimumSystemVersion;
  if (!minimum || compareVersions(full(minimum), full(NEWEST_MINIMUM_MACOS)) > 0)
    throw new Error(`LSMinimumSystemVersion is ${minimum}. It has to be set and at most ${NEWEST_MINIMUM_MACOS}.`);
  for (const program of programs(app)) {
    const found = output('lipo', ['-archs', join(app, program)]).trim();
    if (found !== ARCHITECTURE[target])
      throw new Error(`${program} is built for ${found}, not ${ARCHITECTURE[target]}.`);
  }
  checkSignature(app, plan);
}

/** Opens a disk image for a moment. */
function mounted(image, use) {
  return temporary((folder) => {
    const place = join(folder, 'image');
    mkdirSync(place);
    run('hdiutil', ['attach', '-quiet', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', place, image]);
    try {
      return use(place);
    } finally {
      if (!capture('hdiutil', ['detach', '-quiet', place]).ok) capture('hdiutil', ['detach', '-force', place]);
    }
  });
}

const checkImage = (target, image, plan) => mounted(image, (place) => checkApp(target, join(place, BUNDLE), plan));

/**
 * The preferences service of macOS writes into the real Library even with another home folder. This keeps the started
 * app away from it, from the real Library and from its keychains.
 */
const APART = `(version 1)
(allow default)
(deny file-write* (subpath (param "LIBRARY")))
(deny file-read-data (subpath (string-append (param "LIBRARY") "/Keychains")))
(deny mach-lookup (global-name "com.apple.cfprefsd.agent"))`;

/** Starts the unpacked copy with a home folder of its own, so no real data is touched. */
export function trial(target, plan) {
  const archive = join(filesFolder, fileName(target, '.app.tar.gz'));
  return temporary(async (folder) => {
    run('tar', ['-xzf', archive, '-C', folder]);
    const home = join(folder, 'home');
    mkdirSync(home);
    const program = join(folder, BUNDLE, MAIN);
    const env = { ...withoutSecrets(), HOME: home, CFFIXED_USER_HOME: home };
    reportsVersion(program, [], env);
    const library = join(homedir(), 'Library');
    await startAndQuit(program, env, { through: ['sandbox-exec', '-D', `LIBRARY=${library}`, '-p', APART] });
    checkApp(target, join(folder, BUNDLE), plan);
  });
}

const PACKAGE_NAMES = {
  'macos-aarch64': /[-_](?:aarch64|arm64)\.(?:app\.tar\.gz|dmg)$/,
  'macos-x86_64': /[-_](?:x86_64|x64|amd64)\.(?:app\.tar\.gz|dmg)$/,
};

/** The Mac app of the newest stable release that has one for this processor, also under an old name. */
export function newestApp(target, releases) {
  const stable = releases
    .filter(({ draft, prerelease, tag }) => !draft && !prerelease && tag.startsWith('v') && STABLE.test(tag.slice(1)))
    .sort((a, b) => compareVersions(b.tag.slice(1), a.tag.slice(1)));
  for (const { tag, names } of stable) {
    const fits = names.filter((name) => PACKAGE_NAMES[target].test(name)).sort();
    if (fits.length) return { tag, name: fits[0] };
  }
  return undefined;
}

/** Stops if the last release has a stronger signature, because SoluxHub would refuse the new one as an update. */
export function baseline(target, plan) {
  const repository = process.env.GITHUB_REPOSITORY || REPOSITORY;
  const filter = '[.[] | {tag: .tag_name, draft, prerelease, names: [.assets[].name]}]';
  const pages = output('gh', ['api', '--paginate', `repos/${repository}/releases?per_page=100`, '--jq', filter]);
  const releases = pages
    .split('\n')
    .filter(Boolean)
    .flatMap((page) => JSON.parse(page));
  const newest = newestApp(target, releases);
  if (!newest) return console.log('No earlier release has a Mac app, so there is nothing to compare.');
  return temporary((folder) => {
    const { tag, name } = newest;
    run('gh', ['release', 'download', tag, '--repo', repository, '--pattern', name, '--dir', folder]);
    const path = join(folder, name);
    const read = (place) =>
      strengthOf(
        join(
          place,
          readdirSync(place).find((entry) => entry.endsWith('.app')),
        ),
      );
    let before;
    if (name.endsWith('.dmg')) before = mounted(path, read);
    else {
      const unpacked = join(folder, 'unpacked');
      mkdirSync(unpacked);
      run('tar', ['-xzf', path, '-C', unpacked]);
      before = read(unpacked);
    }
    console.log(`${name} of ${tag}: ${before}. This release: ${plan}.`);
    if (STRENGTH.indexOf(plan) < STRENGTH.indexOf(before))
      throw new Error(
        `${tag} is ${before}, so this release must not be only ${plan}. SoluxHub would refuse the update.`,
      );
  });
}
