import assert from 'node:assert/strict';
import test from 'node:test';
import { project } from './project.mjs';

const gh = 'printf "%b" "$PUBLISHED"';
const tagged = (version) => ({
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: `refs/tags/v${version}`,
  GITHUB_REF_NAME: `v${version}`,
  PUBLISHED: 'v0.0.1\\n',
});
const prepare = (t, env, options) => {
  const f = project(t, { programs: { gh }, ...options });
  const result = f.release(['prepare'], { GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: `${f.path}/output`, ...env });
  return { ...f, result, output: f.written('output') };
};

test('a tag that fits passes the version, the plan and the notes on', (t) => {
  const { result, output, written } = prepare(t, tagged('9.8.7'));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(output, 'version=9.8.7\nmacos=ad-hoc\nnotary=\nwindows=none\n');
  assert.match(written('src-tauri/target/release-notes/notes.md'), /A synthetic change/);
  assert.match(result.stdout, /::warning::APPLE_CERTIFICATE is not set/);
  assert.match(result.stdout, /::notice::The Windows files get no Authenticode signature\. Missing: AZURE_TENANT_ID/);
});

test('a tag with another version, a suffix or leading zeros stops', (t) => {
  for (const tag of ['9.8.8', '9.8.7-rc.1', '09.8.7', '9.8']) {
    const { result, output } = prepare(t, tagged(tag));
    assert.equal(result.status, 1, tag);
    assert.match(result.stderr, /^::error::/m);
    assert.equal(output, '');
  }
});

test('a version that is already published, or lower than one, stops', (t) => {
  for (const published of ['v9.8.7', 'v9.10.0']) {
    const { result } = prepare(t, { ...tagged('9.8.7'), PUBLISHED: `v1.0.0\\n${published}\\n` });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /::error::9\.8\.7 is not higher than every published stable release/);
  }
});

test('the first release needs no earlier one', (t) => {
  const { result, output } = prepare(t, { ...tagged('1.0.0'), PUBLISHED: '' }, { version: '1.0.0' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(output, /^version=1\.0\.0$/m);
});

test('a missing changelog section stops a tag', (t) => {
  const { result } = prepare(t, tagged('9.8.7'), { changelog: false });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /::error::CHANGELOG\.md has no section/);
});

test('a commit outside the default branch stops a tag', (t) => {
  const f = project(t, { programs: { gh } });
  f.commit('Only on another branch');
  const result = f.release(['prepare'], { ...tagged('9.8.7'), GITHUB_SHA: f.git('rev-parse', 'HEAD') });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /The commit is not on origin\/main/);
});

test('a file with another version stops a tag and a dry run', (t) => {
  for (const event of ['push', 'workflow_dispatch']) {
    const f = project(t, { programs: { gh } });
    f.edit('src-tauri/tauri.conf.json', (text) => text.replace('"version": "9.8.7"', '"version": "9.8.6"'));
    const result = f.release(['prepare'], { ...tagged('9.8.7'), GITHUB_EVENT_NAME: event });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /src-tauri\/tauri\.conf\.json says 9\.8\.6/);
  }
});

test('a dry run only mentions what would stop a release', (t) => {
  const dry = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_REF_NAME: 'main' };
  const { result } = prepare(t, { ...dry, PUBLISHED: 'v9.8.7\\n' }, { changelog: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/^::notice::Dry run: /gm).length, 3);
  assert.match(result.stdout, /dry run, publishes nothing/);
});

test('an incomplete set of secrets stops before anything is built', (t) => {
  const { result, output } = prepare(t, { ...tagged('9.8.7'), HAS_APPLE_CERTIFICATE: 'true' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /::error::.*Missing: APPLE_CERTIFICATE_PASSWORD/);
  assert.equal(output, '');
});

test('ready refuses a used version, a missing section and a commit that GitHub would skip', (t) => {
  const f = project(t);
  assert.match(f.release(['ready']).stdout, /9\.8\.7 is ready for its tag/);
  f.commit('Prepare 9.8.7 [skip ci]');
  assert.match(f.release(['ready']).stderr, /asks GitHub to skip/);
  f.commit('Prepare 9.8.7');
  assert.equal(f.release(['ready']).status, 0);
  f.git('tag', 'v9.8.7');
  assert.match(f.release(['ready']).stderr, /not higher than every existing tag/);
  assert.match(project(t, { changelog: false }).release(['ready']).stderr, /has no section/);
});
