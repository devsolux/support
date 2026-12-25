<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Bootstrap, Note } from '../domain/types';
import { activityByDay, noteTitle, wordCount, type Page, type SettingsPane, type Workbench } from '../domain/workbench';
import { useFormat } from '../composables/useFormat';
import { formattingLocale } from '../domain/language';
import AppIcon from '../components/AppIcon.vue';
const props = defineProps<{ workspace: Bootstrap; workbench: Workbench; now: number; busy: boolean }>();
const emit = defineEmits<{
  navigate: [page: Page, pane?: SettingsPane];
  select: [id: string];
  create: [];
  import: [];
}>();
const { t, locale } = useI18n();
const { date, list, number } = useFormat();
const notes = computed(() => props.workspace.notes.filter((note) => !note.archived));
const reviews = computed(() => props.workbench.tickets.filter((ticket) => ticket.status === 'open').length);
const pending = computed(
  () => props.workbench.deliveries.filter((item) => item.state !== 'submitted' && item.state !== 'cancelled').length,
);
const activity = computed(() => activityByDay(props.workspace.notes, props.now, formattingLocale(locale.value)));
const activityMax = computed(() => Math.max(1, ...activity.value.map((day) => day.count)));
const model = computed(() => props.workspace.models.find((item) => item.id === props.workspace.settings.model_id));
function title(note: Note) {
  return noteTitle(note, t('untitled'));
}
function words(count: number) {
  return t('wordCount', { count: number(count) }, count);
}
</script>
<template>
  <section class="page overview-page" aria-labelledby="overview-heading">
    <div class="page-heading">
      <h1 id="overview-heading">{{ t('overview') }}</h1>
      <button :disabled="busy" @click="emit('import')">
        <AppIcon name="upload" :size="16" />{{ t('importText') }}
      </button>
    </div>
    <p class="page-description">{{ date(now, { weekday: 'long', month: 'long', day: 'numeric' }) }}</p>
    <section v-if="!model" class="setup-card">
      <div>
        <h2>{{ t('modelNotConfigured') }}</h2>
        <p>{{ t('welcomeHint') }}</p>
        <div class="button-row">
          <button class="primary" @click="emit('navigate', 'settings', 'dictation')">
            {{ t('setUpSpeech') }}</button><button :disabled="busy" @click="emit('create')">
            {{ t('writeInstead') }}
          </button>
        </div>
      </div>
      <div class="wave-art" aria-hidden="true">
        <span
          v-for="(height, index) in [14, 26, 42, 28, 60, 82, 52, 36, 64, 46, 28, 40, 18]"
          :key="index"
          :style="{ height: `${height}%` }"
        />
      </div>
    </section>
    <div class="stats-grid">
      <button class="stat-card" @click="emit('navigate', 'library')">
        <span class="stat-label">{{ t('totalNotes') }}</span><strong>{{ number(notes.length) }}</strong
        ><span class="stat-caption">{{ t('viewAll') }}<AppIcon name="chevronRight" :size="12" /></span></button
      ><button class="stat-card" @click="emit('navigate', 'tickets')">
        <span class="stat-label">{{ t('openReviews') }}</span><strong>{{ number(reviews) }}</strong
        ><span class="stat-caption">{{ t('reviewIntakes') }}<AppIcon name="chevronRight" :size="12" /></span></button
      ><button class="stat-card" @click="emit('navigate', 'delivery')">
        <span class="stat-label">{{ t('pendingHandoffs') }}</span><strong>{{ number(pending) }}</strong
        ><span class="stat-caption">{{ t('viewOutbox') }}<AppIcon name="chevronRight" :size="12" /></span>
      </button>
    </div>
    <div class="overview-columns">
      <section class="panel">
        <header class="panel-heading">
          <h2>{{ t('recentNotes') }}</h2>
        </header>
        <div v-if="!notes.length" class="empty-state">
          <AppIcon name="note" :size="28" />
          <h3>{{ t('firstNoteTitle') }}</h3>
          <p>{{ t('firstNoteHint') }}</p>
          <button :disabled="busy" @click="emit('create')"><AppIcon name="plus" :size="16" />{{ t('newNote') }}</button>
        </div>
        <div v-else class="rows">
          <button v-for="note in notes.slice(0, 6)" :key="note.id" class="row" @click="emit('select', note.id)">
            <AppIcon :name="note.ai_text ? 'sparkles' : 'note'" :size="18" /><span class="row-text"
              ><strong dir="auto">{{ title(note) }}</strong
              ><span
                >{{ date(note.updated_at, { month: 'short', day: 'numeric' }) }}<span aria-hidden="true"> · </span
                >{{ words(wordCount(note.text, locale)) }}</span
              ></span
            ><span v-if="note.warning" class="badge warning">{{ t('needsReview') }}</span
            ><AppIcon name="chevronRight" :size="14" />
          </button>
        </div>
      </section>
      <div class="overview-rail">
        <section class="panel">
          <header class="panel-heading">
            <h2>{{ t('yourSetup') }}</h2>
          </header>
          <div class="rows">
            <div class="row">
              <span class="state-icon done"><AppIcon name="check" :size="13" /></span>
              <div class="row-text">
                <strong>{{ t('localWorkspace') }}</strong>
                <p>{{ t('encryptedStorage') }}</p>
              </div>
            </div>
            <button class="row" @click="emit('navigate', 'settings', 'dictation')">
              <span class="state-icon" :class="{ done: model }"
                ><AppIcon :name="model ? 'check' : 'mic'" :size="13" /></span
              ><span class="row-text"
                ><strong>{{ t('speechModel') }}</strong
                ><span
                  ><bdi>{{ model?.name ?? t('modelNotConfigured') }}</bdi></span
                ></span
              ><AppIcon name="chevronRight" :size="14" />
            </button>
            <button class="row" @click="emit('navigate', 'settings', 'ai')">
              <span class="state-icon" :class="{ done: workspace.settings.ai.enabled }"
                ><AppIcon :name="workspace.settings.ai.enabled ? 'check' : 'sparkles'" :size="13" /></span
              ><span class="row-text"
                ><strong>{{ t('optionalAi') }}</strong
                ><span>{{ t(workspace.settings.ai.enabled ? 'configured' : 'disabledByDefault') }}</span></span
              ><AppIcon name="chevronRight" :size="14" />
            </button>
          </div>
        </section>
        <section class="panel">
          <header class="panel-heading">
            <h2>{{ t('thisWeek') }}</h2>
            <span class="muted small">{{ t('notesCreated') }}</span>
          </header>
          <div
            class="activity-chart"
            role="img"
            :aria-label="list(activity.map((day) => t('labelled', { label: day.label, value: number(day.count) })))"
          >
            <div v-for="day in activity" :key="day.key" class="chart-column">
              <span class="chart-value">{{ number(day.count) }}</span>
              <div class="chart-track">
                <span
                  :class="{ filled: day.count > 0 }"
                  :style="{ height: `${Math.max(4, (day.count / activityMax) * 62)}px` }"
                />
              </div>
              <span class="chart-day">{{ day.label }}</span>
            </div>
          </div>
        </section>
      </div>
    </div>
  </section>
</template>
