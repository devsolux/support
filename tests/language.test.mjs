import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formattingLocale,
  interfaceLanguage,
  PLURAL_FORMS,
  pluralForm,
  textDirection,
} from '../src/domain/language.ts';
import { UI_LOCALES } from '../src/domain/types.ts';
import { commandChecks, eventChecks, validatePayload } from '../src/domain/validation.ts';

test('an explicit language wins, also English, and Automatic follows the system', () => {
  assert.equal(interfaceLanguage('en', 'de'), 'en');
  assert.equal(interfaceLanguage('fr', 'tr'), 'fr');
  assert.equal(interfaceLanguage('auto', 'tr'), 'tr');
  assert.equal(interfaceLanguage(undefined, 'ar'), 'ar');
});
test('only Arabic is written from right to left', () => {
  for (const language of UI_LOCALES) assert.equal(textDirection(language), language === 'ar' ? 'rtl' : 'ltr');
});
test('dates and numbers follow the language, Spanish as in Spain and Arabic with Latin digits', () => {
  const number = (language) => new Intl.NumberFormat(formattingLocale(language)).format(1234567.5);
  assert.equal(formattingLocale('es'), 'es-ES');
  assert.equal(number('en'), '1,234,567.5');
  assert.equal(number('de'), '1.234.567,5');
  assert.equal(number('es'), '1.234.567,5');
  assert.match(number('ar'), /^\d[\d.,]+$/);
  const month = new Intl.DateTimeFormat(formattingLocale('ar'), { month: 'long' }).format(new Date(2026, 0, 5));
  assert.match(month, /\p{Script=Arabic}/u);
});
test('every plural category of a language has its own form', () => {
  for (const language of UI_LOCALES) {
    const forms = PLURAL_FORMS[language];
    for (const category of new Intl.PluralRules(language).resolvedOptions().pluralCategories)
      assert.ok(forms.includes(category), `${language}: ${category}`);
    for (const count of [0, 1, 2, 3, 5, 11, 21, 100, 101, 1_000_000]) {
      const index = pluralForm(language, count, forms.length);
      assert.equal(forms[index], new Intl.PluralRules(language).select(count), `${language}: ${count}`);
    }
  }
  const arabic = [0, 1, 2, 3, 11, 100].map((count) => pluralForm('ar', count, 6));
  assert.deepEqual(arabic, [0, 1, 2, 3, 4, 5]);
  // An English message that replaces a missing one has fewer forms than Arabic.
  assert.equal(pluralForm('ar', 11, 2), 1);
});
test('the native boundary accepts Automatic only as a preference', () => {
  assert.doesNotThrow(() => validatePayload(commandChecks.system_language, 'ar'));
  assert.doesNotThrow(() => validatePayload(eventChecks['support:system-language'], 'tr'));
  for (const value of ['auto', 'multi', 'de-AT', '', null]) {
    assert.throws(() => validatePayload(commandChecks.system_language, value));
    assert.throws(() => validatePayload(eventChecks['support:system-language'], value));
  }
});
