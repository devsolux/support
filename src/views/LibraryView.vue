<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Note } from '../domain/types';
import { filterNotes, noteTitle, wordCount, type NoteFilter } from '../domain/workbench';
import { useFormat } from '../composables/useFormat';
import AppIcon from '../components/AppIcon.vue';
const props = defineProps<{ notes: Note[]; busy: boolean }>();
const emit = defineEmits<{
  select: [id: string];
  create: [];
  import: [];
  flags: [note: Note, flag: 'pinned' | 'archived'];
  delete: [id: string];
}>();
const { t, locale } = useI18n();
const { date, number } = useFormat();
const search = ref('');
const filter = ref<NoteFilter>('all');
const visible = computed(() => filterNotes(props.notes, search.value, filter.value, locale.value));
const filters: NoteFilter[] = ['all', 'pinned', 'archived'];
// The year appears only where it is not this one.
function day(value: number) {
  const other = new Date(value).getFullYear() !== new Date().getFullYear();
  return date(value, { month: 'short', day: 'numeric', ...(other && { year: 'numeric' }) });
}
function words(count: number) {
  return t('wordCount', { count: number(count) }, count);
}
</script>
<template>
  <section class="page" aria-labelledby="library-heading">
    <div class="page-heading">
      <h1 id="library-heading">{{ t('library') }}</h1>
      <button :disabled="busy" @click="emit('import')">
        <AppIcon name="upload" :size="16" />{{ t('importText') }}
      </button>
    </div>
    <p class="page-description">{{ t('libraryDescription') }}</p>
    <div class="collection-toolbar">
      <div class="segmented" role="group" :aria-label="t('filterNotes')">
        <button
          v-for="item in filters"
          :key="item"
          :class="{ active: filter === item }"
          :aria-pressed="filter === item"
          @click="filter = item"
        >
          {{ t(`filter_${item}`) }}<span>{{ number(filterNotes(notes, '', item).length) }}</span>
        </button>
      </div>
      <label class="search-field"
        ><AppIcon name="search" :size="15" /><input
          v-model="search"
          type="search"
          dir="auto"
          :placeholder="t('search')"
          :aria-label="t('search')"
      /></label>
    </div>
    <div v-if="!visible.length" class="empty-state large-empty">
      <AppIcon :name="search ? 'search' : 'library'" :size="32" />
      <h2>{{ t(search ? 'noMatches' : 'firstNoteTitle') }}</h2>
      <p>{{ t(search ? 'tryAnotherSearch' : 'firstNoteHint') }}</p>
      <button v-if="!search" :disabled="busy" @click="emit('create')">
        <AppIcon name="plus" :size="16" />{{ t('newNote') }}
      </button>
    </div>
    <div v-else class="library-grid">
      <article v-for="note in visible" :key="note.id" class="library-card">
        <button class="note-card-content" @click="emit('select', note.id)">
          <h2 dir="auto">{{ noteTitle(note, t('untitled')) }}</h2>
          <p dir="auto">{{ note.text || t('emptyNote') }}</p>
        </button>
        <footer>
          <span v-if="note.warning" class="badge warning">{{ t('needsReview') }}</span><span v-else
            >{{ day(note.updated_at) }}<span aria-hidden="true"> · </span
            >{{ words(wordCount(note.text, locale)) }}</span
          >
          <div class="button-row tight">
            <button
              class="icon-button"
              :aria-label="t(note.archived ? 'restoreNote' : 'archiveNote')"
              :title="t(note.archived ? 'restoreNote' : 'archiveNote')"
              :disabled="busy"
              @click="emit('flags', note, 'archived')"
            >
              <AppIcon :name="note.archived ? 'restore' : 'archive'" :size="16" /></button
            ><button
              class="icon-button subtle-danger"
              :aria-label="t('delete')"
              :title="t('delete')"
              :disabled="busy"
              @click="emit('delete', note.id)"
            >
              <AppIcon name="trash" :size="16" /></button
            ><button
              class="icon-button"
              :class="{ accented: note.pinned }"
              :aria-label="t(note.pinned ? 'unpinNote' : 'pinNote')"
              :title="t(note.pinned ? 'unpinNote' : 'pinNote')"
              :aria-pressed="!!note.pinned"
              :disabled="busy"
              @click="emit('flags', note, 'pinned')"
            >
              <AppIcon name="pin" :size="16" />
            </button>
          </div>
        </footer>
      </article>
    </div>
  </section>
</template>
