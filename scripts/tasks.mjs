import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { checkNodeVersion } from './check-node.mjs';
import { readyForTag } from './release/version.mjs';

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
  gh: 'brew install gh, then gh auth login',
  docker: 'install Docker Desktop and start it',
  'pre-commit': 'brew install pre-commit',
};
const workflowFolder = '.github/workflows';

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
          // macOS answers EPERM instead of ESRCH while the last process of the group is only waiting to be collected.
          if (!['ESRCH', 'EPERM'].includes(error.code)) throw error;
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

const trivy = (scanners, severity) =>
  run('trivy', [
    ...['fs', '--quiet', '--scanners', scanners, '--severity', severity, '--exit-code', '1'],
    // Trivy also reads folders that Git ignores.
    ...['--skip-dirs', generated.join(','), '.'],
  ]);

function workflows() {
  const directory = join(root, workflowFolder);
  return existsSync(directory) ? readdirSync(directory).filter((name) => /\.ya?ml$/.test(name)) : [];
}

// The commit hook asks for the offline checks, so it needs no network. actionlint alone finds the workflows by itself.
async function lintWorkflows(...options) {
  if (!workflows().length) {
    console.log('No GitHub workflows to lint.');
    return;
  }
  requireTool('actionlint');
  requireTool('zizmor');
  await run('actionlint', []);
  await run('zizmor', [...options, '--no-progress', workflowFolder]);
}

async function security() {
  requireTool('gitleaks');
  requireTool('trivy');
  // The whole history. The pre-commit hook covers staged changes before they become part of it.
  await run('gitleaks', ['git', '--redact', '--no-banner', '.']);
  await trivy('vuln,misconfig', 'HIGH,CRITICAL');
  await lintWorkflows();
}

// Runs a command whose exit code only says that something is outdated.
function report(command, args, accepted = [0]) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: 300_000, shell: windows });
  if (!accepted.includes(result.status))
    throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.error?.message || result.stdout}`);
  return result;
}

function outdatedPackages() {
  const { stdout } = report('pnpm', ['outdated', '--format', 'json'], [0, 1]);
  const packages = Object.entries(JSON.parse(stdout || '{}'));
  for (const [name, { current, latest }] of packages) console.log(`npm: ${name} ${current}, latest ${latest}`);
  if (!packages.length) console.log('npm: every direct dependency is current.');
}

function outdatedCrates() {
  const { stderr } = report('cargo', ['update', '--dry-run', '--verbose', ...manifest]);
  const crates = stderr.split('\n').filter((line) => /^\s*(?:Updating \S+ v|Unchanged .*available)/.test(line));
  for (const line of crates) console.log(`cargo: ${line.trim()}`);
  if (!crates.length) console.log('cargo: every crate is current.');
}

function outdatedActions() {
  const actions = new Map();
  for (const name of workflows())
    for (const [, action, version] of readFileSync(join(root, workflowFolder, name), 'utf8').matchAll(
      /uses:\s*([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@[0-9a-f]{40} # (v\S+)/g,
    ))
      actions.set(action, version);
  if (!actions.size) return;
  requireTool('gh');
  for (const [action, version] of actions) {
    const latest = report('gh', ['api', `repos/${action}/releases/latest`, '--jq', '.tag_name']).stdout.trim();
    console.log(`action: ${action} ${version}${latest === version ? ' is current' : `, latest ${latest}`}`);
  }
}

// Known vulnerabilities fail. Outdated versions are only listed, because an update is a deliberate step of its own.
async function audit() {
  for (const tool of ['trivy', 'cargo-audit']) requireTool(tool);
  await prepare();
  const failed = [];
  const step = async (label, action) => {
    console.log(`\n${label}`);
    try {
      await action();
    } catch (error) {
      console.error(error.message);
      failed.push(label);
    }
  };
  await step('Trivy advisories', () => trivy('vuln', 'UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL'));
  await step('pnpm advisories', () => run('pnpm', ['audit']));
  await step('cargo advisories', () => run('cargo', ['audit', '--file', 'src-tauri/Cargo.lock']));
  await step('Outdated npm packages', outdatedPackages);
  await step('Outdated crates', outdatedCrates);
  await step('Outdated actions', outdatedActions);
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
      await run(process.execPath, ['scripts/release.mjs', 'package']);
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

// The image that make ci-linux and make package-linux work in, built for one architecture.
async function linuxImage(platform) {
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
    ...['build', '--platform', `linux/${arch}`, '--tag', image, ...buildArgs],
    ...['--file', 'scripts/ci/linux.Dockerfile', 'scripts/ci'],
  ]);
  return { arch, image, start: ['run', '--rm', '--platform', `linux/${arch}`] };
}

// The container works on a copy: host node_modules hold macOS binaries, and the source mount stays read only.
async function inLinux(platform, command, mounts = []) {
  const { arch, image, start } = await linuxImage(platform);
  const excludes = [...generated, '.git'].map((path) => `--exclude=./${path}`).join(' ');
  // The Docker machine often has little memory and shares it. A compiler that gets none left is killed without a word.
  const jobs = `$(awk -v most="$(nproc)" '/^MemAvailable/ { n = int($2 / 2097152); print (n < 1 ? 1 : n > most ? most : n) }' /proc/meminfo)`;
  const script = `tar -C /src ${excludes} -cf - . | tar -C /work -xf - && export CARGO_BUILD_JOBS=${jobs} && ${command}`;
  const volumes = [
    `${root}:/src:ro`,
    `support-ci-cargo-${arch}:/home/ci/.cargo/registry`,
    `support-ci-pnpm-${arch}:/home/ci/.local/share/pnpm`,
    `support-ci-target-${arch}:/work/src-tauri/target`,
    ...mounts,
  ].flatMap((volume) => ['--volume', volume]);
  await run('docker', [...start, '--shm-size=1g', ...volumes, image, 'bash', '-o', 'pipefail', '-c', script]);
  return arch;
}

async function startLinuxImage() {
  const { image, start } = await linuxImage();
  await run('docker', [...start, image, 'bash', '-euc', 'node --version && pnpm --version && cargo --version']);
}

// Builds the AppImage natively in the container and starts it on the distributions of the release workflow.
async function packageLinux(platform) {
  const files = join(root, 'src-tauri/target/release-files');
  mkdirSync(files, { recursive: true });
  const command = 'node scripts/tasks.mjs package && cp src-tauri/target/release-files/*.AppImage /files/';
  const arch = await inLinux(platform, command, [`${files}:/files`]);
  const target = { arm64: 'linux-aarch64', amd64: 'linux-x86_64' }[arch];
  await run(process.execPath, ['scripts/release.mjs', 'containers', target]);
}

const gates = ['format-check', 'check', 'lint', 'test', 'test-sip', 'test-ui', 'build'];

async function allGates() {
  await prepare();
  const before = fingerprints();
  for (const step of gates) await gate(step);
  // A local tree can hold deliberate edits, so this compares contents instead of asking Git.
  const after = fingerprints();
  const changed = reviewed.filter((_, index) => after[index] !== before[index]);
  if (changed.length)
    throw new Error(`A gate rewrote ${changed.join(', ')}. Restore it; dependency changes are a separate step.`);
}

async function ci() {
  requireTool('docker');
  await allGates();
  await startLinuxImage();
}

const git = (...args) => {
  const result = probe('git', args);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
};
// Inside the Git folder, so the result of the check is never committed.
const stampPath = () => join(root, git('rev-parse', '--git-path', 'release-check'));

function requireCleanTree() {
  const changes = git('status', '--porcelain');
  if (changes) throw new Error(`Commit or remove these files first:\n${changes}`);
}

async function releaseCheck() {
  for (const tool of Object.keys(localTools)) requireTool(tool);
  requireCleanTree();
  rmSync(stampPath(), { force: true });
  const commit = git('rev-parse', 'HEAD');
  // A wrong version or a missing changelog section is worth knowing before the long part.
  readyForTag();
  await ci();
  await security();
  await audit();
  const version = readyForTag();
  await pnpm('test:release');
  requireCleanTree();
  if (git('rev-parse', 'HEAD') !== commit) throw new Error('A new commit was made during the check. Run it again.');
  writeFileSync(stampPath(), `${commit}\n`);
  console.log(`Support ${version} passed every check for ${commit}. Next: make release-tag`);
}

function releaseTag() {
  requireCleanTree();
  const commit = git('rev-parse', 'HEAD');
  const passed = existsSync(stampPath()) ? readFileSync(stampPath(), 'utf8').trim() : '';
  if (passed !== commit) throw new Error(`make release-check has not passed for ${commit}.`);
  if (git('branch', '--show-current') !== 'main') throw new Error('A release is tagged on main.');
  const version = readyForTag();
  const tag = `v${version}`;
  git('tag', '--annotate', tag, '--message', `Support ${version}`);
  console.log(`Created ${tag} for ${commit}. Nothing was pushed. To release it, push main and then only this tag:

  git push origin main
  git push origin ${tag}`);
}

async function hooks() {
  for (const tool of ['pre-commit', 'gitleaks', 'actionlint', 'zizmor']) requireTool(tool);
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

// clean, plus what make setup and the Linux container installed for this checkout. The pnpm store, the Cargo registry,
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
  const found = ['support-ci-linux', 'support-start-*'].flatMap((name) =>
    list('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', name),
  );
  const ours = /^support-(?:ci-linux|start-(?:display|debian|fedora|rhel)):[a-z0-9]+$/;
  const images = [...new Set(found)].filter((name) => ours.test(name));
  if (volumes.length) await run('docker', ['volume', 'rm', ...volumes]);
  if (images.length) await run('docker', ['image', 'rm', ...images]);
}

const standalone = {
  doctor,
  ci,
  'ci-gates': allGates,
  'ci-linux': (platform) => inLinux(platform, 'exec node scripts/tasks.mjs ci-gates'),
  security,
  audit,
  'release-check': releaseCheck,
  'release-tag': releaseTag,
  'package-linux': packageLinux,
  hooks,
  rustfmt,
  'lint-workflows': () => lintWorkflows('--offline'),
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
    await hooks();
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
  await gate(task);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv[2], process.argv[3]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
