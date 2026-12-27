<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import appIcon from '../../src-tauri/icons/128x128@2x.png';
import type { About } from '../domain/about';
import { useFormat } from '../composables/useFormat';
import AppIcon from './AppIcon.vue';
import ReleaseNotes from './ReleaseNotes.vue';
defineProps<{ about: About }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const { date } = useFormat();
const id = useId();
const dialog = ref<HTMLDialogElement>();
const panel = ref<HTMLElement>();
const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
// The panel gets the focus, so the arrow keys scroll the notes at once. Focus alone never moves them.
function focus() {
  if (!dialog.value?.contains(document.activeElement) || document.activeElement === dialog.value) panel.value?.focus();
}
onMounted(() => {
  dialog.value?.showModal();
  panel.value?.focus();
});
onBeforeUnmount(() => {
  dialog.value?.close();
  if (previousFocus?.isConnected) previousFocus.focus();
});
defineExpose({ focus });
</script>
<template>
  <dialog ref="dialog" class="about-dialog" :aria-labelledby="`${id}-title`" @cancel.prevent="emit('close')">
    <header class="dialog-heading">
      <h2 :id="`${id}-title`">{{ t('about', { name: about.name }) }}</h2>
      <button class="icon-button" :aria-label="t('dismiss')" @click="emit('close')">
        <AppIcon name="close" :size="17" />
      </button>
    </header>
    <div class="about-product">
      <img :src="appIcon" width="64" height="64" alt="" />
      <div>
        <strong lang="en" dir="ltr">{{ about.name }}</strong>
        <p>{{ t('version', { version: about.version }) }}</p>
      </div>
    </div>
    <div class="about-news">
      <h3 :id="`${id}-news`">{{ t('whatsNew') }}</h3>
      <!-- A day has no time zone, so it is read and written in the same one. -->
      <time v-if="about.notes?.date" :datetime="about.notes.date">{{
        date(Date.parse(about.notes.date), { dateStyle: 'long', timeZone: 'UTC' })
      }}</time>
    </div>
    <div ref="panel" class="release-notes" role="region" :aria-labelledby="`${id}-news`" tabindex="0">
      <!-- The changelog is written in English only. -->
      <div v-if="about.notes" lang="en" dir="ltr"><ReleaseNotes :blocks="about.notes.blocks" /></div>
      <p v-else>{{ t('noReleaseNotes') }}</p>
    </div>
  </dialog>
</template>
