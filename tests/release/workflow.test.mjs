// Runs the shell steps of the two jobs that sign and publish, with stand-ins for cosign and gh.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { collect, packages } from '../../scripts/release/files.mjs';
import { current, fill, folder, root, standIns } from './project.mjs';

const { jobs } = parse(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8'));
const script = (job, name) => jobs[job].steps.find((step) => step.name === name).run;
const SIGN = script('sign', 'Sign and verify every file');
const PUBLISH = script('publish', 'Upload a draft, compare it, then publish it in one step');
const TAG = `v${current}`;
const names = [...packages(), 'SHA256SUMS'];

const bash = (text, cwd, env) => {
  const { status, stdout, stderr } = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', text], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { status, text: stdout + stderr };
};

// FAILURES is the number of calls that fail before Sigstore answers.
const cosign = `
bundle="" previous="" last=""
for argument in "$@"; do
  if [ "$previous" = --bundle ]; then bundle=$argument; fi
  previous=$argument last=$argument
done
case "$1 $*" in
  signing-config*) echo '{}' > "$last" ;;
  sign-blob*--key*--signing-config*) echo '{}' > "$bundle" ;;
  sign-blob*)
    count=$(cat "$HOME/count" 2>/dev/null || echo 0)
    echo $((count + 1)) > "$HOME/count"
    if [ "$count" -lt "\${FAILURES:-0}" ]; then exit 1; fi
    printf '{"mediaType":"%s","padding":"%*s"}' "\${FORMAT:-application/vnd.dev.sigstore.bundle.v0.3+json}" "\${PADDING:-1}" x > "$bundle"
    ;;
  verify-blob*) test -s "$bundle" ;;
  public-key*) echo public ;;
esac`;

function sign(t, env = {}, change = () => {}) {
  const path = folder(t);
  const files = fill(join(path, 'files'));
  collect(files);
  change(files);
  const tools = standIns(path, { cosign, sleep: '' });
  const result = bash(SIGN, files, {
    ...tools.env,
    ORIGINAL: 'true',
    COSIGN_PRIVATE_KEY: '',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_WORKFLOW_REF: `devsolux/support/.github/workflows/release.yml@refs/tags/${TAG}`,
    ...env,
  });
  return { ...result, calls: tools.calls(), found: readdirSync(files).sort() };
}
const withEnding = (ending) => [...names, ...names.map((name) => name + ending)].sort();

test('every file and the list get a Sigstore bundle, which is verified against this workflow and tag', (t) => {
  const { status, text, calls, found } = sign(t);
  assert.equal(status, 0, text);
  assert.deepEqual(found, withEnding('.sigstore.json'));
  const verified = calls.split('\n').filter((line) => line.startsWith('cosign verify-blob'));
  assert.equal(verified.length, names.length);
  for (const line of verified) {
    assert.ok(line.includes(`release.yml@refs/tags/${TAG} `));
    assert.ok(line.includes('--certificate-oidc-issuer https://token.actions.githubusercontent.com'));
  }
});

test('Sigstore gets four tries with growing pauses', (t) => {
  const { status, text, calls } = sign(t, { FAILURES: '3' });
  assert.equal(status, 0, text);
  assert.deepEqual(calls.match(/^sleep \d+$/gm), ['sleep 15', 'sleep 30', 'sleep 60']);
});

test('the original repository stops when Sigstore does not sign, also if a key exists', (t) => {
  for (const key of ['', 'private']) {
    const { status, text, calls } = sign(t, { FAILURES: '99', COSIGN_PRIVATE_KEY: key });
    assert.equal(status, 1);
    assert.match(text, /::error::Sigstore did not sign every file/);
    assert.doesNotMatch(calls, /--key/);
  }
});

test('a fork without Sigstore uses its key, and without a key only the list', (t) => {
  const fork = { ORIGINAL: 'false', FAILURES: '99' };
  const key = sign(t, { ...fork, COSIGN_PRIVATE_KEY: 'private' });
  assert.equal(key.status, 0, key.text);
  assert.match(key.text, /::warning::/);
  assert.deepEqual(key.found, withEnding('.cosign.bundle'));
  // Neither command may need Sigstore, which just failed.
  const calls = key.calls.split('\n').filter((line) => /^cosign (sign|verify)-blob .*--key/.test(line));
  assert.equal(calls.length, 2 * names.length);
  for (const line of calls) assert.match(line, /--signing-config \.\.\/no-services\.json|--rekor-threshold=0/);
  const none = sign(t, fork);
  assert.equal(none.status, 0, none.text);
  assert.match(none.text, /::warning::/);
  assert.deepEqual(none.found, [...names].sort());
});

test('nothing is signed if a file differs from the list or is not on it', (t) => {
  for (const change of [
    (files) => writeFileSync(join(files, packages()[0]), 'changed'),
    (files) => writeFileSync(join(files, 'extra.txt'), 'extra'),
  ]) {
    const { status, calls } = sign(t, {}, change);
    assert.equal(status, 1);
    assert.equal(calls, '');
  }
});

test('a bundle that SoluxHub could not read stops the release', (t) => {
  for (const env of [{ PADDING: '70000' }, { FORMAT: 'application/vnd.dev.sigstore.bundle.v0.4+json' }]) {
    const { status, text } = sign(t, env);
    assert.equal(status, 1);
    assert.match(text, /::error::The Sigstore bundle of/);
  }
});

// Keeps the releases in a file and answers like the commands of gh that the step uses. LATE is the number of lists that
// still miss a new draft and still show a deleted one.
const gh = `#!${process.execPath}
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { basename } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(process.env.CALLS, 'gh ' + args.join(' ') + '\\n');
const store = process.env.HOME + '/releases.json';
const releases = JSON.parse(readFileSync(store, 'utf8'));
const save = () => writeFileSync(store, JSON.stringify(releases));
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const late = Number(process.env.LATE);
const answer = (value) => process.stdout.write(spawnSync('jq', ['-r', option('--jq')], { input: JSON.stringify(value), encoding: 'utf8' }).stdout);
if (args[0] === 'release') {
  const tag = args[2];
  if (args[1] === 'create') releases.push({ id: 100 + releases.length, tag_name: tag, draft: args.includes('--draft'), prerelease: false, assets: [], missing: late });
  else {
    const draft = releases.find((entry) => entry.tag_name === tag && entry.draft && !('gone' in entry));
    for (const path of args.slice(3).filter((value) => value.startsWith('files/'))) {
      const data = readFileSync(path);
      draft.assets.push({ name: basename(path), size: data.length, digest: 'sha256:' + createHash('sha256').update(data).digest('hex') });
      if (process.env.MODE === 'upload') { save(); process.exit(1); }
    }
    if (process.env.MODE === 'differs') draft.assets[0].digest = 'sha256:0';
    if (process.env.MODE === 'incomplete') draft.assets.pop();
    if (process.env.MODE === 'higher') releases.push({ id: 900, tag_name: 'v99.0.0', draft: false, prerelease: false, assets: [] });
  }
  save();
} else {
  const path = args.find((value) => value.startsWith('repos/')).replace(/\\?.*/, '');
  const id = Number(path.split('/')[4]);
  const at = releases.findIndex((entry) => entry.id === id);
  if (option('--method') === 'DELETE') { releases[at].gone = late; save(); }
  else if (option('--method') === 'PATCH') { releases[at].draft = false; releases[at].latest = args.includes('make_latest=true'); save(); }
  else if (path.endsWith('/assets')) answer(releases[at].assets);
  else {
    answer(releases.filter((entry) => !entry.missing && entry.gone !== 0));
    for (const entry of releases) { if (entry.missing) entry.missing -= 1; if (entry.gone) entry.gone -= 1; }
    save();
  }
}
`;

function publish(t, { before = [], mode = '', late = 0 } = {}) {
  const path = folder(t);
  const files = fill(join(path, 'files'));
  collect(files);
  for (const name of names) writeFileSync(join(files, `${name}.sigstore.json`), '{}');
  mkdirSync(join(path, 'notes'));
  writeFileSync(join(path, 'notes/notes.md'), 'Notes');
  const store = join(path, 'releases.json');
  writeFileSync(store, JSON.stringify(before));
  const tools = standIns(path, { gh, sleep: '' });
  const env = {
    ...tools.env,
    MODE: mode,
    LATE: String(late),
    TAG,
    GH_TOKEN: 'token',
    GITHUB_REPOSITORY: 'devsolux/support',
  };
  const result = bash(PUBLISH, path, env);
  const releases = JSON.parse(readFileSync(store, 'utf8')).filter((entry) => !('gone' in entry));
  return { ...result, calls: tools.calls(), releases };
}
const release = (id, tag, draft) => ({ id, tag_name: tag, draft, prerelease: false, assets: [] });

test('a complete release is compared as a draft and then published as the latest one', (t) => {
  const { status, text, calls, releases } = publish(t, { before: [release(1, 'v0.9.0', false)] });
  assert.equal(status, 0, text);
  const [, made] = releases;
  assert.deepEqual([made.tag_name, made.draft, made.latest], [TAG, false, true]);
  assert.equal(made.assets.length, names.length * 2);
  // Everything after the comparison is one single change.
  assert.match(calls.trim().split('\n').at(-1), /--method PATCH/);
});

test('a leftover draft is replaced, and other releases stay', (t) => {
  const before = [release(1, TAG, true), release(2, 'v0.1.0', true), release(3, 'v0.0.9', false)];
  const { status, text, releases } = publish(t, { before });
  assert.equal(status, 0, text);
  assert.deepEqual(
    releases.map(({ id }) => id),
    [2, 3, 103],
  );
});

test('the step waits until GitHub lists the new draft and no longer the deleted one', (t) => {
  for (const before of [[], [release(1, TAG, true)]]) {
    const { status, text, calls, releases } = publish(t, { before, late: 3 });
    assert.equal(status, 0, text);
    assert.deepEqual(calls.match(/^sleep \d+$/gm), ['sleep 1', 'sleep 2', 'sleep 4']);
    assert.equal(releases.length, 1);
    assert.deepEqual([releases[0].draft, releases[0].assets.length], [false, names.length * 2]);
  }
});

test('a draft that GitHub never lists is neither filled nor published', (t) => {
  for (const before of [[], [release(1, TAG, true)]]) {
    const { status, text, calls, releases } = publish(t, { before, late: 99 });
    assert.equal(status, 1);
    assert.match(text, /::error::Exactly one draft/);
    assert.doesNotMatch(calls, /release upload|--method PATCH/);
    assert.deepEqual([releases.length, releases[0].draft, releases[0].assets.length], [1, true, 0]);
  }
});

test('a published release is never changed', (t) => {
  const before = [release(1, TAG, false)];
  const { status, text, releases } = publish(t, { before });
  assert.equal(status, 1);
  assert.match(text, /::error::.* is already published/);
  assert.deepEqual(releases, before);
});

test('a failed upload, a difference and a higher version leave a draft behind', (t) => {
  const cases = [
    ['upload', /::error::An upload failed/],
    ['differs', /::error::The uploaded files differ/],
    ['incomplete', /::error::The uploaded files differ/],
    ['higher', /::error::v99\.0\.0 was published in the meantime/],
  ];
  for (const [mode, message] of cases) {
    const { status, text, calls, releases } = publish(t, { mode });
    assert.equal(status, 1, mode);
    assert.match(text, message);
    assert.equal(releases.find((entry) => entry.tag_name === TAG).draft, true);
    assert.doesNotMatch(calls, /--method/);
  }
});

/** Evaluates the few expressions of the workflow for one event. */
const evaluate = (expression, github, needs = {}) =>
  new Function('github', 'needs', 'startsWith', `return ${expression.replace(/^\$\{\{|\}\}$/g, '')}`)(
    github,
    needs,
    (text, start) => text.startsWith(start),
  );

test('a manual run publishes nothing and uses no signing secret, also if it selects a tag', () => {
  const pushed = { event_name: 'push', ref: `refs/tags/${TAG}` };
  const manual = { event_name: 'workflow_dispatch', ref: `refs/tags/${TAG}` };
  assert.equal(evaluate(jobs.publish.if, pushed), true);
  assert.equal(evaluate(jobs.publish.if, manual), false);
  for (const name of ['prepare', 'build']) {
    assert.equal(evaluate(jobs[name].environment, pushed), 'release');
    assert.equal(evaluate(jobs[name].environment, manual), '');
  }
  // Only this job may write to the repository.
  const writers = Object.entries(jobs).filter(([, job]) => job.permissions?.contents === 'write');
  assert.deepEqual(
    writers.map(([name]) => name),
    ['publish'],
  );
});

test('the workflow builds every target and starts every finished file', () => {
  const targets = jobs.build.strategy.matrix.include.map(({ target }) => target).sort();
  assert.deepEqual(targets, [
    'linux-aarch64',
    'linux-x86_64',
    'macos-aarch64',
    'macos-x86_64',
    'windows-arm64',
    'windows-x64',
  ]);
  assert.ok(jobs.build.steps.some((step) => step.run?.includes('release.mjs try')));
  assert.ok(jobs['windows-arm64'].steps.some((step) => step.run?.includes('release.mjs try')));
  for (const job of ['build', 'linux-distributions', 'windows-arm64']) assert.ok(jobs.collect.needs.includes(job));
  assert.ok(existsSync(join(root, 'scripts/ci/linux-packages.txt')));
});
