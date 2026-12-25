import { createI18n } from 'vue-i18n';
import { pluralForm } from '../domain/language';
import { UI_LOCALES } from '../domain/types';
import en from './en.json';
import de from './de.json';
import tr from './tr.json';
import es from './es.json';
import fr from './fr.json';
import ar from './ar.json';
import uk from './uk.json';
import ru from './ru.json';

export const messages = { en, de, tr, es, fr, ar, uk, ru };

/** A message that a language lacks appears in English. The language and the direction stay. */
export function createInterfaceI18n(dictionaries: Record<string, Record<string, string>> = messages) {
  return createI18n({
    legacy: false,
    locale: 'en',
    fallbackLocale: 'en',
    messages: dictionaries,
    pluralRules: Object.fromEntries(
      UI_LOCALES.map((language) => [language, (count: number, forms: number) => pluralForm(language, count, forms)]),
    ),
  });
}
