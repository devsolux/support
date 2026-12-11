import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { checkNodeVersion } from './check-node.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const windows = process.platform === 'win32';
const rustPin = readFileSync(join(root, 'rust-toolchain.toml'), 'utf8').match(/channel\s*=\s*"([^"]+)"/)[1];
const manifest = ['--manifest-path', 'src-tauri/Cargo.toml'];
const generated = [
  'node_modules',
  'dist',
  'src-tauri/target',
  'src-tauri/gen',
  'test-results',
  'playwright-report',
  'dependency-candidates',
];
const reviewed = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
];
const localTools = {
  gitleaks: 'brew install gitleaks',
  trivy: 'brew install trivy',
  actionlint: 'brew install actionlint',
  zizmor: 'brew install zizmor',
  'cargo-audit': 'cargo install cargo-audit --locked',
  docker: 'install Docker Desktop and start it',
  'pre-commit': 'brew install pre-commit',
};

function probe(command, args, env = process.env) {
  return spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: 15_000, shell: windows, env });
}

function hasRustPin(tool) {
  const result = probe(tool, ['--version']);
  return result.status === 0 && result.stdout.startsWith(`${tool} ${rustPin} `);
}

// A Homebrew Cargo can come first on PATH, and it ignores rust-toolchain.toml. Every command
// started here inherits this PATH, so the pinned toolchain wins without editing a shell profile.
function preferRustPin() {
  if (['rustc', 'cargo'].every(hasRustPin)) return;
  // Auto-install stays off so that make doctor remains read only.
  const located = probe('rustup', ['which', 'cargo', '--toolchain', rustPin], {
    ...process.env,
    RUSTUP_AUTO_INSTALL: '0',
  });
  if (located.status !== 0) return;
  process.env.PATH = `${dirname(located.stdout.trim())}${delimiter}${process.env.PATH}`;
  console.log(`Using the pinned Rust ${rustPin} from rustup ahead of the cargo on PATH.`);
}

export async function run(command, args, environment = {}, cwd = root) {
  console.log(`> ${command} ${args.join(' ')}`);
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: 'inherit',
      shell: windows,
      detached: !windows,
      env: { ...process.env, ...environment },
    });
    let interrupted = false;
    const signalGroup = (signal) => {
      if (!child.pid) return;
      if (windows) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else {
        try {
          process.kill(-child.pid, signal);
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
    };
    const interrupt = () => {
      interrupted = true;
      signalGroup('SIGINT');
    };
    const terminate = () => {
      interrupted = true;
      signalGroup('SIGTERM');
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    const cleanup = () => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    };
    child.once('error', (error) => {
      cleanup();
      reject(error);
    });
    child.once('exit', (code, signal) => {
      cleanup();
      // A failed runner must not leave its frontend hook or native child alive.
      signalGroup('SIGTERM');
      if (code === 0 && !interrupted) resolve();
      else reject(new Error(`${command} exited ${code ?? signal}${interrupted ? ' (interrupted)' : ''}`));
    });
  });
}

function versions(native = true) {
  checkNodeVersion();
  const expected = pkg.packageManager.split('@')[1];
  const pnpm = probe('pnpm', ['--version']);
  if (pnpm.status !== 0 || pnpm.stdout.trim() !== expected)
    throw new Error(`Install pnpm ${expected}: npm install --global pnpm@${expected}. Corepack is optional.`);
  if (native) {
    preferRustPin();
    if (!['rustc', 'cargo'].every(hasRustPin))
      throw new Error(
        `Use Rust ${rustPin} (including cargo). Install with rustup toolchain install ${rustPin} --profile minimal --component rustfmt --component clippy.`,
      );
  }
}

function locks() {
  for (const file of ['pnpm-lock.yaml', 'src-tauri/Cargo.lock']) {
    if (!existsSync(join(root, file)))
      throw new Error(`Missing ${file}. Restore the reviewed lockfile; setup never generates locks.`);
  }
}

async function prepare(native = true) {
  versions(native);
  locks();
  const hash = createHash('sha256');
  for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc'])
    hash.update(readFileSync(join(root, path)));
  hash.update(`${process.versions.node}:${process.platform}:${process.arch}`);
  const fingerprint = hash.digest('hex');
  const stamp = join(root, 'node_modules/.support-dependencies');
  const bins = ['vite', 'tauri', 'vue-tsc', 'eslint', 'prettier', 'vitest', 'playwright'];
  if (
    existsSync(stamp) &&
    readFileSync(stamp, 'utf8') === fingerprint &&
    bins.every((bin) => existsSync(join(root, `node_modules/.bin/${bin}${windows ? '.cmd' : ''}`)))
  )
    return;
  await run('pnpm', ['install', '--frozen-lockfile'], { CI: 'true' });
  if (!bins.every((bin) => existsSync(join(root, `node_modules/.bin/${bin}${windows ? '.cmd' : ''}`)))) {
    throw new Error(
      'Dependency installation did not produce the required executables. No preparation stamp was saved.',
    );
  }
  writeFileSync(stamp, fingerprint);
}

async function portAvailable() {
  for (const host of ['127.0.0.1', '::1']) {
    await new Promise((resolve, reject) => {
      const server = createServer();
      server.once('error', (error) => {
        if (host === '::1' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) resolve();
        else
          reject(
            new Error(
              `Port 1420 is unavailable on ${host} (${error.code}). Stop its owner or use another workstation session; Support will not reuse or kill it.`,
            ),
          );
      });
      server.listen({ host, port: 1420, ipv6Only: true }, () =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    });
  }
}

async function doctor() {
  console.log(`Support workstation: ${process.platform}/${process.arch}`);
  let failed = false;
  try {
    versions();
  } catch (error) {
    console.error(error.message);
    failed = true;
  }
  const check = (tool, args, remedy) => {
    const result = probe(tool, args);
    if (result.status !== 0) {
      console.error(`Missing ${tool}: ${remedy}`);
      failed = true;
      return '';
    }
    console.log(`${tool}: ${(result.stdout || result.stderr).trim().split('\n')[0]}`);
    return result.stdout.trim();
  };
  check('cmake', ['--version'], 'Install CMake from cmake.org (macOS: brew install cmake).');
  check(
    'clang',
    ['--version'],
    'Install LLVM/Clang and libclang; set LIBCLANG_PATH when outside the system library search path.',
  );
  check('cargo', ['fmt', '--version'], `rustup component add rustfmt --toolchain ${rustPin}`);
  check('cargo', ['clippy', '--version'], `rustup component add clippy --toolchain ${rustPin}`);
  if (process.platform === 'darwin') {
    check('xcode-select', ['-p'], 'Install Xcode command-line tools: xcode-select --install.');
    const clang = check('xcrun', ['--find', 'clang'], 'Select an installed Xcode toolchain.');
    if (clang && !existsSync(join(dirname(clang), '../lib/libclang.dylib')) && !process.env.LIBCLANG_PATH) {
      console.error('libclang.dylib unavailable. Install Xcode or LLVM and set LIBCLANG_PATH.');
      failed = true;
    }
    console.log(
      'Runtime: open from a logged-in macOS desktop with an unlocked login keychain. Microphone permission is needed only for dictation.',
    );
  } else if (windows) {
    check(
      'where',
      ['cl.exe'],
      'Use an x64 Native Tools Command Prompt with MSVC Desktop development with C++, then Git Bash + GNU Make (see README).',
    );
    if (!process.env.LIBCLANG_PATH || !existsSync(join(process.env.LIBCLANG_PATH, 'libclang.dll'))) {
      console.error('Set LIBCLANG_PATH to the LLVM bin directory containing libclang.dll.');
      failed = true;
    }
    console.log(
      'Runtime: WebView2 and an interactive Windows desktop are required. A WSL build is not native Windows validation.',
    );
  } else if (process.platform === 'linux') {
    check('cc', ['--version'], 'Install build-essential (Debian/Ubuntu).');
    check(
      'pkg-config',
      ['--exists', 'webkit2gtk-4.1', 'gtk+-3.0', 'alsa', 'dbus-1', 'openssl', 'ayatana-appindicator3-0.1'],
      'Install libwebkit2gtk-4.1-dev libgtk-3-dev libasound2-dev libdbus-1-dev libssl-dev libayatana-appindicator3-dev pkg-config.',
    );
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
      console.warn('Runtime warning: no display session. Start from a desktop terminal (Xvfb is only for UI tests).');
    const service = probe('dbus-send', [
      '--session',
      '--print-reply',
      '--dest=org.freedesktop.DBus',
      '/org/freedesktop/DBus',
      'org.freedesktop.DBus.NameHasOwner',
      'string:org.freedesktop.secrets',
    ]);
    if (service.status !== 0 || !service.stdout.includes('boolean true'))
      console.warn(
        'Runtime warning: Secret Service is unavailable. Start/unlock GNOME Keyring or another org.freedesktop.secrets provider in your D-Bus session; storage will fail closed.',
      );
    const libraries = probe('ldconfig', ['-p']);
    if (!process.env.LIBCLANG_PATH && !/libclang(?:-\d+)?\.so/.test(libraries.stdout ?? '')) {
      console.error('Install libclang-dev or set LIBCLANG_PATH to its library directory.');
      failed = true;
    }
  } else {
    console.error('Unsupported desktop platform.');
    failed = true;
  }
  console.log(
    'Optional capabilities: speech needs imported model weights; cloud AI and SMTP need separately configured accounts. None is required to write notes.',
  );
  // Scanners are not build prerequisites, so a missing one is reported without failing.
  for (const [tool, remedy] of Object.entries(localTools)) {
    const result = probe(tool, ['--version']);
    if (result.status === 0) console.log(`${tool}: ${(result.stdout || result.stderr).trim().split('\n')[0]}`);
    else console.warn(`Local CI tool ${tool} is missing: ${remedy}`);
  }
  if (failed) throw new Error('Doctor found missing or mismatched build prerequisites.');
}

function requireTool(tool) {
  if (probe(tool, ['--version']).status !== 0) throw new Error(`Missing ${tool}: ${localTools[tool]}.`);
}

const trivy = (scanners, ...options) =>
  run('trivy', ['fs', '--quiet', '--scanners', scanners, '--skip-dirs', generated.join(','), ...options, '.']);

async function lintWorkflows() {
  const directory = join(root, '.github/workflows');
  const files = existsSync(directory) ? readdirSync(directory).filter((name) => /\.ya?ml$/.test(name)) : [];
  if (!files.length) {
    console.log('No GitHub workflows to lint.');
    return;
  }
  requireTool('actionlint');
  requireTool('zizmor');
  await run('actionlint', []);
  await run('zizmor', ['--no-progress', '.github/workflows']);
}

async function security() {
  requireTool('gitleaks');
  requireTool('trivy');
  // Every commit, like gitleaks detect. The pre-commit hook covers staged changes before they become one.
  await run('gitleaks', ['git', '--redact', '--no-banner', '--verbose', '.']);
  // Trivy skips pnpm development dependencies, so this gates what ships. Development tooling, unfixed
  // advisories, and lower severities belong to make audit; they would otherwise block every push.
  await trivy('vuln,secret,misconfig', '--severity', 'HIGH,CRITICAL', '--ignore-unfixed', '--exit-code', '1');
  await lintWorkflows();
}

async function audit() {
  const failed = [];
  const step = async (label, action) => {
    try {
      await action();
    } catch (error) {
      console.error(error.message);
      failed.push(label);
    }
  };
  await step('security', security);
  await step('trivy', () => trivy('vuln'));
  await step('pnpm audit', () => run('pnpm', ['audit']));
  await step('cargo audit', () => {
    requireTool('cargo-audit');
    return run('cargo', ['audit', '--file', 'src-tauri/Cargo.lock']);
  });
  if (failed.length) throw new Error(`Audit needs review: ${failed.join(', ')}.`);
}

const fingerprints = () =>
  reviewed.map((path) =>
    createHash('sha256')
      .update(existsSync(join(root, path)) ? readFileSync(join(root, path)) : '')
      .digest('hex'),
  );

const pnpm = (...args) => run('pnpm', args);
const cargo = (command, ...args) => run('cargo', [command, ...manifest, ...args]);
async function gate(task) {
  switch (task) {
    case 'check':
      await pnpm('check:locked');
      await pnpm('check');
      await pnpm('typecheck');
      await cargo('check', '--workspace', '--all-targets', '--locked');
      break;
    case 'lint':
      await pnpm('lint');
      await cargo('clippy', '--workspace', '--all-targets', '--locked', '--', '-D', 'warnings');
      break;
    case 'format':
      await pnpm('format');
      await cargo('fmt', '--all');
      break;
    case 'format-check':
      await pnpm('format:check');
      await cargo('fmt', '--all', '--', '--check');
      break;
    case 'test':
      await pnpm('test:unit');
      await cargo('test', '--workspace', '--locked', '--', '--skip', 'telephony::');
      break;
    case 'test-sip':
      await cargo('test', '--workspace', '--locked', 'telephony::');
      break;
    case 'test-ui':
      await pnpm('test:ui');
      break;
    case 'build':
      await pnpm('desktop:build');
      break;
    case 'package':
      await pnpm('desktop:package');
      break;
    default:
      throw new Error(`Unknown task: ${task}`);
  }
}

// Browsers must match the locked Playwright, which the caret range in package.json does not name.
// This runs before node_modules exists, so it reads the lock without the yaml package.
function lockedPlaywright() {
  const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
  const version = /'@playwright\/test':\s+specifier: \S+\s+version: (\d+\.\d+\.\d+)/.exec(lock)?.[1];
  if (!version) throw new Error('pnpm-lock.yaml does not lock @playwright/test.');
  return version;
}

async function linuxCi(platform) {
  requireTool('docker');
  const arch = (platform || `linux/${process.arch === 'x64' ? 'amd64' : process.arch}`).replace(/^linux\//, '');
  if (!['arm64', 'amd64'].includes(arch)) throw new Error(`Use linux/arm64 or linux/amd64, not ${platform}.`);
  const image = `support-ci-linux:${arch}`;
  const pins = {
    NODE_VERSION: readFileSync(join(root, '.node-version'), 'utf8').trim(),
    PNPM_VERSION: pkg.packageManager.split('@')[1],
    RUST_VERSION: rustPin,
    PLAYWRIGHT_VERSION: lockedPlaywright(),
  };
  const buildArgs = Object.entries(pins).flatMap(([name, value]) => ['--build-arg', `${name}=${value}`]);
  await run('docker', [
    'build',
    '--platform',
    `linux/${arch}`,
    '--tag',
    image,
    ...buildArgs,
    '--file',
    'scripts/ci/linux.Dockerfile',
    'scripts/ci',
  ]);
  // The container works on a copy: host node_modules hold macOS binaries, and the source mount stays read only.
  const excludes = [...generated, '.git'].map((path) => `--exclude=./${path}`).join(' ');
  const script = `tar -C /src ${excludes} -cf - . | tar -C /work -xf - && exec node scripts/tasks.mjs ci`;
  const volumes = [
    `${root}:/src:ro`,
    `support-ci-cargo-${arch}:/home/ci/.cargo/registry`,
    `support-ci-pnpm-${arch}:/home/ci/.local/share/pnpm`,
    `support-ci-target-${arch}:/work/src-tauri/target`,
  ].flatMap((volume) => ['--volume', volume]);
  await run('docker', [
    'run',
    '--rm',
    '--platform',
    `linux/${arch}`,
    '--shm-size=1g',
    ...volumes,
    image,
    'bash',
    '-o',
    'pipefail',
    '-c',
    script,
  ]);
}

async function hooks() {
  for (const tool of ['pre-commit', 'gitleaks', 'trivy']) requireTool(tool);
  await run('pre-commit', ['install']);
}

// The pre-commit hook needs the pinned rustfmt even when another cargo comes first on PATH.
async function rustfmt() {
  versions();
  await cargo('fmt', '--all');
}

// Re-resolves both locks in a scratch copy, so the reviewed locks change only when someone copies a candidate in.
async function dependencyCandidates() {
  versions();
  const work = mkdtempSync(join(tmpdir(), 'support-dependencies-'));
  try {
    for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', 'rust-toolchain.toml'])
      cpSync(join(root, path), join(work, path));
    const output = ['target', 'gen'].map((name) => join(root, 'src-tauri', name));
    cpSync(join(root, 'src-tauri'), join(work, 'src-tauri'), {
      recursive: true,
      filter: (source) => !output.includes(source),
    });
    await run('pnpm', ['install', '--lockfile-only', '--no-frozen-lockfile', '--ignore-scripts'], {}, work);
    await run('cargo', ['generate-lockfile', ...manifest], {}, work);
    const candidates = join(root, 'dependency-candidates');
    mkdirSync(candidates, { recursive: true });
    cpSync(join(work, 'pnpm-lock.yaml'), join(candidates, 'pnpm-lock.yaml'));
    cpSync(join(work, 'src-tauri/Cargo.lock'), join(candidates, 'Cargo.lock'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log('Candidates are in dependency-candidates/. Review them, then commit the dependency change on its own.');
}

const auditJob = 'com.support.desktop.audit';
const xml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// launchd takes the place of a scheduled workflow. The job keeps the PATH of the shell that installed it.
async function scheduleAudit(install) {
  if (process.platform !== 'darwin') throw new Error('Scheduled audits use launchd and are available on macOS only.');
  const plist = join(homedir(), 'Library/LaunchAgents', `${auditJob}.plist`);
  const domain = `gui/${process.getuid()}`;
  // bootout fails when the job is not loaded, which is the normal state before the first install.
  probe('launchctl', ['bootout', `${domain}/${auditJob}`]);
  if (!install) {
    rmSync(plist, { force: true });
    console.log('The weekly audit is removed.');
    return;
  }
  const log = join(homedir(), 'Library/Logs/support-audit.log');
  mkdirSync(dirname(plist), { recursive: true });
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${auditJob}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/make</string>
    <string>-C</string>
    <string>${xml(root)}</string>
    <string>audit</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(process.env.PATH)}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Weekday</key>
    <integer>1</integer>
    <key>Hour</key>
    <integer>9</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`,
  );
  await run('launchctl', ['bootstrap', domain, plist]);
  console.log(`make audit runs every Monday at 09:00 and appends to ${log}.`);
}

// Fixed paths only. In particular, never follow CARGO_TARGET_DIR or delete locks, models, backups, or app data.
function clean() {
  for (const path of generated.filter((path) => path !== 'node_modules'))
    rmSync(join(root, path), { recursive: true, force: true });
}

// clean, plus what make setup and make ci-linux installed for this checkout. The pnpm store, the Cargo registry,
// rustup toolchains, and Playwright browsers are shared with other projects, and Git hooks and the launchd job
// have their own targets, so they stay.
async function cleanAll() {
  clean();
  rmSync(join(root, 'node_modules'), { recursive: true, force: true });
  if (probe('docker', ['info']).status !== 0) {
    console.log('Docker is not running, so any support-ci images and volumes stay.');
    return;
  }
  const list = (...args) => probe('docker', args).stdout.split('\n').filter(Boolean);
  // The name filter matches substrings, so only exact ci-linux names are removed.
  const volumes = list('volume', 'ls', '--quiet', '--filter', 'name=support-ci-').filter((name) =>
    /^support-ci-(?:cargo|pnpm|target)-[a-z0-9]+$/.test(name),
  );
  const images = list('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', 'support-ci-linux').filter((name) =>
    /^support-ci-linux:[a-z0-9]+$/.test(name),
  );
  if (volumes.length) await run('docker', ['volume', 'rm', ...volumes]);
  if (images.length) await run('docker', ['image', 'rm', ...images]);
}

const standalone = {
  doctor,
  security,
  audit,
  hooks,
  rustfmt,
  'ci-linux': linuxCi,
  'dependency-candidates': dependencyCandidates,
  'audit-schedule': () => scheduleAudit(true),
  'audit-unschedule': () => scheduleAudit(false),
};

async function main(task, option) {
  if (Object.hasOwn(standalone, task)) return standalone[task](option);
  if (task === 'clean') return clean();
  if (task === 'clean-all') return cleanAll();
  await prepare(!['dev-web', 'test-ui'].includes(task));
  if (task === 'setup') {
    await cargo('fetch', '--locked');
    return;
  }
  if (task === 'dev' || task === 'dev-web') {
    await portAvailable();
    if (task === 'dev-web')
      console.log(
        'Frontend preview only. Native capabilities require make dev; no browser persistence or mock backend is provided.',
      );
    await pnpm(task === 'dev' ? 'desktop:dev' : 'dev');
    return;
  }
  const gates = ['format-check', 'check', 'lint', 'test', 'test-sip', 'test-ui', 'build'];
  if (task === 'pre-push') {
    // The release build is slow and adds no test coverage; make ci still runs it.
    for (const step of gates.filter((step) => step !== 'build')) await gate(step);
    await security();
    return;
  }
  if (task === 'verify' || task === 'ci') {
    const before = fingerprints();
    for (const step of gates) await gate(step);
    // Hosted CI diffed a clean checkout. A local tree can hold deliberate edits, so compare contents instead.
    const after = fingerprints();
    const changed = reviewed.filter((_, index) => after[index] !== before[index]);
    if (task === 'ci' && changed.length)
      throw new Error(`A gate rewrote ${changed.join(', ')}. Restore it; dependency changes are a separate step.`);
    return;
  }
  await gate(task);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv[2], process.argv[3]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
