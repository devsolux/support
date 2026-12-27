<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Note } from '../domain/types';
import { noteTitle, type Page } from '../domain/workbench';
import AppIcon from './AppIcon.vue';
const props = defineProps<{ notes: Note[]; productName?: string }>();
const emit = defineEmits<{
  close: [];
  navigate: [page: Page];
  select: [id: string];
  create: [];
  record: [];
  about: [];
}>();
const { t, locale } = useI18n();
const id = useId();
const dialog = ref<HTMLDialogElement>();
const input = ref<HTMLInputElement>();
const query = ref('');
const active = ref(0);
const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
const pageIcons: Record<Page, string> = {
  overview: 'grid',
  workspace: 'wave',
  library: 'library',
  tickets: 'ticket',
  knowledge: 'book',
  delivery: 'mail',
  health: 'activity',
  settings: 'settings',
};
const pageNames: Record<Page, string> = {
  overview: 'overview',
  workspace: 'dictation',
  library: 'library',
  tickets: 'intakes',
  knowledge: 'knowledge',
  delivery: 'handoffs',
  health: 'systemHealth',
  settings: 'settings',
};
type Command = { id: string; title: string; icon: string; execute: () => void };
const commands = computed<Command[]>(() => {
  const base: Command[] = [
    { id: 'create', title: t('newNote'), icon: 'plus', execute: () => emit('create') },
    { id: 'record', title: t('startDictation'), icon: 'mic', execute: () => emit('record') },
    ...(Object.keys(pageIcons) as Page[]).map((page) => ({
      id: page,
      title: t(pageNames[page]),
      icon: pageIcons[page],
      execute: () => emit('navigate', page),
    })),
    ...(props.productName
      ? [
          {
            id: 'about',
            title: t('about', { name: props.productName }),
            icon: 'info',
            execute: () => emit('about'),
          },
        ]
      : []),
    ...props.notes
      .filter((note) => !note.archived)
      .map((note) => ({
        id: note.id,
        title: noteTitle(note, t('untitled')),
        icon: 'note',
        execute: () => emit('select', note.id),
      })),
  ];
  const needle = query.value.trim().normalize('NFKC').toLocaleLowerCase(locale.value);
  return base
    .filter((item) => !needle || item.title.normalize('NFKC').toLocaleLowerCase(locale.value).includes(needle))
    .slice(0, 20);
});
watch(commands, (value) => {
  active.value = Math.max(0, Math.min(active.value, value.length - 1));
});
function execute(command: Command | undefined) {
  if (command) {
    emit('close');
    command.execute();
  }
}
function keydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    active.value = Math.max(
      0,
      Math.min(commands.value.length - 1, active.value + (event.key === 'ArrowDown' ? 1 : -1)),
    );
    document.getElementById(`${id}-${active.value}`)?.scrollIntoView({ block: 'nearest' });
  }
  // Enter elsewhere activates that control (the dismiss button), and an IME uses Enter to
  // commit composition text rather than to run a command.
  if (event.key === 'Enter' && event.target === input.value && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    execute(commands.value[active.value]);
  }
}
onMounted(() => {
  dialog.value?.showModal();
  input.value?.focus();
});
onBeforeUnmount(() => {
  dialog.value?.close();
  if (previous?.isConnected) previous.focus();
});
</script>
<template>
  <dialog
    ref="dialog"
    class="command-dialog"
    :aria-label="t('commandPalette')"
    @cancel.prevent="emit('close')"
    @keydown="keydown"
  >
    <div class="command-search">
      <AppIcon name="search" :size="18" /><input
        ref="input"
        v-model="query"
        role="combobox"
        dir="auto"
        aria-autocomplete="list"
        :aria-controls="`${id}-results`"
        aria-expanded="true"
        :aria-activedescendant="commands.length ? `${id}-${active}` : undefined"
        :placeholder="t('commandPlaceholder')"
        :aria-label="t('commandPalette')"
        @input="active = 0"
      /><button class="keycap" :aria-label="t('dismiss')" @click="emit('close')">Esc</button>
    </div>
    <div :id="`${id}-results`" role="listbox" :aria-label="t('actions')" class="command-results">
      <p v-if="!commands.length" class="inline-empty">{{ t('noMatches') }}</p>
      <button
        v-for="(command, index) in commands"
        :id="`${id}-${index}`"
        :key="command.id"
        role="option"
        :aria-selected="active === index"
        tabindex="-1"
        class="row"
        :class="{ active: active === index }"
        @mousemove="active = index"
        @click="execute(command)"
      >
        <AppIcon :name="command.icon" :size="17" /><span dir="auto">{{ command.title }}</span>
      </button>
    </div>
    <footer>
      <span>↑ ↓ {{ t('navigate') }}</span
      ><span>↵ {{ t('openAction') }}</span>
    </footer>
  </dialog>
</template>
