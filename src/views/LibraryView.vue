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
function words(count: number) {
  return t('wordCount', { count: number(count) }, count);
}
</script>
<template>
  <section class="page" aria-labelledby="library-heading">
    <div class="page-heading">
      <div>
        <p class="eyebrow">{{ t('personalWorkspace') }}</p>
        <h1 id="library-heading">{{ t('library') }}</h1>
        <p class="page-description">{{ t('libraryDescription') }}</p>
      </div>
      <div class="button-row">
        <button :disabled="busy" @click="emit('import')">
          <AppIcon name="upload" :size="17" />{{ t('importText') }}</button
        ><button class="primary" :disabled="busy" @click="emit('create')">
          <AppIcon name="plus" :size="18" />{{ t('newNote') }}
        </button>
      </div>
    </div>
    <div class="filter-bar">
      <div class="segmented-control" :aria-label="t('filterNotes')">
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
      <label class="search-box"
        ><AppIcon name="search" :size="17" /><input
          v-model="search"
          type="search"
          dir="auto"
          :placeholder="t('search')"
          :aria-label="t('search')"
      /></label>
    </div>
    <div v-if="!visible.length" class="panel empty-state roomy">
      <span class="empty-icon"><AppIcon :name="search ? 'search' : 'library'" :size="32" /></span>
      <h2>{{ t(search ? 'noMatches' : 'firstNoteTitle') }}</h2>
      <p>{{ t(search ? 'tryAnotherSearch' : 'firstNoteHint') }}</p>
      <button v-if="!search" @click="emit('create')"><AppIcon name="plus" :size="17" />{{ t('newNote') }}</button>
    </div>
    <div v-else class="library-grid">
      <article v-for="note in visible" :key="note.id" class="library-card">
        <div class="library-card-top">
          <span class="file-icon"><AppIcon :name="note.ai_text ? 'sparkles' : 'note'" /></span>
          <div class="button-row tight">
            <button
              class="icon-button"
              :class="{ accented: note.pinned }"
              :aria-label="t(note.pinned ? 'unpinNote' : 'pinNote')"
              :aria-pressed="!!note.pinned"
              :disabled="busy"
              @click="emit('flags', note, 'pinned')"
            >
              <AppIcon name="pin" :size="17" /></button
            ><button
              class="icon-button"
              :aria-label="t(note.archived ? 'restoreNote' : 'archiveNote')"
              :disabled="busy"
              @click="emit('flags', note, 'archived')"
            >
              <AppIcon :name="note.archived ? 'restore' : 'archive'" :size="17" /></button
            ><button
              class="icon-button subtle-danger"
              :aria-label="t('delete')"
              :disabled="busy"
              @click="emit('delete', note.id)"
            >
              <AppIcon name="trash" :size="16" />
            </button>
          </div>
        </div>
        <button class="note-card-content" @click="emit('select', note.id)">
          <h2 dir="auto">{{ noteTitle(note, t('untitled')) }}</h2>
          <p dir="auto">{{ note.text || t('emptyNote') }}</p>
        </button>
        <footer>
          <span>{{ date(note.updated_at, { month: 'short', day: 'numeric', year: 'numeric' }) }}</span><span
            v-if="note.warning"
            class="badge warning"
            >{{ t('needsReview') }}</span
          ><span v-else>{{ words(wordCount(note.text, locale)) }}</span>
        </footer>
      </article>
    </div>
  </section>
</template>
