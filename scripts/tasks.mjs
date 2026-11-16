import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { checkNodeVersion } from './check-node.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const windows = process.platform === 'win32';
const rustPin = readFileSync(join(root, 'rust-toolchain.toml'), 'utf8').match(/channel\s*=\s*"([^"]+)"/)[1];
const manifest = ['--manifest-path', 'src-tauri/Cargo.toml'];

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

export async function run(command, args, environment = {}) {
  console.log(`> ${command} ${args.join(' ')}`);
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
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
  if (failed) throw new Error('Doctor found missing or mismatched build prerequisites.');
}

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

async function main(task) {
  if (task === 'doctor') return doctor();
  if (task === 'clean') {
    // Fixed paths only. In particular, never follow CARGO_TARGET_DIR or delete app data.
    for (const path of ['dist', 'src-tauri/target', 'test-results', 'playwright-report'])
      rmSync(join(root, path), { recursive: true, force: true });
    return;
  }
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
  if (task === 'verify') {
    for (const step of ['format-check', 'check', 'lint', 'test', 'test-sip', 'test-ui', 'build']) await gate(step);
    return;
  }
  await gate(task);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv[2]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
