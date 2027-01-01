<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import AppIcon from './AppIcon.vue';
const props = defineProps<{
  title: string;
  confirmLabel: string;
  busy?: boolean;
  danger?: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{ confirm: []; cancel: [] }>();
const dialog = ref<HTMLDialogElement>();
const id = useId();
const { t } = useI18n();
let previousFocus: HTMLElement | null = null;
onMounted(() => {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  dialog.value?.showModal();
});
onBeforeUnmount(() => {
  dialog.value?.close();
  if (previousFocus?.isConnected) previousFocus.focus();
});
function cancel(event: Event) {
  event.preventDefault();
  if (!props.busy) emit('cancel');
}
// The WebView closes a dialog on a second Escape even when its cancel event was prevented.
function closed() {
  if (props.busy) dialog.value?.showModal();
  else if (dialog.value) emit('cancel');
}
</script>
<template>
  <dialog ref="dialog" class="confirm-dialog" :aria-labelledby="id" @cancel="cancel" @close="closed">
    <header class="dialog-heading">
      <h2 :id="id">{{ title }}</h2>
      <button class="icon-button" :aria-label="t('dismiss')" :disabled="busy" @click="emit('cancel')">
        <AppIcon name="close" :size="17" />
      </button>
    </header>
    <div class="dialog-content"><slot /></div>
    <footer class="dialog-actions">
      <button autofocus :disabled="busy" @click="emit('cancel')">{{ t('cancel') }}</button><button
        :class="danger ? 'danger' : 'primary'"
        :disabled="busy || disabled"
        @click="emit('confirm')"
      >
        <span v-if="busy" class="spinner" />{{ confirmLabel }}
      </button>
    </footer>
  </dialog>
</template>
