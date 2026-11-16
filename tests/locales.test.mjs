import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { UI_LOCALES, SPEECH_LANGUAGES, LANGUAGE_NAMES, PROVIDERS } from '../src/domain/types.ts';

const directory = new URL('../src/locales/', import.meta.url);
const load = async (locale) => JSON.parse(await readFile(new URL(`${locale}.json`, directory), 'utf8'));
const reference = await load('en');
const placeholders = (value) => [...value.matchAll(/\{([\w]+)\}/g)].map((match) => match[1]).sort();

test('interface locale contract contains exactly seven languages', () => {
  assert.deepEqual(UI_LOCALES, ['en', 'de', 'tr', 'es', 'fr', 'uk', 'ru']);
});
test('only the seven bundled dictionaries are installed', async () => {
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.endsWith('.json')).sort(),
    UI_LOCALES.map((locale) => `${locale}.json`).sort(),
  );
});
test('speech language contract contains 44 languages and detection mode', () => {
  assert.equal(SPEECH_LANGUAGES.length, 45);
  assert.equal(new Set(SPEECH_LANGUAGES).size, 45);
  assert.ok(SPEECH_LANGUAGES.includes('multi'));
  assert.ok(!UI_LOCALES.includes('multi'));
});
test('every speech choice has a bundled human-readable label', () => {
  for (const language of SPEECH_LANGUAGES) assert.ok(LANGUAGE_NAMES[language]?.trim().length);
});
test('provider identifiers are exact', () => {
  assert.deepEqual(PROVIDERS, ['openai', 'anthropic', 'openrouter']);
});
for (const locale of UI_LOCALES) {
  test(`${locale}: all message keys match English`, async () => {
    assert.deepEqual(Object.keys(await load(locale)).sort(), Object.keys(reference).sort());
  });
  test(`${locale}: messages are nonempty and preserve parameters`, async () => {
    const messages = await load(locale);
    for (const [key, value] of Object.entries(messages)) {
      assert.equal(typeof value, 'string');
      assert.ok(value.trim());
      assert.deepEqual(placeholders(value), placeholders(reference[key]), key);
    }
  });
}
test('Turkish has actual translated UI messages', async () => {
  const messages = await load('tr');
  assert.equal(messages.settings, 'Ayarlar');
  assert.equal(messages.newNote, 'Yeni not');
});
test('localized messages do not load remote images or fonts', async () => {
  for (const locale of UI_LOCALES) assert.ok(!/https?:\/\//.test(JSON.stringify(await load(locale))));
});
