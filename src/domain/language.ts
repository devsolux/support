import type { LocalePreference, UiLocale } from './types.ts';

/** Rust reads the languages of the system and decides what Automatic means. The interface only applies the result. */
export function interfaceLanguage(preference: LocalePreference | undefined, system: UiLocale): UiLocale {
  return !preference || preference === 'auto' ? system : preference;
}

export function textDirection(language: UiLocale): 'ltr' | 'rtl' {
  return language === 'ar' ? 'rtl' : 'ltr';
}

/**
 * The locale for dates, numbers, and lists. Spanish is written for Spain. Arabic uses Latin digits, because ports,
 * phone numbers, and versions in the same sentence have them too.
 */
export function formattingLocale(language: string): string {
  return { es: 'es-ES', ar: 'ar-u-nu-latn' }[language] ?? language;
}

/** The order of the forms in a plural message, separated by |. It is fixed here because engines differ in CLDR data. */
export const PLURAL_FORMS: Record<UiLocale, readonly Intl.LDMLPluralRule[]> = {
  en: ['one', 'other'],
  de: ['one', 'other'],
  tr: ['one', 'other'],
  es: ['one', 'many', 'other'],
  fr: ['one', 'many', 'other'],
  ar: ['zero', 'one', 'two', 'few', 'many', 'other'],
  uk: ['one', 'few', 'many', 'other'],
  ru: ['one', 'few', 'many', 'other'],
};
export function pluralForm(language: UiLocale, count: number, forms: number): number {
  const index = PLURAL_FORMS[language].indexOf(new Intl.PluralRules(language).select(count));
  return index < 0 || index >= forms ? forms - 1 : index;
}
