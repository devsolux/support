import { createI18n } from 'vue-i18n';
import en from './en.json';
import de from './de.json';
import tr from './tr.json';
import es from './es.json';
import fr from './fr.json';
import uk from './uk.json';
import ru from './ru.json';

export const i18n = createI18n({
  legacy: false,
  locale: 'en',
  fallbackLocale: 'en',
  messages: { en, de, tr, es, fr, uk, ru },
});
