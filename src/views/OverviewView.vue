<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Bootstrap, Note } from '../domain/types';
import { activityByDay, noteTitle, wordCount, type Page, type Workbench } from '../domain/workbench';
import { useFormat } from '../composables/useFormat';
import { formattingLocale } from '../domain/language';
import AppIcon from '../components/AppIcon.vue';
const props = defineProps<{ workspace: Bootstrap; workbench: Workbench; now: number; busy: boolean }>();
const emit = defineEmits<{ navigate: [page: Page]; select: [id: string]; record: []; create: []; import: [] }>();
const { t, locale } = useI18n();
const { date, list, number } = useFormat();
const notes = computed(() => props.workspace.notes.filter((note) => !note.archived));
const totalWords = computed(() =>
  props.workspace.notes.reduce((count, note) => count + wordCount(note.text, locale.value), 0),
);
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
      <div>
        <p class="eyebrow">{{ date(now, { weekday: 'long', month: 'long', day: 'numeric' }) }}</p>
        <h1 id="overview-heading">{{ t('overviewGreeting') }}</h1>
        <p class="page-description">{{ t('overviewDescription') }}</p>
      </div>
      <button :disabled="busy" @click="emit('import')">
        <AppIcon name="upload" :size="17" />{{ t('importText') }}
      </button>
    </div>
    <div class="hero-card">
      <div class="hero-content">
        <span class="eyebrow accent"><span class="live-dot" />{{ t('desktopWorkspace') }}</span>
        <h2>{{ t('heroTitle') }}</h2>
        <p>{{ t('heroDescription') }}</p>
        <div class="button-row">
          <button class="primary" :disabled="busy" @click="model ? emit('record') : emit('navigate', 'settings')">
            <AppIcon :name="model ? 'mic' : 'sliders'" :size="18" />{{
              t(model ? 'startDictation' : 'setUpSpeech')
            }}</button
          ><button class="quiet" :disabled="busy" @click="emit('create')">
            {{ t('writeInstead') }}<AppIcon name="arrowRight" :size="16" />
          </button>
        </div>
      </div>
      <div class="hero-art" aria-hidden="true">
        <div class="wave-orbit">
          <div class="wave-symbol">
            <span
              v-for="(height, index) in [16, 30, 48, 32, 68, 94, 60, 42, 74, 54, 32, 48, 22]"
              :key="index"
              :style="{ height: `${height}px` }"
            />
          </div>
          <span class="orbit-label"><AppIcon name="lock" :size="13" />Support · {{ t('localBadge') }}</span>
        </div>
      </div>
    </div>
    <div class="stats-grid">
      <article class="stat-card">
        <div class="stat-label">
          <span>{{ t('totalNotes') }}</span><AppIcon name="note" :size="18" />
        </div>
        <strong>{{ number(notes.length) }}</strong><span class="stat-caption">{{ t('inYourLibrary') }}</span>
      </article>
      <article class="stat-card">
        <div class="stat-label">
          <span>{{ t('wordsCaptured') }}</span><AppIcon name="wave" :size="18" />
        </div>
        <strong>{{ number(totalWords) }}</strong><span class="stat-caption">{{ t('originalTextOnly') }}</span>
      </article>
      <article class="stat-card">
        <div class="stat-label">
          <span>{{ t('openReviews') }}</span><AppIcon name="ticket" :size="18" />
        </div>
        <strong>{{ number(workbench.tickets.filter((ticket) => ticket.status === 'open').length) }}</strong><button
          class="stat-link"
          @click="emit('navigate', 'tickets')"
        >
          {{ t('reviewIntakes') }}<AppIcon name="arrowUpRight" :size="13" />
        </button>
      </article>
      <article class="stat-card">
        <div class="stat-label">
          <span>{{ t('pendingHandoffs') }}</span><AppIcon name="mail" :size="18" />
        </div>
        <strong>{{ number(pending) }}</strong><button class="stat-link" @click="emit('navigate', 'delivery')">
          {{ t('viewOutbox') }}<AppIcon name="arrowUpRight" :size="13" />
        </button>
      </article>
    </div>
    <div class="overview-columns">
      <section class="panel recent-panel">
        <header class="panel-heading">
          <h2>{{ t('recentNotes') }}</h2>
          <button class="text-button" @click="emit('navigate', 'library')">
            {{ t('viewAll') }}<AppIcon name="arrowRight" :size="15" />
          </button>
        </header>
        <div v-if="!notes.length" class="empty-state compact">
          <span class="empty-icon"><AppIcon name="note" :size="28" /></span>
          <h3>{{ t('firstNoteTitle') }}</h3>
          <p>{{ t('firstNoteHint') }}</p>
          <button @click="emit('create')"><AppIcon name="plus" :size="16" />{{ t('newNote') }}</button>
        </div>
        <button v-for="note in notes.slice(0, 5)" :key="note.id" class="recent-note" @click="emit('select', note.id)">
          <span class="file-icon"><AppIcon :name="note.ai_text ? 'sparkles' : 'note'" :size="20" /></span
          ><span class="recent-note-body"
            ><strong dir="auto">{{ title(note) }}</strong
            ><span
              >{{ date(note.updated_at, { month: 'short', day: 'numeric' }) }}<span aria-hidden="true"> · </span
              >{{ words(wordCount(note.text, locale)) }}</span
            ></span
          ><span v-if="note.warning" class="badge warning">{{ t('needsReview') }}</span
          ><AppIcon name="chevronRight" :size="17" />
        </button>
      </section>
      <div class="overview-rail">
        <section class="panel setup-panel">
          <header class="panel-heading">
            <h2>{{ t('yourSetup') }}</h2>
            <AppIcon name="sliders" :size="18" />
          </header>
          <div class="setup-row">
            <span class="setup-check"><AppIcon name="check" :size="15" /></span>
            <div>
              <strong>{{ t('localWorkspace') }}</strong>
              <p>{{ t('encryptedStorage') }}</p>
            </div>
            <span class="badge success">{{ t('ready') }}</span>
          </div>
          <button class="setup-row" @click="emit('navigate', 'settings')">
            <span :class="model ? 'setup-check' : 'setup-number'"
              ><AppIcon v-if="model" name="check" :size="15" /><span v-else>{{ number(2) }}</span></span
            >
            <div>
              <strong>{{ t('speechModel') }}</strong>
              <p>
                <bdi>{{ model?.name ?? t('modelNotConfigured') }}</bdi>
              </p>
            </div>
            <AppIcon name="chevronRight" :size="16" />
          </button>
          <button class="setup-row" @click="emit('navigate', 'settings')">
            <span class="setup-number"><AppIcon name="sparkles" :size="15" /></span>
            <div>
              <strong>{{ t('optionalAi') }}</strong>
              <p>{{ t(workspace.settings.ai.enabled ? 'configured' : 'disabledByDefault') }}</p>
            </div>
            <AppIcon name="chevronRight" :size="16" />
          </button>
        </section>
        <section class="panel activity-panel">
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
    <div class="privacy-footnote">
      <AppIcon name="shield" :size="16" /><span>{{ t('privacyFootnote') }}</span>
    </div>
  </section>
</template>
