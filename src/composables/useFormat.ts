import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { formattingLocale } from '../domain/language';

/** Dates, numbers, and lists in the interface language. */
export function useFormat() {
  const { locale } = useI18n();
  const tag = computed(() => formattingLocale(locale.value));
  return {
    number: (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat(tag.value, options).format(value),
    date: (value: number, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(tag.value, options).format(value),
    list: (values: string[]) => new Intl.ListFormat(tag.value, { type: 'unit', style: 'short' }).format(values),
  };
}
