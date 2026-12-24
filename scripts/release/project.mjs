// What every release script knows about this project. docs/release.md explains the values.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const read = (path, folder = root) => readFileSync(join(folder, path), 'utf8');

export const APP = 'Support';
export const APP_ID = 'com.support.desktop';
export const PROGRAM = 'support';
export const REPOSITORY = 'devsolux/support';
/** SoluxHub refuses a Developer ID of any other team. */
export const TEAM = 'BJN7MCFNM8';
/** SoluxHub runs from this version of macOS on, so no app may need a newer one. */
export const NEWEST_MINIMUM_MACOS = '14.4';

/** The first ending is the package that SoluxHub installs. */
export const TARGETS = {
  'linux-x86_64': { triple: 'x86_64-unknown-linux-gnu', endings: ['.AppImage'] },
  'linux-aarch64': { triple: 'aarch64-unknown-linux-gnu', endings: ['.AppImage'] },
  'macos-aarch64': { triple: 'aarch64-apple-darwin', endings: ['.app.tar.gz', '.dmg'] },
  'macos-x86_64': { triple: 'x86_64-apple-darwin', endings: ['.app.tar.gz', '.dmg'] },
  'windows-x64': { triple: 'x86_64-pc-windows-msvc', endings: ['.exe'] },
  'windows-arm64': { triple: 'aarch64-pc-windows-msvc', endings: ['.exe'] },
};

export const version = JSON.parse(read('package.json')).version;
export const fileName = (target, ending, of = version) => `${APP}-${of}-${target}${ending}`;

/** The target of the computer that runs this script. */
export function hostTarget(platform = process.platform, arch = process.arch) {
  const os = { darwin: 'macos', linux: 'linux', win32: 'windows' }[platform];
  const names = os === 'windows' ? { x64: 'x64', arm64: 'arm64' } : { x64: 'x86_64', arm64: 'aarch64' };
  const target = `${os}-${names[arch]}`;
  if (!TARGETS[target]) throw new Error(`Support has no release for ${platform}/${arch}.`);
  return target;
}

const build = join(root, 'src-tauri/target');
/** Below target/, so Git, the linters and make clean already treat it as build output. */
export const filesFolder = join(build, 'release-files');
export const toolsFolder = join(build, 'release-tools');
/** Cargo adds the triple to the path only for another system than the own one. */
export const outputFolder = (target) =>
  target === hostTarget() ? join(build, 'release') : join(build, TARGETS[target].triple, 'release');
export const crossArguments = (target) => (target === hostTarget() ? [] : ['--target', TARGETS[target].triple]);

/** Runs a program and shows its output. The error leaves out the arguments, because they may be private. */
export function run(command, args, { env = process.env, cwd = root, input } = {}) {
  const { status, signal, error } = spawnSync(command, args, {
    cwd,
    env,
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'],
  });
  if (error || status !== 0)
    throw new Error(`${basename(command)} failed: ${error?.message ?? `exit code ${status ?? signal}`}.`);
}

/** Runs a program and returns what it wrote and how it ended. */
export function capture(command, args, { env = process.env, cwd = root, input, timeout } = {}) {
  const result = spawnSync(command, args, { cwd, env, input, timeout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error && result.error.code !== 'ETIMEDOUT')
    throw new Error(`${basename(command)} failed: ${result.error.message}.`);
  return { ok: result.status === 0, status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Like capture, for a program that has to succeed. */
export function output(command, args, options) {
  const result = capture(command, args, options);
  if (!result.ok)
    throw new Error(`${basename(command)} failed: ${(result.stderr || result.stdout).trim().slice(-2000)}`);
  return result.stdout;
}

/** The local Tauri command. It gets no secret unless the caller adds one. */
export function tauri(args, env = {}) {
  const program = join(root, 'node_modules/@tauri-apps/cli/tauri.js');
  run(process.execPath, [program, ...args], { env: { ...withoutSecrets(), CI: 'true', ...env } });
}

const SECRET = /^(?:APPLE|AZURE|COSIGN)_|^GH_TOKEN$|^GITHUB_TOKEN$|^ACTIONS_ID_TOKEN/;
export const withoutSecrets = (env = process.env) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET.test(name)));

/** Takes the secrets out of the environment of this process, so that no program it starts gets one by accident. */
export function takeSecrets() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (SECRET.test(name)) delete process.env[name];
  return env;
}

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function temporary(use) {
  const folder = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'support-release-'));
  const clean = () => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  try {
    const result = use(folder);
    if (typeof result?.then === 'function') return result.finally(clean);
    clean();
    return result;
  } catch (error) {
    clean();
    throw error;
  }
}

export const sleep = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));

/** Downloads a build tool once. A file with another checksum is never used. */
export async function download({ url, sha256: expected, name }) {
  const path = join(toolsFolder, name);
  if (existsSync(path) && sha256(readFileSync(path)) === expected) return path;
  console.log(`Downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  const data = Buffer.from(await response.arrayBuffer());
  if (sha256(data) !== expected) throw new Error(`${url} does not have the reviewed checksum.`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, { mode: 0o755 });
  return path;
}

/** Messages that GitHub shows on the page of the run. */
export const notice = (text) => console.log(`::notice::${text}`);
export const warning = (text) => console.log(`::warning::${text}`);

/** Compares two versions of three numbers. */
export function compareVersions(left, right) {
  const [a, b] = [left, right].map((text) => text.split('.').map(Number));
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
