// Packs, signs and tries the Windows installer. The trial installs the app, so it runs only on GitHub.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import {
  APP,
  APP_ID,
  PROGRAM,
  capture,
  crossArguments,
  download,
  fileName,
  filesFolder,
  output,
  outputFolder,
  run,
  sleep,
  tauri,
  toolsFolder,
  version,
  withoutSecrets,
} from './project.mjs';
import { reportsVersion, staysOpen } from './start.mjs';

const NSIS = {
  url: 'https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip',
  sha256: 'ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8',
  name: 'nsis-3.13.zip',
};
// signtool.exe loads this library to sign with Azure Artifact Signing. Only a command that Tauri calls for each file
// also reaches the uninstaller, which exists only while makensis runs.
const AZURE = {
  url: 'https://api.nuget.org/v3-flatcontainer/microsoft.artifactsigning.client/1.0.151/microsoft.artifactsigning.client.1.0.151.nupkg',
  sha256: '35375a4bc4e1102da729fc3d8d9925f774c3baae6b8b7ff6398d948ca9ab0d8a',
  name: 'microsoft.artifactsigning.client.1.0.151.zip',
};
const TIMESTAMPS = 'http://timestamp.acs.microsoft.com';
/** The switches SoluxHub uses. An update adds /UPDATE. */
export const SWITCHES = ['/S', '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CURRENTUSER'];
const KEY = `HKCU\\Software\\SoluxHub\\Apps\\${APP_ID}`;

const setupPath = (target) => join(filesFolder, fileName(target, '.exe'));

async function unpacked(tool) {
  const archive = await download(tool);
  const folder = join(toolsFolder, tool.name.replace(/\.zip$/, ''));
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  // The tar of Git Bash comes first on PATH and cannot read a zip.
  run(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', archive, '-C', folder]);
  return folder;
}

function signtool() {
  const kits = join(process.env['ProgramFiles(x86)'], 'Windows Kits', '10', 'bin');
  const found = readdirSync(kits)
    .filter((name) => /^10\./.test(name) && existsSync(join(kits, name, 'x64', 'signtool.exe')))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!found.length) throw new Error('The Windows SDK with signtool.exe is missing.');
  return join(kits, found.at(-1), 'x64', 'signtool.exe');
}

/** The command that Tauri runs for the program, the uninstaller and the installer, in this order. */
export function signCommand({ tool, library, account }) {
  const args = ['sign', '/v', '/fd', 'SHA256', '/tr', TIMESTAMPS, '/td', 'SHA256', '/dlib', library, '/dmdf', account];
  return { cmd: tool, args: [...args, '%1'] };
}

async function azure(env) {
  const account = join(toolsFolder, 'azure-signing.json');
  const library = join(await unpacked(AZURE), 'bin', 'x64', 'Azure.CodeSigning.Dlib.dll');
  // Names no secret. The three secrets reach the library only through the environment.
  const content = {
    Endpoint: env.AZURE_SIGNING_ENDPOINT,
    CodeSigningAccountName: env.AZURE_SIGNING_ACCOUNT,
    CertificateProfileName: env.AZURE_SIGNING_PROFILE,
    ExcludeCredentials: [
      'ManagedIdentityCredential',
      'WorkloadIdentityCredential',
      'SharedTokenCacheCredential',
      'VisualStudioCredential',
      'VisualStudioCodeCredential',
      'AzureCliCredential',
      'AzurePowerShellCredential',
      'AzureDeveloperCliCredential',
      'InteractiveBrowserCredential',
    ],
  };
  writeFileSync(account, JSON.stringify(content));
  return signCommand({ tool: signtool(), library, account });
}

const AZURE_SECRETS = ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET'];

export async function pack(target, { plan = 'none', env = process.env } = {}) {
  const nsis = join(await unpacked(NSIS), 'nsis-3.13');
  const args = ['bundle', '--bundles', 'nsis', ...crossArguments(target)];
  const extra = { NSIS_PATH: nsis };
  if (plan === 'azure') {
    args.push('--config', JSON.stringify({ bundle: { windows: { signCommand: await azure(env) } } }));
    for (const name of AZURE_SECRETS) extra[name] = env[name];
  } else args.push('--no-sign');
  const folder = join(outputFolder(target), 'bundle', 'nsis');
  rmSync(folder, { recursive: true, force: true });
  tauri(args, extra);
  const made = readdirSync(folder).filter((name) => name.endsWith('.exe'));
  if (made.length !== 1) throw new Error(`One installer was expected, not ${made.length}.`);
  mkdirSync(filesFolder, { recursive: true });
  copyFileSync(join(folder, made[0]), setupPath(target));
  checkSignature(setupPath(target), plan);
}

/** Holds a file to the plan with the answer of Windows itself. */
function checkSignature(path, plan) {
  const script =
    '$s = Get-AuthenticodeSignature -LiteralPath $env:SIGNED_FILE; "$($s.Status) $($null -ne $s.TimeStamperCertificate)"';
  const env = { ...withoutSecrets(), SIGNED_FILE: path };
  const answer = output('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { env }).trim();
  const expected = plan === 'azure' ? 'Valid True' : 'NotSigned False';
  if (answer !== expected) throw new Error(`The signature of ${path} is "${answer}" instead of "${expected}".`);
  console.log(`${path}: ${answer}`);
}

function registered() {
  const values = {};
  for (const line of capture('reg', ['query', KEY]).stdout.split(/\r?\n/)) {
    const [, name, type, value] = /^\s+(\S+)\s+(REG_\w+)\s+(.*)$/.exec(line) ?? [];
    if (name) values[name] = { type, value };
  }
  return values;
}

const isRunning = () =>
  capture('tasklist', ['/FI', `IMAGENAME eq ${PROGRAM}.exe`, '/NH'])
    .stdout.toLowerCase()
    .includes(`${PROGRAM}.exe`);

function install(setup, extra) {
  // The time limit catches an installer that shows a window and waits for an answer.
  const { status } = capture(setup, [...SWITCHES, ...extra], { env: withoutSecrets(), timeout: 300_000 });
  if (status !== 0) throw new Error(`The installer ended with ${status} for ${[...SWITCHES, ...extra].join(' ')}.`);
  if (isRunning()) throw new Error('The installer started the app.');
  const { Version, Program } = registered();
  if (Version?.type !== 'REG_SZ' || Version.value !== version)
    throw new Error(`The registry names version ${Version?.value} (${Version?.type}).`);
  const folder = join(process.env.LOCALAPPDATA, APP);
  const program = join(folder, `${PROGRAM}.exe`);
  if (Program?.type !== 'REG_SZ' || Program.value.toLowerCase() !== program.toLowerCase())
    throw new Error(`The registry names the program ${Program?.value} (${Program?.type}) instead of ${program}.`);
  if (!folder.startsWith(process.env.LOCALAPPDATA + sep) || !existsSync(program))
    throw new Error(`${program} does not exist.`);
  return program;
}

async function startOnce(program) {
  reportsVersion(program, [], withoutSecrets());
  const { child, ended } = await staysOpen(program, withoutSecrets());
  capture('taskkill', ['/PID', String(child.pid), '/T', '/F']);
  await Promise.race([ended, sleep(20_000)]);
  for (let second = 0; second < 20 && isRunning(); second += 1) await sleep(1000);
  if (isRunning()) throw new Error(`${PROGRAM}.exe is still running.`);
}

/** Installs, updates and removes the finished installer like SoluxHub does. */
export async function trial(target, plan) {
  if (!process.env.GITHUB_ACTIONS)
    throw new Error('This installs the app for the current user, so it runs only on GitHub.');
  const setup = setupPath(target);
  if (!readFileSync(setup).includes('requestedExecutionLevel level="asInvoker"'))
    throw new Error('The installer asks for administrator rights.');
  checkSignature(setup, plan);
  for (const extra of [[], ['/UPDATE']]) {
    const program = install(setup, extra);
    checkSignature(program, plan);
    checkSignature(join(dirname(program), 'uninstall.exe'), plan);
    await startOnce(program);
    console.log(`Installed with ${[...SWITCHES, ...extra].join(' ')} and started.`);
  }
  const program = registered().Program.value;
  run(join(dirname(program), 'uninstall.exe'), ['/S'], { env: withoutSecrets() });
  // The uninstaller continues in a copy of itself after this process has ended.
  for (let second = 0; second < 90; second += 1) {
    if (!capture('reg', ['query', KEY]).ok && !existsSync(program)) return console.log('Uninstalled without a trace.');
    await sleep(1000);
  }
  throw new Error('The uninstaller left the app or its registry key behind.');
}
