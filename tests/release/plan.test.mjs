import assert from 'node:assert/strict';
import test from 'node:test';
import { NAMES, choose, present } from '../../scripts/release/plan.mjs';
import { releaseNotes } from '../../scripts/release/notes.mjs';

const certificate = ['APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD'];
const login = ['APPLE_ID', 'APPLE_PASSWORD', 'APPLE_TEAM_ID'];
const key = ['APPLE_API_KEY', 'APPLE_API_ISSUER', 'APPLE_API_PRIVATE_KEY'];
const azure = NAMES.filter((name) => name.startsWith('AZURE_'));
const levels = (plan) => plan.notes.map(([level]) => level);

test('every complete set of Apple secrets leads to its own case', () => {
  const cases = [
    [[...certificate, ...login], 'notarized', 'apple-id', ['notice']],
    [[...certificate, ...login, ...key], 'notarized', 'apple-id', ['notice']],
    [[...certificate, ...key], 'notarized', 'api-key', ['notice']],
    [certificate, 'developer-id', '', ['warning', 'notice']],
    [[], 'ad-hoc', '', ['warning', 'notice']],
    [login, 'ad-hoc', '', ['warning', 'notice']],
    [key, 'ad-hoc', '', ['warning', 'notice']],
  ];
  for (const [set, macos, notary, notes] of cases) {
    const plan = choose(set);
    assert.deepEqual([plan.macos, plan.notary, levels(plan)], [macos, notary, notes], set.join());
  }
});

test('an incomplete set of Apple secrets stops and names what is missing', () => {
  for (const set of [certificate, login, key])
    for (const missing of set) {
      const rest = set.filter((name) => name !== missing);
      assert.throws(() => choose(rest), new RegExp(`Missing: ${missing}\\.`));
    }
});

test('Windows is signed only with all six Azure values', () => {
  assert.equal(choose(azure).windows, 'azure');
  for (const missing of azure) {
    const plan = choose(azure.filter((name) => name !== missing));
    assert.equal(plan.windows, 'none');
    const [level, text] = plan.notes.at(-1);
    assert.equal(level, 'notice');
    assert.match(text, new RegExp(`Missing: ${missing}\\.`));
  }
});

test('only the answer true counts as set', () => {
  assert.deepEqual(present({ HAS_APPLE_ID: 'true', HAS_APPLE_PASSWORD: 'false', APPLE_TEAM_ID: 'secret' }), [
    'APPLE_ID',
  ]);
});

test('the notes describe the signatures and explain the first start only where it is needed', () => {
  const text = (set) => releaseNotes({ version: '1.2.3', changes: '- A change.', plan: choose(set) });
  const plain = text([]);
  for (const part of ['- A change.', 'With SoluxHub', 'cosign verify-blob', '.msi', 'refs/tags/v1.2.3'])
    assert.ok(plain.includes(part), part);
  assert.ok(plain.indexOf('**By hand:**') < plain.indexOf('**With SoluxHub**'), 'People outside have no SoluxHub yet.');
  assert.doesNotMatch(plain, /github\.com\/devsolux\/soluxhub|devsolux\.com\/release/);
  assert.match(plain, /First start on macOS/);
  assert.match(plain, /First start on Windows/);
  const full = text([...certificate, ...login, ...azure]);
  assert.doesNotMatch(full, /First start/);
  assert.match(full, /notarized by Apple/);
  assert.match(full, /Authenticode/);
});
