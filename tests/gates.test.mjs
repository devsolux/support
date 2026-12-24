// The commands that run once before a release: ci, security, audit, release-check and release-tag.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './fixtures/tasks.mjs';

const allGates = [
  'pnpm format:check',
  'cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check',
  'pnpm check:locked',
  'pnpm check',
  'pnpm typecheck',
  'cargo check --manifest-path src-tauri/Cargo.toml --workspace --all-targets --locked',
  'pnpm lint',
  'cargo clippy --manifest-path src-tauri/Cargo.toml --workspace --all-targets --locked -- -D warnings',
  'pnpm test:unit',
  'cargo test --manifest-path src-tauri/Cargo.toml --workspace --locked -- --skip telephony::',
  'cargo test --manifest-path src-tauri/Cargo.toml --workspace --locked telephony::',
  'pnpm test:ui',
  'pnpm desktop:build',
];
test('ci runs every gate in order, then builds and starts the container image natively', (t) => {
  const f = fixture(t);
  const result = f.run(['ci']);
  assert.equal(result.status, 0, result.stderr);
  const calls = f.calls().slice(1);
  assert.deepEqual(calls.slice(0, -2), allGates);
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  assert.ok(calls.at(-2).startsWith(`docker build --platform linux/${arch} --tag support-ci-linux:${arch} `));
  assert.ok(calls.at(-1).startsWith(`docker run --rm --platform linux/${arch} support-ci-linux:${arch} `));
});
test('ci stops at the first failing gate and rejects a gate that rewrites a lock', (t) => {
  const f = fixture(t);
  assert.notEqual(f.run(['ci'], { FAIL_STEP: 'pnpm test:ui' }).status, 0);
  assert.equal(f.calls().at(-1), 'pnpm test:ui');
  const drift = f.run(['ci'], { DRIFT_STEP: 'pnpm test:ui' });
  assert.notEqual(drift.status, 0);
  assert.match(drift.stderr, /rewrote pnpm-lock\.yaml/);
  assert.equal(f.calls().at(-1), 'pnpm desktop:build');
});
const history = 'gitleaks git --redact --no-banner .';
test('security scans the history and severe advisories, and lints workflows only when present', (t) => {
  const f = fixture(t);
  const result = f.run(['security']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No GitHub workflows to lint/);
  const [secrets, advisories, ...rest] = f.calls();
  assert.equal(secrets, history);
  assert.match(
    advisories,
    /^trivy fs --quiet --scanners vuln,misconfig --severity HIGH,CRITICAL --exit-code 1 --skip-dirs node_modules,\S+ \.$/,
  );
  assert.deepEqual(rest, []);
  mkdirSync(join(f.dir, '.github/workflows'), { recursive: true });
  writeFileSync(join(f.dir, '.github/workflows/release.yml'), 'on: workflow_dispatch\n');
  assert.equal(f.run(['security']).status, 0);
  assert.deepEqual(f.calls().slice(-2), ['actionlint ', 'zizmor --no-progress .github/workflows']);
  // The commit hook must not need a network.
  assert.equal(f.task(['lint-workflows']).status, 0);
  assert.deepEqual(f.calls().slice(-2), ['actionlint ', 'zizmor --offline --no-progress .github/workflows']);
});
test('a finding or a missing tool stops security', (t) => {
  const f = fixture(t);
  assert.notEqual(f.run(['security'], { FAIL_STEP: history }).status, 0);
  assert.deepEqual(f.calls(), [history]);
  const missing = f.run(['security'], { FAKE_MISSING: 'trivy' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Missing trivy: brew install trivy/);
  assert.deepEqual(f.calls(), [history]);
});
test('audit reports outdated versions without failing and fails for an advisory after every step', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.dir, '.github/workflows'), { recursive: true });
  writeFileSync(
    join(f.dir, '.github/workflows/release.yml'),
    `      - uses: actions/checkout@${'a'.repeat(40)} # v7.0.1\n`,
  );
  const result = f.run(['audit']);
  assert.equal(result.status, 0, result.stderr);
  for (const line of [
    'npm: vue 3.0.0, latest 4.0.0',
    'cargo: Unchanged ai v0.7.2 (available: v0.8.0)',
    'action: actions/checkout v7.0.1, latest v99.0.0',
  ])
    assert.ok(result.stdout.includes(line), line);
  const failed = f.run(['audit'], { FAIL_STEP: 'pnpm audit' });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Audit needs review: pnpm advisories\./);
  assert.match(f.calls().at(-1), /^gh api repos\/actions\/checkout\/releases\/latest/);
});
function repository(t) {
  const f = fixture(t);
  writeFileSync(join(f.dir, '.gitignore'), 'node_modules/\ncalls\n');
  const git = (...args) => {
    const settings = ['user.name=Test', 'user.email=test@example.invalid', 'commit.gpgSign=false', 'tag.gpgSign=false'];
    const result = spawnSync('git', [...settings.flatMap((value) => ['-c', value]), ...args], {
      cwd: f.dir,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '--quiet', '--initial-branch', 'main');
  // release-tag calls git itself, so the identity belongs to the repository.
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'tag.gpgSign', 'false');
  git('add', '--all');
  git('commit', '--quiet', '--message', 'Release');
  return { ...f, git, version: JSON.parse(readFileSync(join(f.dir, 'package.json'), 'utf8')).version };
}
test('release-tag needs a passed release-check for exactly this commit and a clean tree', (t) => {
  const f = repository(t);
  const refused = (message) => {
    const result = f.run(['release-tag']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.equal(f.git('tag', '--list'), '');
  };
  refused(/make release-check has not passed/);
  const checked = f.run(['release-check']);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const calls = f.calls();
  for (const call of [...allGates, history, 'pnpm audit', 'pnpm test:release']) assert.ok(calls.includes(call), call);
  assert.equal(f.git('status', '--porcelain'), '');

  writeFileSync(join(f.dir, 'note.txt'), 'not committed');
  refused(/Commit or remove these files first:\n\?\? note\.txt/);
  assert.match(f.run(['release-check']).stderr, /Commit or remove these files first/);
  f.git('add', 'note.txt');
  f.git('commit', '--quiet', '--message', 'A later commit');
  refused(/make release-check has not passed/);

  f.git('reset', '--quiet', '--hard', 'HEAD~1');
  const tagged = f.run(['release-tag']);
  assert.equal(tagged.status, 0, tagged.stderr);
  assert.equal(f.git('cat-file', '-t', `v${f.version}`), 'tag');
  assert.match(
    tagged.stdout,
    new RegExp(`git push origin main\\n +git push origin v${f.version.replaceAll('.', '\\.')}`),
  );
  assert.notEqual(f.run(['release-tag']).status, 0);
});
test('a failed release-check leaves no result behind', (t) => {
  const f = repository(t);
  const passed = f.run(['release-check']);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.notEqual(f.run(['release-check'], { FAIL_STEP: 'pnpm test:release' }).status, 0);
  assert.match(f.run(['release-tag']).stderr, /make release-check has not passed/);
  assert.match(f.run(['release-check'], { FAKE_MISSING: 'zizmor' }).stderr, /Missing zizmor/);
});
