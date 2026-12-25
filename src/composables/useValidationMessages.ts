import { onBeforeUnmount, onMounted } from 'vue';
import { useI18n } from 'vue-i18n';
import { useFormat } from './useFormat';

type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const isField = (target: unknown): target is Field =>
  target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement;
function clear(event: Event) {
  if (isField(event.target)) event.target.setCustomValidity('');
}

/** The WebView writes its form messages in the language of the system. This replaces them for the whole app. */
export function useValidationMessages() {
  const { t } = useI18n();
  const { number } = useFormat();
  function explain(event: Event) {
    const field = event.target;
    if (!isField(field)) return;
    field.setCustomValidity('');
    const { valueMissing, typeMismatch, rangeUnderflow, rangeOverflow, badInput } = field.validity;
    if (valueMissing) field.setCustomValidity(t('fieldRequired'));
    else if (typeMismatch && field.type === 'email') field.setCustomValidity(t('fieldEmail'));
    else if ((rangeUnderflow || rangeOverflow || badInput) && field instanceof HTMLInputElement && field.min)
      field.setCustomValidity(t('fieldRange', { min: number(Number(field.min)), max: number(Number(field.max)) }));
  }
  // A field that was corrected by code sends no input event. Submitting has to judge its current value.
  function submit(event: Event) {
    const button = event.target instanceof Element ? event.target.closest('button') : null;
    if (button?.type !== 'submit') return;
    for (const field of button.form?.elements ?? []) if (isField(field)) field.setCustomValidity('');
  }
  onMounted(() => {
    document.addEventListener('invalid', explain, true);
    document.addEventListener('input', clear, true);
    document.addEventListener('change', clear, true);
    document.addEventListener('click', submit, true);
  });
  onBeforeUnmount(() => {
    document.removeEventListener('invalid', explain, true);
    document.removeEventListener('input', clear, true);
    document.removeEventListener('change', clear, true);
    document.removeEventListener('click', submit, true);
  });
}
