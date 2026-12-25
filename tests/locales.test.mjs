import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PLURAL_FORMS } from '../src/domain/language.ts';
import { UI_LANGUAGE_NAMES, UI_LOCALES, SPEECH_LANGUAGES, LANGUAGE_NAMES, PROVIDERS } from '../src/domain/types.ts';

const directory = new URL('../src/locales/', import.meta.url);
const load = async (locale) => JSON.parse(await readFile(new URL(`${locale}.json`, directory), 'utf8'));
const reference = await load('en');
const placeholders = (value) => [...new Set([...value.matchAll(/\{([\w]+)\}/g)].map((match) => match[1]))].sort();

test('interface locale contract contains exactly eight languages', () => {
  assert.deepEqual(UI_LOCALES, ['en', 'de', 'tr', 'es', 'fr', 'ar', 'uk', 'ru']);
});
test('only the eight bundled dictionaries are installed', async () => {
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
test('plural messages have one form for every category of their language', async () => {
  const plural = Object.keys(reference).filter((key) => reference[key].includes('|'));
  assert.deepEqual(plural, ['wordCount', 'requestCount']);
  for (const locale of UI_LOCALES) {
    const messages = await load(locale);
    for (const [key, value] of Object.entries(messages))
      assert.equal(value.split('|').length, plural.includes(key) ? PLURAL_FORMS[locale].length : 1, `${locale}.${key}`);
  }
});
test('the language selector uses the exact native names', () => {
  assert.deepEqual(UI_LANGUAGE_NAMES, {
    en: 'English',
    de: 'Deutsch',
    tr: 'Türkçe',
    es: 'Español (España)',
    fr: 'Français',
    ar: 'العربية',
    uk: 'Українська',
    ru: 'Русский',
  });
});
test('every language keeps its form of address', async () => {
  // The other form of address: formal in German, Turkish, and Spanish, informal in French.
  const wrong = {
    de: /\b(?:Sie|Ihnen|Ihr|Ihre[mnrs]?)\b/,
    tr: /(?:^|[^\p{L}])(?:siz|sizin|size|sizi|\p{L}+(?:[ıiuü]n[ıiuü]z)|seçin|girin|edin|ekleyin|deneyin|yapın|kaydedin|inceleyin|doğrulayın|kaldırın|açın|başlatın|yapıştırın|bırakın|düzeltin|koruyun|arayın|yazın|kullanın|yapılandırın|yükleyin)(?=[^\p{L}]|$)/iu,
    es: /(?:^|[^\p{L}])(?:usted|ustedes|elija|seleccione|introduzca|revise|guarde|compruebe|añada|configure|inicie|pegue|desactive|elimine|valide|repita|repítala|recargue|reintente|use|abra|escriba|vuelva|vosotros|vuestr[oa]s?)(?=[^\p{L}]|$)/iu,
    fr: /(?:^|[^\p{L}])(?:tu|toi|ton|ta|tes)(?=[^\p{L}]|$)/iu,
  };
  for (const [locale, pattern] of Object.entries(wrong))
    for (const [key, value] of Object.entries(await load(locale)))
      assert.ok(!pattern.test(value), `${locale}.${key}: ${value}`);
});
test('Arabic messages are written in Arabic', async () => {
  const latin = ['labelled'];
  for (const [key, value] of Object.entries(await load('ar')))
    assert.ok(latin.includes(key) || /\p{Script=Arabic}/u.test(value), `ar.${key}: ${value}`);
});
test('Turkish has actual translated UI messages', async () => {
  const messages = await load('tr');
  assert.equal(messages.settings, 'Ayarlar');
  assert.equal(messages.newNote, 'Yeni not');
});
test('localized messages do not load remote images or fonts', async () => {
  for (const locale of UI_LOCALES) assert.ok(!/https?:\/\//.test(JSON.stringify(await load(locale))));
});
