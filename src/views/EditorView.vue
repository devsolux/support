<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AiAction, Bootstrap, Note, UiLocale } from '../domain/types';
import { LANGUAGE_NAMES, MAX_TEXT_BYTES, UI_LOCALES } from '../domain/types';
import { byteLength, clampInsertion, type Draft } from '../domain/editor';
import { useFormat } from '../composables/useFormat';
import { wordCount, type SettingsPane } from '../domain/workbench';
import AppIcon from '../components/AppIcon.vue';
const props = defineProps<{
  workspace: Bootstrap;
  draft: Draft;
  selected: Note | null;
  busy: boolean;
  saving: boolean;
  dirty: boolean;
  pending: boolean;
  aiAvailable: boolean;
  copied: 'text' | 'ai' | null;
}>();
const emit = defineEmits<{
  title: [value: string];
  text: [value: string];
  copy: [kind: 'text' | 'ai'];
  export: [];
  delete: [];
  ai: [action: AiAction, language: string];
  cancelAi: [];
  create: [];
  settings: [pane: SettingsPane];
  intake: [];
  flags: [kind: 'pinned' | 'archived'];
}>();
const { t, locale } = useI18n();
const { date, number } = useFormat();
const language = ref(locale.value as UiLocale);
const focused = ref(false);
const words = computed(() => wordCount(props.draft.text, locale.value));
// The limit matters only when a text comes close to it.
const bytes = computed(() => byteLength(props.draft.text));
function value(event: Event) {
  return (event.target as HTMLInputElement).value;
}
// The native title limit is 200 UTF-8 bytes; an over-long title would block autosave and
// navigation, so keep the field within it as the user types.
function title(event: Event) {
  const input = event.target as HTMLInputElement;
  const { text, caret } = clampInsertion(input.value, input.selectionStart ?? input.value.length, 200);
  if (text !== input.value) {
    input.value = text;
    input.setSelectionRange(caret, caret);
  }
  return text;
}
</script>
<template>
  <section class="page editor-page" :class="{ 'focus-mode': focused }" aria-labelledby="editor-heading">
    <div class="page-heading">
      <h1 id="editor-heading">{{ t('dictation') }}</h1>
      <div v-if="selected" class="button-row">
        <div class="icon-group document-toolbar" role="group" :aria-label="t('actions')">
          <button
            class="icon-button"
            :disabled="busy || pending"
            :aria-label="t(selected.pinned ? 'unpin' : 'pin')"
            :title="t(selected.pinned ? 'unpin' : 'pin')"
            :aria-pressed="selected.pinned"
            @click="emit('flags', 'pinned')"
          >
            <AppIcon name="pin" :size="17" /></button
          ><button
            class="icon-button"
            :disabled="!draft.text"
            :aria-label="t('copy')"
            :title="t('copy')"
            @click="emit('copy', 'text')"
          >
            <AppIcon :name="copied === 'text' ? 'check' : 'copy'" :size="17" /></button
          ><button
            class="icon-button"
            :disabled="busy || pending"
            :aria-label="t('export')"
            :title="t('export')"
            @click="emit('export')"
          >
            <AppIcon name="download" :size="17" /></button
          ><button
            class="icon-button subtle-danger"
            :disabled="busy || pending"
            :aria-label="t('delete')"
            :title="t('delete')"
            @click="emit('delete')"
          >
            <AppIcon name="trash" :size="17" />
          </button>
        </div>
        <div class="icon-group">
          <button
            class="icon-button"
            :aria-label="t('focusMode')"
            :title="t('focusMode')"
            :aria-pressed="focused"
            @click="focused = !focused"
          >
            <AppIcon name="focus" :size="17" />
          </button>
        </div>
      </div>
    </div>
    <div v-if="!selected" class="empty-state large-empty">
      <AppIcon name="wave" :size="36" />
      <h2>{{ t('firstNoteTitle') }}</h2>
      <p>{{ t('firstNoteHint') }}</p>
      <button class="primary" :disabled="pending" @click="emit('create')">
        <AppIcon name="plus" :size="16" />{{ t('newNote') }}
      </button>
    </div>
    <div v-else class="editor-grid">
      <article>
        <input
          :value="draft.title"
          class="title-input"
          dir="auto"
          maxlength="200"
          :placeholder="t('untitled')"
          :aria-label="t('title')"
          :readonly="busy"
          @input="emit('title', title($event))"
        />
        <div class="document-meta">
          <span>{{ date(selected.updated_at, { dateStyle: 'medium' }) }}</span><span aria-hidden="true">·</span
          ><span>{{ t('wordCount', { count: number(words) }, words) }}</span
          ><span aria-hidden="true">·</span
          ><span class="editor-status" :class="{ 'unsaved-label': dirty || saving }"
            ><AppIcon :name="dirty || saving ? 'clock' : 'checkCircle'" :size="13" />{{
              t(saving ? 'saving' : dirty ? 'unsaved' : 'saved')
            }}</span
          ><span v-if="bytes > MAX_TEXT_BYTES * 0.8" class="badge warning">{{
            t('byteUsage', { used: number(bytes), limit: number(MAX_TEXT_BYTES) })
          }}</span
          ><span v-if="selected.archived" class="badge">{{ t('archived') }}</span>
        </div>
        <p v-if="selected.warning" class="note-warning" role="status">
          <AppIcon name="alert" :size="16" />{{ t('reviewWarning') }}
        </p>
        <textarea
          id="note-text"
          :value="draft.text"
          class="note-text"
          dir="auto"
          :aria-label="t('transcript')"
          :placeholder="t('placeholder')"
          :readonly="busy"
          spellcheck="true"
          @input="emit('text', value($event))"
        />
      </article>
      <aside class="editor-rail" :aria-label="t('actions')">
        <section class="panel rail-card">
          <header class="panel-heading">
            <h2>{{ t('aiTools') }}</h2>
            <span class="badge">{{ t('optional') }}</span>
          </header>
          <p>{{ t('assistantHint') }}</p>
          <div class="assistant-actions">
            <button class="row" :disabled="!aiAvailable" @click="emit('ai', 'summarize', language)">
              <AppIcon name="note" :size="17" /><span class="row-text"
                ><strong>{{ t('summarize') }}</strong
                ><span>{{ t('summarizeHint') }}</span></span
              ></button
            ><button class="row" :disabled="!aiAvailable" @click="emit('ai', 'improve', language)">
              <AppIcon name="sparkles" :size="17" /><span class="row-text"
                ><strong>{{ t('improve') }}</strong
                ><span>{{ t('improveHint') }}</span></span
              ></button
            ><button class="row" :disabled="!aiAvailable" @click="emit('ai', 'translate', language)">
              <AppIcon name="book" :size="17" /><span class="row-text"
                ><strong>{{ t('translate') }}</strong
                ><span>{{ t('translateHint') }}</span></span
              >
            </button>
          </div>
          <label
            >{{ t('outputLanguage')
            }}<select v-model="language">
              <option v-for="code in UI_LOCALES" :key="code" :value="code">{{ LANGUAGE_NAMES[code] }}</option>
            </select></label
          >
          <div class="notice"><AppIcon name="shield" :size="15" />{{ t('consentEveryTime') }}</div>
          <button v-if="!workspace.settings.ai.enabled" class="text-button" @click="emit('settings', 'ai')">
            {{ t('configureAi') }}<AppIcon name="chevronRight" :size="13" />
          </button>
        </section>
        <section class="panel rail-card">
          <h2>{{ t('turnIntoIntake') }}</h2>
          <p>{{ t('intakeFromNoteHint') }}</p>
          <button :disabled="busy || pending || !draft.text.trim()" @click="emit('intake')">
            {{ t('createIntake') }}
          </button>
        </section>
      </aside>
      <div v-if="workspace.ai_note_id === selected.id" class="panel ai-pending" role="status">
        <span class="spinner" />{{ t('aiWorking') }}<button @click="emit('cancelAi')">{{ t('cancelAi') }}</button>
      </div>
      <article v-if="selected.ai_text" class="panel ai-result">
        <header class="panel-heading">
          <div>
            <h2>{{ t('aiResult') }}</h2>
            <p class="small muted">
              <bdi>{{ selected.ai_source }}</bdi>
            </p>
          </div>
          <button @click="emit('copy', 'ai')">
            <AppIcon :name="copied === 'ai' ? 'check' : 'copy'" :size="16" />{{
              t(copied === 'ai' ? 'copied' : 'copy')
            }}
          </button>
        </header>
        <p class="result-text" dir="auto">{{ selected.ai_text }}</p>
        <footer class="notice"><AppIcon name="info" :size="15" />{{ t('aiReview') }}</footer>
      </article>
    </div>
  </section>
</template>
