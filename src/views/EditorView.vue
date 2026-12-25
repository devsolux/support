<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { AiAction, Bootstrap, Note, UiLocale } from '../domain/types';
import { LANGUAGE_NAMES, MAX_TEXT_BYTES, UI_LOCALES } from '../domain/types';
import { byteLength, clampBytes, type Draft } from '../domain/editor';
import { useFormat } from '../composables/useFormat';
import { wordCount } from '../domain/workbench';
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
  settings: [];
  intake: [];
  flags: [kind: 'pinned' | 'archived'];
}>();
const { t, locale } = useI18n();
const { date, number } = useFormat();
const language = ref(locale.value as UiLocale);
const focused = ref(false);
const words = computed(() => wordCount(props.draft.text, locale.value));
function value(event: Event) {
  return (event.target as HTMLInputElement).value;
}
// The native title limit is 200 UTF-8 bytes; an over-long title would block autosave and
// navigation, so keep the field within it as the user types.
function title(event: Event) {
  const input = event.target as HTMLInputElement;
  const clamped = clampBytes(input.value, 200);
  if (clamped !== input.value) input.value = clamped;
  return clamped;
}
</script>
<template>
  <section class="page editor-page" :class="{ 'focus-mode': focused }" aria-labelledby="editor-heading">
    <div class="page-heading">
      <div>
        <p class="eyebrow">{{ t('yourVoiceYourSpace') }}</p>
        <h1 id="editor-heading">{{ t('workspace') }}</h1>
      </div>
      <div class="button-row">
        <button :disabled="pending" @click="emit('create')"><AppIcon name="plus" :size="17" />{{ t('newNote') }}</button
        ><button class="icon-button" :aria-label="t('focusMode')" :aria-pressed="focused" @click="focused = !focused">
          <AppIcon name="focus" />
        </button>
      </div>
    </div>
    <div v-if="!workspace.settings.model_id" class="notice-banner">
      <AppIcon name="mic" :size="21" />
      <div>
        <strong>{{ t('modelNotConfigured') }}</strong>
        <p>{{ t('welcomeHint') }}</p>
      </div>
      <button @click="emit('settings')">{{ t('setUpSpeech') }}<AppIcon name="arrowRight" :size="15" /></button>
    </div>
    <div v-if="!selected" class="empty-state panel large-empty">
      <div class="empty-icon"><AppIcon name="wave" :size="36" /></div>
      <h2>{{ t('firstNoteTitle') }}</h2>
      <p>{{ t('firstNoteHint') }}</p>
      <button class="primary" :disabled="pending" @click="emit('create')">
        <AppIcon name="plus" />{{ t('newNote') }}
      </button>
    </div>
    <div v-else class="editor-grid">
      <article class="panel writing-panel">
        <div class="document-toolbar">
          <span class="document-type"
            ><AppIcon name="note" :size="15" />{{ t('transcript')
            }}<span v-if="selected.archived" class="badge">{{ t('archived') }}</span></span
          >
          <div class="button-row">
            <button
              class="icon-button"
              :disabled="busy || pending"
              :aria-label="t(selected.pinned ? 'unpin' : 'pin')"
              :aria-pressed="selected.pinned"
              @click="emit('flags', 'pinned')"
            >
              <AppIcon name="pin" :size="17" /></button
            ><button class="icon-button" :disabled="!draft.text" :aria-label="t('copy')" @click="emit('copy', 'text')">
              <AppIcon :name="copied === 'text' ? 'check' : 'copy'" :size="17" /></button
            ><button class="icon-button" :disabled="busy || pending" :aria-label="t('export')" @click="emit('export')">
              <AppIcon name="download" :size="17" /></button
            ><button class="icon-button" :disabled="busy || pending" :aria-label="t('delete')" @click="emit('delete')">
              <AppIcon name="trash" :size="17" />
            </button>
          </div>
        </div>
        <div class="document-body">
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
            ><span aria-hidden="true">·</span><AppIcon name="lock" :size="12" /><span>{{ t('localDocument') }}</span>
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
        </div>
        <footer class="editor-status">
          <span :class="{ 'unsaved-label': dirty }"
            ><AppIcon :name="dirty || saving ? 'clock' : 'checkCircle'" :size="14" />{{
              t(saving ? 'saving' : dirty ? 'unsaved' : 'saved')
            }}</span
          ><span>{{ t('byteUsage', { used: number(byteLength(draft.text)), limit: number(MAX_TEXT_BYTES) }) }}</span>
        </footer>
      </article>
      <aside class="editor-rail">
        <section class="panel assistant-panel">
          <header class="panel-heading">
            <div class="assistant-heading">
              <span class="assistant-icon"><AppIcon name="sparkles" :size="18" /></span>
              <h2>{{ t('aiTools') }}</h2>
            </div>
            <span class="badge">{{ t('optional') }}</span>
          </header>
          <p class="help">{{ t('assistantHint') }}</p>
          <div class="assistant-actions">
            <button :disabled="!aiAvailable" @click="emit('ai', 'summarize', language)">
              <AppIcon name="note" :size="17" /><span
                ><strong>{{ t('summarize') }}</strong
                ><small>{{ t('summarizeHint') }}</small></span
              ><AppIcon name="chevronRight" :size="15" /></button
            ><button :disabled="!aiAvailable" @click="emit('ai', 'improve', language)">
              <AppIcon name="sparkles" :size="17" /><span
                ><strong>{{ t('improve') }}</strong
                ><small>{{ t('improveHint') }}</small></span
              ><AppIcon name="chevronRight" :size="15" /></button
            ><button :disabled="!aiAvailable" @click="emit('ai', 'translate', language)">
              <AppIcon name="book" :size="17" /><span
                ><strong>{{ t('translate') }}</strong
                ><small>{{ t('translateHint') }}</small></span
              ><AppIcon name="chevronRight" :size="15" />
            </button>
          </div>
          <label class="compact-label"
            >{{ t('outputLanguage')
            }}<select v-model="language">
              <option v-for="code in UI_LOCALES" :key="code" :value="code">{{ LANGUAGE_NAMES[code] }}</option>
            </select></label
          >
          <div class="assistant-policy">
            <AppIcon name="shield" :size="16" />
            <p>{{ t('consentEveryTime') }}</p>
          </div>
          <button v-if="!workspace.settings.ai.enabled" class="text-button" @click="emit('settings')">
            {{ t('configureAi') }}<AppIcon name="arrowRight" :size="14" />
          </button>
        </section>
        <section class="panel handoff-card">
          <span class="file-icon"><AppIcon name="ticket" :size="20" /></span>
          <h3>{{ t('turnIntoIntake') }}</h3>
          <p>{{ t('intakeFromNoteHint') }}</p>
          <button :disabled="busy || pending || !draft.text.trim()" @click="emit('intake')">
            {{ t('createIntake') }}<AppIcon name="arrowRight" :size="15" />
          </button>
        </section>
      </aside>
      <div v-if="workspace.ai_note_id === selected.id" class="panel ai-pending" role="status">
        <span class="spinner" />{{ t('aiWorking') }}<button @click="emit('cancelAi')">{{ t('cancelAi') }}</button>
      </div>
      <article v-if="selected.ai_text" class="panel ai-result">
        <header class="panel-heading">
          <div>
            <span class="eyebrow accent">{{ t('aiResult') }}</span>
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
        <footer><AppIcon name="info" :size="15" />{{ t('aiReview') }}</footer>
      </article>
    </div>
  </section>
</template>
