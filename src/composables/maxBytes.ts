import type { ObjectDirective } from 'vue';
import { clampInsertion } from '../domain/editor';

/**
 * `v-max-bytes="120"` beside `v-model`: keeps a field within a native UTF-8 limit, which
 * `maxlength` (UTF-16 units) lets Cyrillic, Turkish or accented text exceed.
 */
export const vMaxBytes: ObjectDirective<HTMLInputElement | HTMLTextAreaElement, number> = {
  created(element, { value: max }) {
    element.addEventListener(
      'input',
      (event) => {
        // Leave IME composition alone; v-model dispatches a final input event when it ends.
        if ((event as InputEvent).isComposing) return;
        const { text, caret } = clampInsertion(element.value, element.selectionStart ?? element.value.length, max);
        if (text === element.value) return;
        element.value = text;
        element.setSelectionRange(caret, caret);
      },
      // Capture runs before the v-model listener on the same element.
      { capture: true },
    );
  },
};
