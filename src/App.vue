<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { invoke, isTauri } from './native';
const desktop = isTauri();
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { canSendToAi, selectedAiModel } from './domain/editor';
import { PROVIDER_NAMES, type AiAction, type AiRequest, type Note, type Settings } from './domain/types';
import { textDirection } from './domain/language';
import { duration, type Page } from './domain/workbench';
import { useFormat } from './composables/useFormat';
import { useValidationMessages } from './composables/useValidationMessages';
import { useWorkspace } from './composables/useWorkspace';
import { useWorkbench } from './composables/useWorkbench';
import AppIcon from './components/AppIcon.vue';
import BrandMark from './components/BrandMark.vue';
import ConfirmDialog from './components/ConfirmDialog.vue';
import CommandPalette from './components/CommandPalette.vue';
import SettingsPanel from './components/SettingsPanel.vue';
import BackupPanel from './components/BackupPanel.vue';
import OverviewView from './views/OverviewView.vue';
import LibraryView from './views/LibraryView.vue';
import EditorView from './views/EditorView.vue';
import TicketsView from './views/TicketsView.vue';
import KnowledgeView from './views/KnowledgeView.vue';
import DeliveryView from './views/DeliveryView.vue';
import HealthView from './views/HealthView.vue';

const { t, locale } = useI18n();
const { number } = useFormat();
useValidationMessages();
const w = useWorkspace(closeWindow);
const {
  data,
  language,
  draft,
  selected,
  error,
  loading,
  saving,
  pending,
  ready,
  dirty,
  closeBlocked,
  noteBusy,
  recordingActive,
} = w;
const wb = useWorkbench(w.fail);
const { data: workbench, loading: workbenchLoading, initialized: workbenchReady } = wb;
// The saved language is known only after the first attempt to open the workspace. No text appears before that.
const started = ref(false);
const page = ref<Page>('overview');
const viewDirty = ref(false);
const settingsDirty = ref(false);
const backupDirty = ref(false);
const settingsPanel = ref<InstanceType<typeof SettingsPanel>>();
const deliveryView = ref<InstanceType<typeof DeliveryView>>();
const pendingNavigation = shallowRef<(() => Promise<void>) | null>(null);
const discarding = ref(false);
const activeDraft = computed(() =>
  page.value === 'settings' ? settingsPanel.value : page.value === 'delivery' ? deliveryView.value : undefined,
);
const dialog = ref<'delete' | 'export' | 'ai' | null>(null);
const dialogNoteId = ref('');
const includeAi = ref(true);
const aiRequest = ref<AiRequest | null>(null);
const copied = ref<'text' | 'ai' | null>(null);
const palette = ref(false);
const intakeSource = ref<string | null>(null);
const now = ref(Date.now());
let copyTimer: ReturnType<typeof setTimeout> | undefined;
let clockTimer: ReturnType<typeof setInterval> | undefined;
const darkPreference = window.matchMedia('(prefers-color-scheme: dark)');
const systemDark = ref(darkPreference.matches);
const nav: { page: Page; key: string; icon: string }[] = [
  { page: 'overview', key: 'overview', icon: 'grid' },
  { page: 'workspace', key: 'dictation', icon: 'mic' },
  { page: 'library', key: 'library', icon: 'library' },
  { page: 'tickets', key: 'intakes', icon: 'ticket' },
  { page: 'knowledge', key: 'knowledge', icon: 'book' },
  { page: 'delivery', key: 'handoffs', icon: 'mail' },
];
const needsWorkbench = computed(() => ['overview', 'tickets', 'knowledge', 'delivery', 'health'].includes(page.value));
const currentTitle = computed(() =>
  t(nav.find((item) => item.page === page.value)?.key ?? (page.value === 'health' ? 'systemHealth' : 'settings')),
);
const openReviews = computed(() => workbench.value.tickets.filter((ticket) => ticket.status === 'open').length);
const aiAvailable = computed(
  () =>
    !!data.value &&
    !noteBusy.value &&
    !pending.value &&
    !dialog.value &&
    canSendToAi(data.value.settings, draft.value.text) &&
    !!selectedAiModel(data.value.settings) &&
    data.value.credentials[data.value.settings.ai.provider] === 'saved',
);
const speechReady = computed(() => {
  if (!data.value) return false;
  const model = data.value.models.find((item) => item.id === data.value!.settings.model_id);
  return (
    !!model &&
    (model.multilingual || data.value.settings.speech_language === 'en') &&
    data.value.supported_speech_languages.includes(data.value.settings.speech_language)
  );
});
const errorMessage = computed(() => {
  const code = error.value?.code ?? '';
  if (code === 'settings_draft') return t('settingsDraft');
  if (code === 'busy') return t('errorBusy');
  if (['vault_locked', 'data_key_missing'].includes(code)) return t('errorVault');
  if (
    [
      'speech_model_required',
      'invalid_model',
      'unsupported_language',
      'language_unsupported',
      'transcription_failed',
    ].includes(code)
  )
    return t('errorModel');
  if (code === 'conflict') return t('errorConflict');
  if (['ai_failed', 'ai_timeout', 'key_required', 'invalid_key', 'model_required', 'consent_required'].includes(code))
    return t('errorAi');
  if (['microphone', 'audio_format'].includes(code)) return t('errorMicrophone');
  if (['text_limit', 'ai_output_limit', 'recording_limit', 'audio_backpressure', 'audio_overflow'].includes(code))
    return t('errorLimit');
  if (['history_full', 'workspace_limit'].includes(code)) return t('errorCapacity');
  if (code === 'invalid_document') return t('errorDocument');
  if (code === 'export_failed') return t('errorExport');
  if (
    [
      'route_missing',
      'route_revoked',
      'invalid_route',
      'invalid_address',
      'routing_conflict',
      'invalid_smtp',
      'smtp_disabled',
      'smtp_tls',
      'smtp_test_failed',
    ].includes(code)
  )
    return t('errorRouting');
  if (['invalid_backup', 'backup_password', 'backup_failed', 'backup_unlock_failed', 'backup_limit'].includes(code))
    return t('errorBackup');
  if (['invalid_evidence', 'invalid_report', 'review_required', 'handoff_pending'].includes(code))
    return t('errorReview');
  return t('errorGeneral');
});
function updateSystemTheme(event: MediaQueryListEvent) {
  systemDark.value = event.matches;
}
function keydown(event: KeyboardEvent) {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || !ready.value || document.querySelector('dialog[open]'))
    return;
  // Non-Latin layouts (Russian, Ukrainian) report translated characters; use the physical key.
  const letter = /^[a-z]$/i.test(event.key)
    ? event.key.toLowerCase()
    : event.code.startsWith('Key')
      ? event.code.slice(3).toLowerCase()
      : '';
  if (letter === 'k') {
    event.preventDefault();
    palette.value = true;
  }
  // A held Ctrl/Cmd+N must not create one note per auto-repeat.
  if (letter === 'n' && !event.shiftKey && !event.repeat) {
    event.preventDefault();
    void newNote();
  }
}
onMounted(() => {
  darkPreference.addEventListener('change', updateSystemTheme);
  document.addEventListener('keydown', keydown);
  clockTimer = setInterval(() => {
    now.value = Date.now();
  }, 30_000);
  void initialize();
});
onBeforeUnmount(() => {
  clearTimeout(copyTimer);
  clearInterval(clockTimer);
  darkPreference.removeEventListener('change', updateSystemTheme);
  document.removeEventListener('keydown', keydown);
});
watch([viewDirty, settingsDirty, backupDirty, dialog, pendingNavigation], () => {
  closeBlocked.value =
    viewDirty.value ||
    settingsDirty.value ||
    backupDirty.value ||
    dialog.value !== null ||
    pendingNavigation.value !== null;
  if (!closeBlocked.value && error.value?.code === 'settings_draft') error.value = null;
});
watch(
  language,
  (value) => {
    locale.value = value;
    document.documentElement.lang = value;
    document.documentElement.dir = textDirection(value);
  },
  { immediate: true },
);
watch(
  () => [data.value?.settings.theme, systemDark.value],
  () => {
    const theme = data.value?.settings.theme ?? 'system';
    document.documentElement.dataset.theme = theme === 'system' ? (systemDark.value ? 'dark' : 'light') : theme;
  },
  { immediate: true },
);
async function initialize() {
  await w.initialize();
  started.value = true;
  if (ready.value) await wb.initialize();
}
function navigationAllowed(continuation?: () => Promise<void>) {
  if (closeBlocked.value) {
    if (
      continuation &&
      activeDraft.value?.canDiscard &&
      !backupDirty.value &&
      !dialog.value &&
      !pendingNavigation.value
    ) {
      if (activeDraft.value.busy) w.fail({ code: 'busy', message: t('errorBusy') });
      else pendingNavigation.value = continuation;
      return false;
    }
    w.fail({ code: 'settings_draft', message: t('settingsDraft') });
    return false;
  }
  return true;
}
async function discardAndContinue() {
  if (discarding.value || !pendingNavigation.value) return;
  const continuation = pendingNavigation.value;
  discarding.value = true;
  try {
    await activeDraft.value?.discardChanges();
    pendingNavigation.value = null;
    await nextTick();
    await continuation();
  } catch (value) {
    pendingNavigation.value = null;
    w.fail(value);
  } finally {
    discarding.value = false;
  }
}
async function changePage(value: Page) {
  if (value === page.value) return;
  if (!navigationAllowed(() => changePage(value))) return;
  try {
    await w.flush();
    page.value = value;
  } catch (error) {
    w.fail(error);
  }
}
async function closeWindow(quit: boolean) {
  if (!navigationAllowed(() => closeWindow(quit))) return;
  await w.close(quit);
}
async function selectNote(id: string) {
  if (!navigationAllowed(() => selectNote(id))) return;
  try {
    await w.selectNote(id);
    page.value = 'workspace';
  } catch (error) {
    w.fail(error);
  }
}
async function newNote() {
  if (!navigationAllowed(newNote)) return;
  await w.perform(async () => {
    await w.newNote();
    page.value = 'workspace';
  });
}
async function record() {
  if (!navigationAllowed(record)) return;
  if (!speechReady.value) {
    await changePage('settings');
    return;
  }
  if (recordingActive.value) {
    page.value = 'workspace';
    return;
  }
  await w.perform(async () => {
    // Rust creates the note for a new dictation, and removes it if capture never starts.
    if (page.value === 'workspace' && selected.value) await w.startRecording();
    else await w.startRecording(null);
    page.value = 'workspace';
  });
}
async function copy(kind: 'text' | 'ai') {
  try {
    await writeText(kind === 'text' ? draft.value.text : (selected.value?.ai_text ?? ''));
    copied.value = kind;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.value = null;
    }, 1600);
  } catch (error) {
    w.fail(error);
  }
}
async function openDialog(kind: 'delete' | 'export', id = draft.value.id) {
  await w.perform(async () => {
    await w.flush();
    dialogNoteId.value = id;
    dialog.value = kind;
  });
}
async function confirmDelete() {
  await w.perform(async () => {
    await w.removeNote(dialogNoteId.value);
    dialog.value = null;
  });
}
async function confirmExport() {
  await w.perform(async () => {
    await invoke('export_note', { id: dialogNoteId.value, includeAi: includeAi.value });
    dialog.value = null;
  });
}
async function openAi(action: AiAction, language: string) {
  await w.perform(async () => {
    await w.flush();
    if (!data.value) return;
    aiRequest.value = {
      provider: data.value.settings.ai.provider,
      model: selectedAiModel(data.value.settings),
      note_id: draft.value.id,
      revision: draft.value.baseRevision,
      action,
      target_language: language,
      consent: true,
    };
    dialog.value = 'ai';
  });
}
async function confirmAi() {
  const request = aiRequest.value;
  if (!request) return;
  dialog.value = null;
  await w.perform(() => w.processNote(request));
}
async function stop(abort = false) {
  try {
    await invoke('stop_recording', { abort });
  } catch (error) {
    w.fail(error);
  }
}
async function cancelAi() {
  try {
    await invoke('cancel_ai');
  } catch (error) {
    w.fail(error);
  }
}
function savedSettings(settings: Settings) {
  if (data.value) data.value.settings = settings;
}
async function importText() {
  if (!navigationAllowed(importText)) return;
  await w.perform(async () => {
    await w.flush();
    const imported = await invoke<boolean>('import_text', { destination: 'notes', language: locale.value });
    if (imported) {
      await w.refresh();
      page.value = 'library';
    }
  });
}
async function flags(note: Note | null, flag: 'pinned' | 'archived') {
  if (!note) return;
  await w.perform(async () => {
    await w.flush();
    const current = data.value?.notes.find((item) => item.id === note.id);
    if (!current) return;
    await invoke('set_note_flags', {
      flags: {
        id: current.id,
        revision: current.revision,
        pinned: flag === 'pinned' ? !current.pinned : current.pinned,
        archived: flag === 'archived' ? !current.archived : current.archived,
      },
    });
    await w.refresh();
  });
}
async function intake() {
  if (!navigationAllowed()) return;
  await w.perform(async () => {
    await w.flush();
    intakeSource.value = draft.value.id;
    page.value = 'tickets';
  });
}
function refreshWorkbench() {
  void wb.refresh().catch(w.fail);
}
async function refreshAll() {
  try {
    await w.refresh();
    await wb.refresh();
  } catch (error) {
    w.fail(error);
  }
}
</script>
<template>
  <div v-if="!started" class="boot-screen" aria-busy="true">
    <span class="brand-mark large"><BrandMark :size="36" /></span>
    <h1>Support</h1>
    <span class="spinner" />
  </div>
  <div v-else class="app-shell">
    <a class="skip-link" href="#main-content">{{ t('skipToContent') }}</a>
    <aside class="sidebar" :aria-label="t('mainNavigation')">
      <div class="brand">
        <span class="brand-mark"><BrandMark :size="24" /></span
        ><strong lang="en" dir="ltr">Support<span class="brand-dot">.</span></strong
        ><span class="version">1.0</span>
      </div>
      <button class="primary new-note-button" :disabled="!ready || pending" @click="newNote">
        <AppIcon name="plus" :size="18" /><span>{{ t('newNote') }}</span
        ><kbd>N</kbd>
      </button>
      <span class="nav-caption">{{ t('workspaceLabel') }}</span>
      <nav class="main-nav">
        <button
          v-for="item in nav"
          :key="item.page"
          :class="{ active: page === item.page }"
          :aria-current="page === item.page ? 'page' : undefined"
          :disabled="!ready"
          @click="changePage(item.page)"
        >
          <AppIcon :name="item.icon" :size="19" /><span>{{ t(item.key) }}</span
          ><span v-if="item.page === 'tickets' && openReviews" class="nav-count">{{ number(openReviews) }}</span>
        </button>
      </nav>
      <div class="sidebar-bottom">
        <nav class="main-nav secondary-nav">
          <button
            :class="{ active: page === 'health' }"
            :aria-current="page === 'health' ? 'page' : undefined"
            :disabled="!ready"
            @click="changePage('health')"
          >
            <AppIcon name="activity" :size="19" /><span>{{ t('systemHealth') }}</span></button
          ><button
            :class="{ active: page === 'settings' }"
            :aria-current="page === 'settings' ? 'page' : undefined"
            :disabled="!ready"
            @click="changePage('settings')"
          >
            <AppIcon name="settings" :size="19" /><span>{{ t('settings') }}</span>
          </button>
        </nav>
        <div class="local-card">
          <span class="local-card-icon"><AppIcon name="shield" :size="21" /></span>
          <div>
            <strong>{{ t('localFirst') }}</strong>
            <p>{{ t('noAccountNeeded') }}</p>
          </div>
        </div>
        <button class="quit-button" @click="closeWindow(true).catch(w.fail)">
          <AppIcon name="logout" :size="16" />{{ t('quit') }}
        </button>
      </div>
    </aside>
    <div class="main-shell">
      <header class="topbar">
        <div class="breadcrumb">
          <span>Support</span><span aria-hidden="true">/</span><strong>{{ currentTitle }}</strong>
        </div>
        <div class="topbar-actions">
          <span class="desktop-badge"><span class="live-dot" />{{ t(desktop ? 'desktopMode' : 'browserPreview') }}</span
          ><button class="command-trigger" :disabled="!ready" @click="palette = true">
            <AppIcon name="search" :size="16" /><span>{{ t('quickSearch') }}</span
            ><kbd>⌘ / Ctrl K</kbd>
          </button>
        </div>
      </header>
      <main id="main-content" class="main-view" tabindex="-1">
        <div v-if="error" role="alert" class="error-banner">
          <AppIcon name="alert" :size="22" />
          <div>
            <strong>{{ t('errorTitle') }}</strong>
            <p>{{ errorMessage }}</p>
            <details>
              <summary>{{ t('details') }}</summary>
              <p lang="en" dir="ltr">{{ error.code }}: {{ error.message }}</p>
            </details>
            <div v-if="error.code === 'conflict' && dirty" class="button-row">
              <button @click="copy('text')">{{ t('copy') }}</button><button @click="w.discardDraft">
                {{ t('discard') }}
              </button>
            </div>
          </div>
          <button class="icon-button" :aria-label="t('dismiss')" @click="error = null"><AppIcon name="close" /></button>
        </div>
        <div v-if="loading && !ready" class="boot-screen">
          <span class="brand-mark large"><BrandMark :size="36" /></span>
          <h1>Support</h1>
          <p>{{ t('loading') }}</p>
          <span class="spinner" />
        </div>
        <div v-else-if="!ready" class="boot-screen">
          <span class="empty-icon"><AppIcon name="shield" :size="38" /></span>
          <h1>Support</h1>
          <p>{{ t(desktop ? 'errorVault' : 'browserHint') }}</p>
          <button class="primary" @click="initialize">{{ t('retry') }}</button>
        </div>
        <template v-else-if="data">
          <div v-if="needsWorkbench && !workbenchReady" class="boot-screen">
            <AppIcon name="shield" :size="34" />
            <p>{{ t(workbenchLoading ? 'loading' : 'errorGeneral') }}</p>
            <button v-if="!workbenchLoading" @click="wb.initialize">{{ t('retry') }}</button>
          </div>
          <OverviewView
            v-else-if="page === 'overview'"
            :workspace="data"
            :workbench="workbench"
            :now="now"
            :busy="pending || recordingActive"
            @navigate="changePage"
            @select="selectNote"
            @record="record"
            @create="newNote"
            @import="importText"
          />
          <EditorView
            v-else-if="page === 'workspace'"
            :workspace="data"
            :draft="draft"
            :selected="selected"
            :busy="noteBusy || dialog === 'ai'"
            :saving="saving"
            :dirty="dirty"
            :pending="pending"
            :ai-available="aiAvailable"
            :copied="copied"
            @title="draft.title = $event"
            @text="draft.text = $event"
            @copy="copy"
            @export="openDialog('export')"
            @delete="openDialog('delete')"
            @ai="openAi"
            @cancel-ai="cancelAi"
            @create="newNote"
            @settings="changePage('settings')"
            @intake="intake"
            @flags="flags(selected, $event)"
          />
          <LibraryView
            v-else-if="page === 'library'"
            :notes="data.notes"
            :busy="pending || noteBusy"
            @select="selectNote"
            @create="newNote"
            @import="importText"
            @flags="flags"
            @delete="openDialog('delete', $event)"
          />
          <TicketsView
            v-else-if="page === 'tickets'"
            :workbench="workbench"
            :notes="data.notes"
            :source-id="intakeSource"
            @consumed="intakeSource = null"
            @error="w.fail"
            @reload="refreshWorkbench"
            @dirty="viewDirty = $event"
            @settings="changePage('delivery')"
          />
          <KnowledgeView
            v-else-if="page === 'knowledge'"
            :documents="workbench.documents"
            @error="w.fail"
            @reload="refreshWorkbench"
            @dirty="viewDirty = $event"
          />
          <DeliveryView
            ref="deliveryView"
            v-else-if="page === 'delivery'"
            :workbench="workbench"
            @error="w.fail"
            @reload="refreshWorkbench"
            @dirty="viewDirty = $event"
          />
          <HealthView
            v-else-if="page === 'health'"
            :workspace="data"
            :workbench="workbench"
            @navigate="changePage"
            @refresh="refreshAll"
          />
          <div v-else class="settings-container">
            <SettingsPanel
              ref="settingsPanel"
              :settings="data.settings"
              :models="data.models"
              :credentials="data.credentials"
              :supported="data.supported_speech_languages"
              :speech-busy="recordingActive"
              :ai-busy="!!data.ai_note_id"
              :shortcut-available="data.shortcut_available"
              @saved="savedSettings"
              @reload="refreshAll"
              @error="w.fail"
              @dirty="settingsDirty = $event"
            /><BackupPanel @error="w.fail" @reload="refreshAll" @dirty="backupDirty = $event" />
          </div>
        </template>
      </main>
      <footer v-if="ready && data" class="capture-bar" :class="{ 'is-recording': recordingActive }">
        <div class="capture-info">
          <span class="capture-indicator" :class="{ listening: recordingActive }"
            ><AppIcon name="mic" :size="19"
          /></span>
          <div>
            <strong
              >{{ t(data.recording.phase)
              }}<span v-if="recordingActive" class="elapsed">{{ duration(data.recording.elapsed_ms) }}</span></strong
            >
            <p>{{ recordingActive ? t('captureLimit') : t('capturePrivacy') }}</p>
          </div>
        </div>
        <div
          v-if="recordingActive"
          class="audio-meter"
          role="meter"
          :aria-label="t('microphone')"
          :aria-valuenow="Math.round(data.recording.level * 100)"
          :aria-valuemin="0"
          :aria-valuemax="100"
        >
          <span :style="{ width: `${Math.min(1, Math.max(0, data.recording.level)) * 100}%` }" />
        </div>
        <div class="capture-controls">
          <span v-if="!recordingActive" class="shortcut-hint"
            ><kbd>⌘ / Ctrl</kbd><kbd>⇧</kbd><kbd>{{ t('spaceKey') }}</kbd></span
          ><button
            v-if="recordingActive"
            class="icon-button"
            :disabled="data.recording.phase === 'finalizing'"
            :aria-label="t('cancelCapture')"
            @click="stop(true)"
          >
            <AppIcon name="close" /></button
          ><button
            v-if="recordingActive"
            class="record-button active"
            :disabled="data.recording.phase === 'finalizing'"
            @click="stop()"
          >
            <AppIcon name="stop" :size="16" />{{ t('stop') }}</button
          ><button v-else class="record-button" :disabled="pending || noteBusy" @click="record">
            <AppIcon name="mic" :size="17" />{{ t(speechReady ? 'record' : 'setUpSpeech') }}
          </button>
        </div>
      </footer>
    </div>
    <CommandPalette
      v-if="palette && data"
      :notes="data.notes"
      @close="palette = false"
      @navigate="changePage"
      @select="selectNote"
      @create="newNote"
      @record="record"
    />
    <ConfirmDialog
      v-if="pendingNavigation"
      :title="t('unsavedChanges')"
      :confirm-label="t('discard')"
      :busy="discarding"
      danger
      @cancel="pendingNavigation = null"
      @confirm="discardAndContinue"
      ><p>{{ t('discardChangesHint') }}</p></ConfirmDialog
    >
    <ConfirmDialog
      v-if="dialog === 'delete'"
      :title="t('deleteTitle')"
      :confirm-label="t('delete')"
      :busy="pending"
      danger
      @cancel="dialog = null"
      @confirm="confirmDelete"
      ><p>{{ t('deleteHint') }}</p></ConfirmDialog
    >
    <ConfirmDialog
      v-if="dialog === 'export'"
      :title="t('exportTitle')"
      :confirm-label="t('export')"
      :busy="pending"
      @cancel="dialog = null"
      @confirm="confirmExport"
      ><p>{{ t('exportHint') }}</p>
      <label class="check-row"><input v-model="includeAi" type="checkbox" />{{ t('includeAi') }}</label></ConfirmDialog
    >
    <ConfirmDialog
      v-if="dialog === 'ai' && aiRequest"
      :title="t('consentTitle', { provider: PROVIDER_NAMES[aiRequest.provider] })"
      :confirm-label="t('send')"
      :busy="pending"
      @cancel="dialog = null"
      @confirm="confirmAi"
      ><p>{{ t('consentHint') }}</p>
      <p class="model-chip">{{ aiRequest.model }}</p></ConfirmDialog
    >
  </div>
</template>
