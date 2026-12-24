import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parse as toml } from 'smol-toml';
import { parsePnpmLock, satisfiesCaret, validateLocks } from '../scripts/check-lockfiles.mjs';
import { checkNodeVersion } from '../scripts/check-node.mjs';
import { fixture, root } from './fixtures/tasks.mjs';

test('help is the safe default and does not invoke dependency tools', (t) => {
  const f = fixture(t);
  const result = f.run([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /make dev\s/);
});
test('setup and check serialize under parallel Make, including paths with spaces', (t) => {
  const f = fixture(t);
  const result = f.run(['-j8', 'setup', 'check']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.calls(), [
    'pnpm install --frozen-lockfile',
    'cargo fetch --manifest-path src-tauri/Cargo.toml --locked',
    'pre-commit install',
    'pnpm check:locked',
    'pnpm check',
    'pnpm typecheck',
    'cargo check --manifest-path src-tauri/Cargo.toml --workspace --all-targets --locked',
  ]);
  assert.equal(f.run(['check']).status, 0);
  assert.equal(f.calls().filter((call) => call.startsWith('pnpm install')).length, 1);
});
test('dependency failures prevent compilation', (t) => {
  const f = fixture(t);
  const result = f.run(['check'], { FAIL_STEP: 'pnpm install --frozen-lockfile' });
  assert.notEqual(result.status, 0);
  assert.deepEqual(f.calls(), ['pnpm install --frozen-lockfile']);
});
test('an installer that returns success without installing cannot prepare the project', (t) => {
  const f = fixture(t);
  const result = f.run(['check'], { EMPTY_INSTALL: 'true' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /did not produce the required executables/);
  assert.deepEqual(f.calls(), ['pnpm install --frozen-lockfile']);
});
test('a wrong cargo first on PATH yields to the pinned rustup toolchain', (t) => {
  const f = fixture(t);
  const result = f.run(['check'], {
    FAKE_RUST_VERSION: '1.99.1',
    FAKE_RUSTUP_CARGO: join(f.dir, 'toolchain', 'cargo'),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.calls().includes('rustup which cargo --toolchain 1.100.1 auto=0'));
  assert.ok(f.calls().some((call) => call.startsWith('pinned cargo check')));
  assert.ok(!f.calls().some((call) => call.startsWith('cargo check')));
});
test('a matching cargo on PATH is used without asking rustup', (t) => {
  const f = fixture(t);
  const result = f.run(['check']);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.calls().some((call) => call.startsWith('cargo check')));
  assert.ok(!f.calls().some((call) => call.startsWith('rustup')));
});
test('a pinned toolchain that is not installed stops with guidance and installs nothing', (t) => {
  const f = fixture(t);
  const result = f.run(['check'], { FAKE_RUST_VERSION: '1.99.1' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /rustup toolchain install 1\.100\.1/);
  assert.deepEqual(f.calls(), ['rustup which cargo --toolchain 1.100.1 auto=0']);
});
test('native build failures propagate to Make', (t) => {
  const f = fixture(t);
  const result = f.run(['build'], { FAIL_STEP: 'pnpm desktop:build' });
  assert.notEqual(result.status, 0);
  assert.equal(f.calls().at(-1), 'pnpm desktop:build');
});
test('check failures propagate without continuing to native compilation', (t) => {
  const f = fixture(t);
  const result = f.run(['check'], { FAIL_STEP: 'pnpm typecheck' });
  assert.notEqual(result.status, 0);
  assert.equal(f.calls().at(-1), 'pnpm typecheck');
});
test('missing locks are never manufactured by setup', (t) => {
  const f = fixture(t);
  rmSync(join(f.dir, 'pnpm-lock.yaml'));
  const result = f.run(['setup']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing pnpm-lock.yaml/);
});
test('supported Node versions do not have to match the recommended .node-version pin', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, '.node-version'), '24.20.0');
  const result = f.run(['check']);
  assert.equal(result.status, 0, result.stderr);
});
test('the shared Node check accepts 24.20.0 and rejects unsupported runtimes', () => {
  for (const version of ['24.0.0', '24.20.0', '24.23.0', '26.14.0'])
    assert.doesNotThrow(() => checkNodeVersion(version));
  for (const version of ['22.0.0', '23.0.0'])
    assert.throws(() => checkNodeVersion(version), /requires Node.js 24 or newer/);
});
test('pnpm configuration changes invalidate prepared dependencies', (t) => {
  const f = fixture(t);
  assert.equal(f.run(['check']).status, 0);
  writeFileSync(join(f.dir, 'pnpm-workspace.yaml'), 'engineStrict: true\nallowBuilds: {}\n');
  assert.equal(f.run(['check']).status, 0);
  assert.equal(f.calls().filter((call) => call.startsWith('pnpm install')).length, 2);
});
test('ci-linux builds the pinned toolchain image and runs every gate on a copy of a read-only mount', (t) => {
  const f = fixture(t);
  const result = f.run(['ci-linux', 'LINUX_PLATFORM=linux/amd64']);
  assert.equal(result.status, 0, result.stderr);
  const [build, start] = f.calls();
  assert.match(build, /^docker build --platform linux\/amd64 --tag support-ci-linux:amd64 /);
  assert.ok(build.includes(`NODE_VERSION=${process.versions.node} `));
  // Playwright is the locked version, not the caret range, so the browsers match the test runner.
  assert.match(build, /PNPM_VERSION=\d+\.\d+\.\d+ .*RUST_VERSION=1\.100\.1 .*PLAYWRIGHT_VERSION=\d+\.\d+\.\d+ /);
  // macOS resolves the temporary directory through /private, so match the fixture's own folder name.
  assert.match(start, /--volume \S*\/support path with spaces [^:]*:\/src:ro /);
  assert.match(start, /--exclude=\.\/node_modules .*exec node scripts\/tasks\.mjs ci-gates$/);
  const unsupported = f.run(['ci-linux', 'LINUX_PLATFORM=linux/riscv64']);
  assert.notEqual(unsupported.status, 0);
  assert.equal(f.calls().length, 2);
});
test('hooks installs the commit hook and rustfmt uses the pinned formatter', (t) => {
  const f = fixture(t);
  assert.equal(f.run(['hooks']).status, 0);
  assert.deepEqual(f.calls(), ['pre-commit install']);
  const format = f.task(['rustfmt']);
  assert.equal(format.status, 0, format.stderr);
  assert.equal(f.calls().at(-1), 'cargo fmt --manifest-path src-tauri/Cargo.toml --all');
});
test('dependency-candidates re-resolves in a scratch copy and leaves the reviewed locks alone', (t) => {
  const f = fixture(t);
  const locks = ['pnpm-lock.yaml', 'src-tauri/Cargo.lock'];
  const before = locks.map((path) => readFileSync(join(f.dir, path), 'utf8'));
  const result = f.run(['dependency-candidates']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    locks.map((path) => readFileSync(join(f.dir, path), 'utf8')),
    before,
  );
  for (const name of ['pnpm-lock.yaml', 'Cargo.lock'])
    assert.equal(readFileSync(join(f.dir, 'dependency-candidates', name), 'utf8'), 'candidate\n');
  assert.deepEqual(f.calls(), [
    'pnpm install --lockfile-only --no-frozen-lockfile --ignore-scripts',
    'cargo generate-lockfile --manifest-path src-tauri/Cargo.toml',
  ]);
});
test(
  'audit-schedule installs a weekly launchd job and audit-unschedule removes it',
  { skip: process.platform !== 'darwin' },
  (t) => {
    const f = fixture(t);
    const home = join(f.dir, 'home');
    const plist = join(home, 'Library/LaunchAgents/com.support.desktop.audit.plist');
    const result = f.run(['audit-schedule'], { HOME: home });
    assert.equal(result.status, 0, result.stderr);
    const job = readFileSync(plist, 'utf8');
    assert.match(
      job,
      /<string>-C<\/string>\s*<string>[^<]*support path with spaces [^<]*<\/string>\s*<string>audit<\/string>/,
    );
    assert.match(job, /<key>Weekday<\/key>\s*<integer>1<\/integer>/);
    assert.match(f.calls().at(-1), /^launchctl bootstrap gui\/\d+ .*com\.support\.desktop\.audit\.plist$/);
    assert.equal(f.run(['audit-unschedule'], { HOME: home }).status, 0);
    assert.ok(!existsSync(plist));
    assert.match(f.calls().at(-1), /^launchctl bootout gui\/\d+\/com\.support\.desktop\.audit$/);
  },
);
test('clean preserves locks and unrelated data', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.dir, 'dist'));
  writeFileSync(join(f.dir, 'dist/artifact'), 'generated');
  writeFileSync(join(f.dir, 'backup.support'), 'preserve');
  assert.equal(f.run(['clean']).status, 0);
  assert.equal(readFileSync(join(f.dir, 'backup.support'), 'utf8'), 'preserve');
  assert.ok(readFileSync(join(f.dir, 'src-tauri/Cargo.lock'), 'utf8').length > 100);
});
test('clean keeps installs, and clean-all removes them with only the ci-linux Docker caches', (t) => {
  const f = fixture(t);
  for (const path of ['dist', 'src-tauri/gen', 'node_modules/.bin']) mkdirSync(join(f.dir, path), { recursive: true });
  writeFileSync(join(f.dir, 'backup.support'), 'preserve');
  assert.equal(f.run(['clean']).status, 0);
  assert.ok(!existsSync(join(f.dir, 'dist')));
  assert.ok(!existsSync(join(f.dir, 'src-tauri/gen')));
  assert.ok(existsSync(join(f.dir, 'node_modules/.bin')));
  const result = f.run(['clean-all'], {
    FAKE_DOCKER_VOLUMES: 'support-ci-cargo-arm64\nsupport-ci-target-arm64\nother-support-ci-cargo-arm64',
    FAKE_DOCKER_IMAGES:
      'support-ci-linux:arm64\nsupport-ci-linux:<none>\nsupport-start-debian:latest\nsupport-start-other:latest',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(join(f.dir, 'node_modules')));
  assert.deepEqual(f.calls().slice(-2), [
    'docker volume rm support-ci-cargo-arm64 support-ci-target-arm64',
    'docker image rm support-ci-linux:arm64 support-start-debian:latest',
  ]);
  assert.equal(readFileSync(join(f.dir, 'backup.support'), 'utf8'), 'preserve');
  assert.ok(readFileSync(join(f.dir, 'src-tauri/Cargo.lock'), 'utf8').length > 100);
  const stopped = f.run(['clean-all'], { FAIL_STEP: 'docker info' });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /Docker is not running/);
  assert.equal(f.calls().at(-1), 'docker info');
});
test('pnpm lock parsing separates environment and project documents and rejects invalid YAML', () => {
  const environment = "lockfileVersion: '9.0'\nimporters: { .: { packageManagerDependencies: {} } }\n";
  const project = "lockfileVersion: '9.0'\nimporters: { .: { dependencies: {} } }\n";
  const lock = parsePnpmLock(`---\n${environment}---\n${project}`);
  assert.deepEqual(lock.environment.importers['.'], { packageManagerDependencies: {} });
  assert.deepEqual(lock.project.importers['.'], { dependencies: {} });
  assert.deepEqual(parsePnpmLock(project).project, lock.project);
  assert.throws(() => parsePnpmLock(`---\ninvalid: [\n---\n${project}`));
});
test('caret ranges follow npm semantics, including zero majors and prereleases', () => {
  for (const [version, range] of [
    ['2.13.0', '^2.13.0'],
    ['2.14.1', '^2.13.0'],
    ['0.8.3', '^0.8.1'],
    ['0.0.3', '^0.0.3'],
  ])
    assert.ok(satisfiesCaret(version, range), `${version} satisfies ${range}`);
  for (const [version, range] of [
    ['3.0.0', '^2.13.0'],
    ['2.12.9', '^2.13.0'],
    ['0.9.0', '^0.8.1'],
    ['0.0.4', '^0.0.3'],
    ['2.13.0-rc.1', '^2.13.0'],
    ['2.13.0', '2.13.0'],
  ])
    assert.ok(!satisfiesCaret(version, range), `${version} does not satisfy ${range}`);
});
test('lock contract rejects frontend drift, unbounded AI constraints, and incompatible Tauri minors', () => {
  const read = (file) => readFileSync(join(root, file), 'utf8');
  const args = [
    JSON.parse(read('package.json')),
    toml(read('src-tauri/Cargo.toml')),
    parsePnpmLock(read('pnpm-lock.yaml')),
    toml(read('src-tauri/Cargo.lock')),
  ];
  assert.doesNotThrow(() => validateLocks(...args));
  const exact = structuredClone(args);
  exact[0].dependencies.vue = exact[0].dependencies.vue.slice(1);
  assert.throws(() => validateLocks(...exact), /caret range/);
  const drift = structuredClone(args);
  drift[0].dependencies.vue = '^3.5.0';
  assert.throws(() => validateLocks(...drift), /vue manifest\/lock drift/);
  const outside = structuredClone(args);
  outside[2].project.importers['.'].dependencies.vue.version = '4.0.0';
  assert.throws(() => validateLocks(...outside), /vue resolution drift/);
  const unbounded = structuredClone(args);
  unbounded[1].dependencies.ai = '>=0.7.2';
  assert.throws(() => validateLocks(...unbounded));
  const native = structuredClone(args);
  native[3].package.find((item) => item.name === 'tauri').version = '2.10.3';
  assert.throws(() => validateLocks(...native), /Tauri JS\/Rust minor versions differ/);
  const manager = structuredClone(args);
  manager[2].environment.importers['.'].packageManagerDependencies.pnpm.version = '12.4.0';
  assert.throws(() => validateLocks(...manager), /pnpm resolution drift/);
});
