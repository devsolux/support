<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { invoke } from '../native';
import { useI18n } from 'vue-i18n';
import {
  LANGUAGE_NAMES,
  PROVIDERS,
  PROVIDER_NAMES,
  SPEECH_LANGUAGES,
  UI_LANGUAGE_NAMES,
  UI_LOCALES,
} from '../domain/types';
import type { AiProvider, CredentialStatus, ModelInfo, Settings, SpeechLanguage, UiLocale } from '../domain/types';
import { textDirection } from '../domain/language';
import { sameSettings } from '../domain/settings';
import { SETTINGS_PANES, type SettingsPane } from '../domain/workbench';
import { useFormat } from '../composables/useFormat';
import AppIcon from './AppIcon.vue';
import TelephonyPanel from './TelephonyPanel.vue';
import ConfirmDialog from './ConfirmDialog.vue';

// Every part stays mounted, so an unsaved edit survives a look at another one.
const pane = defineModel<SettingsPane>('pane', { default: 'general' });
const props = defineProps<{
  version: string;
  settings: Settings;
  models: ModelInfo[];
  credentials: Record<AiProvider, CredentialStatus>;
  supported: SpeechLanguage[];
  speechBusy: boolean;
  aiBusy: boolean;
  shortcutAvailable: boolean;
}>();
const emit = defineEmits<{ saved: [value: Settings]; reload: []; error: [value: unknown]; dirty: [value: boolean] }>();
const { t, locale } = useI18n();
const id = useId();
const { number } = useFormat();
const clone = (value: Settings): Settings => JSON.parse(JSON.stringify(value)) as Settings;
const draft = ref(clone(props.settings));
const baseline = ref(clone(props.settings));
const telephonyPanel = ref<InstanceType<typeof TelephonyPanel>>();
const apiKey = ref('');
const devices = ref<string[]>([]);
const busy = ref(false);
const telephonyDirty = ref(false);
const importing = ref(false);
const removeModelDialog = ref(false);
// A message key, so that a notice follows a change of the language.
const notice = ref<'' | 'settingsSaved' | 'keySaved'>('');
const language = ref(props.settings.ui_locale);
const languageBusy = ref(false);
const settingsChanged = computed(() => !sameSettings(draft.value, baseline.value));
const generalDirty = computed(
  () => settingsChanged.value || apiKey.value.length > 0 || removeModelDialog.value || busy.value,
);
const dirty = computed(() => telephonyDirty.value || generalDirty.value || languageBusy.value);
const selectedModel = computed(() => props.models.find((model) => model.id === draft.value.model_id));
const selectedModelKey = computed(() => `${draft.value.ai.provider}_model` as const);
const paneName = computed((): Record<SettingsPane, string> => ({
  general: t('general'),
  dictation: t('dictation'),
  ai: t('aiShort'),
  telephony: t('telephony'),
  backup: t('backup'),
}));
// A key and a connection have their own save buttons, so their part is marked when they wait there.
function unsavedPane(item: SettingsPane) {
  return (item === 'ai' && !!apiKey.value) || (item === 'telephony' && telephonyDirty.value);
}
const keyStatus = computed(() => props.credentials[draft.value.ai.provider]);
watch(dirty, (value) => emit('dirty', value), { immediate: true });
watch(
  () => props.settings,
  (value) => receive(value),
);
function receive(value: Settings) {
  // The language is saved on its own and never belongs to the unsaved edits.
  if (settingsChanged.value) draft.value.ui_locale = value.ui_locale;
  else draft.value = clone(value);
  baseline.value = clone(value);
  if (!languageBusy.value) language.value = value.ui_locale;
}
watch(
  [draft, apiKey],
  () => {
    if (settingsChanged.value || apiKey.value) notice.value = '';
  },
  { deep: true, flush: 'sync' },
);
watch(
  () => draft.value.ai.provider,
  () => {
    apiKey.value = '';
    notice.value = '';
  },
);
onBeforeUnmount(() => {
  apiKey.value = '';
  emit('dirty', false);
});
async function run(operation: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  notice.value = '';
  try {
    await operation();
  } catch (error) {
    emit('error', error);
  } finally {
    busy.value = false;
  }
}
async function refreshDevices() {
  devices.value = await invoke<string[]>('audio_devices');
}
onMounted(() => {
  void refreshDevices().catch((error) => emit('error', error));
});
// A new language applies at once. It is saved on top of the last saved settings, so other edits stay as they are.
async function saveLanguage() {
  if (languageBusy.value) return;
  languageBusy.value = true;
  try {
    let choice;
    do {
      choice = language.value;
      const saved = await invoke<Settings>('save_settings', {
        settings: { ...clone(baseline.value), ui_locale: choice },
      });
      receive(saved);
      emit('saved', saved);
    } while (language.value !== choice);
  } catch (error) {
    emit('error', error);
  } finally {
    languageBusy.value = false;
    language.value = baseline.value.ui_locale;
  }
}
// A browser cannot focus an invalid field in a hidden part and would drop the submit without a word.
function showInvalid(event: Event) {
  const field = event.target as HTMLInputElement;
  const target = field.closest<HTMLElement>('[data-pane]')?.dataset.pane as SettingsPane | undefined;
  if (!target || target === pane.value) return;
  event.preventDefault();
  pane.value = target;
  void nextTick(() => field.reportValidity());
}
async function apply() {
  await run(async () => {
    const saved = await invoke<Settings>('save_settings', { settings: clone(draft.value) });
    baseline.value = clone(saved);
    draft.value = clone(saved);
    emit('saved', saved);
    notice.value = 'settingsSaved';
  });
}
function discard() {
  draft.value = clone(baseline.value);
  apiKey.value = '';
  notice.value = '';
}
async function discardChanges() {
  if (busy.value || languageBusy.value || telephonyPanel.value?.busy)
    throw { code: 'busy', message: 'An operation is still running.' };
  if (telephonyDirty.value) await telephonyPanel.value?.discardChanges();
  discard();
}
defineExpose({
  discardChanges,
  busy: computed(() => busy.value || languageBusy.value || !!telephonyPanel.value?.busy),
  canDiscard: computed(() => !removeModelDialog.value),
});
async function importModel() {
  await run(async () => {
    importing.value = true;
    try {
      const model = await invoke<ModelInfo | null>('import_model');
      if (model) {
        draft.value.model_id = model.id;
        emit('reload');
      }
    } finally {
      importing.value = false;
    }
  });
}
async function removeModel() {
  await run(async () => {
    if (!draft.value.model_id) return;
    await invoke('delete_model', { id: draft.value.model_id });
    draft.value.model_id = null;
    removeModelDialog.value = false;
    emit('reload');
  });
}
async function saveKey() {
  const provider = draft.value.ai.provider;
  const key = apiKey.value;
  apiKey.value = '';
  await run(async () => {
    await invoke('save_provider_key', { provider, key });
    emit('reload');
    notice.value = 'keySaved';
  });
}
async function removeKey() {
  await run(async () => {
    await invoke('remove_provider_key', { provider: draft.value.ai.provider });
    emit('reload');
  });
}
</script>
<template>
  <section class="page settings-view" aria-labelledby="settings-heading">
    <div class="page-heading">
      <h1 id="settings-heading">{{ t('settings') }}</h1>
      <div v-show="generalDirty || !['telephony', 'backup'].includes(pane)" class="settings-actions">
        <p role="status" class="help">{{ notice ? t(notice) : generalDirty ? t('unsaved') : '' }}</p>
        <button type="button" :disabled="busy || !generalDirty" @click="discard">{{ t('discard') }}</button><button
          class="primary"
          type="submit"
          form="settings-form"
          :disabled="busy || languageBusy || !settingsChanged"
        >
          {{ t('save') }}
        </button>
      </div>
    </div>
    <nav class="segmented settings-panes" :aria-label="t('settings')">
      <button
        v-for="item in SETTINGS_PANES"
        :key="item"
        type="button"
        :aria-current="pane === item ? 'page' : undefined"
        @click="pane = item"
      >
        {{ paneName[item] }}<span v-if="unsavedPane(item)" class="unsaved-dot" role="img" :aria-label="t('unsaved')" />
      </button>
    </nav>
    <form
      v-show="!['telephony', 'backup'].includes(pane)"
      id="settings-form"
      class="settings-form"
      @submit.prevent="apply"
      @invalid.capture="showInvalid"
    >
      <div v-show="pane === 'general'" class="settings-pane" data-pane="general">
        <fieldset :disabled="busy" :aria-labelledby="`${id}-appearance`">
          <h2 :id="`${id}-appearance`">{{ t('appearance') }}</h2>
          <div class="setting-rows">
            <label class="setting-row"
              ><span class="setting-name">{{ t('interfaceLanguage') }}</span
              ><select
                v-model="language"
                aria-describedby="language-help"
                :aria-busy="languageBusy"
                @change="saveLanguage"
              >
                <option value="auto">{{ t('automatic') }}</option>
                <option v-for="code in UI_LOCALES" :key="code" :value="code" :lang="code" :dir="textDirection(code)">
                  {{ UI_LANGUAGE_NAMES[code] }}
                </option>
              </select></label
            >
            <div id="language-help" class="help">
              <i18n-t v-if="settings.ui_locale === 'auto'" keypath="activeLanguage" tag="p" role="status" scope="global"
                ><template #language
                  ><bdi :lang="locale">{{ UI_LANGUAGE_NAMES[locale as UiLocale] }}</bdi></template
                ></i18n-t
              >
              <p>{{ t('languageHint') }}</p>
            </div>
            <label class="setting-row"
              ><span class="setting-name">{{ t('theme') }}</span
              ><select v-model="draft.theme">
                <option v-for="theme in ['system', 'light', 'dark']" :key="theme" :value="theme">{{ t(theme) }}</option>
              </select></label
            >
            <label class="setting-row"
              ><span class="setting-name">{{ t('closeToTray') }}</span
              ><input v-model="draft.close_to_tray" type="checkbox" class="switch"
            /></label>
          </div>
        </fieldset>
        <p class="help">{{ t('version', { version }) }}</p>
      </div>
      <div v-show="pane === 'dictation'" class="settings-pane" data-pane="dictation">
        <fieldset :disabled="busy" :aria-labelledby="`${id}-speech`">
          <h2 :id="`${id}-speech`">{{ t('speech') }}</h2>
          <p class="help">{{ t('modelHint') }}</p>
          <div class="setting-rows">
            <label class="setting-row"
              ><span class="setting-name">{{ t('model') }}</span
              ><select v-model="draft.model_id">
                <option :value="null">{{ t('chooseModel') }}</option>
                <option v-for="model in models" :key="model.id" :value="model.id" dir="auto">
                  {{ model.name }} ·
                  {{ number(Math.round(model.size_bytes / 1048576), { style: 'unit', unit: 'megabyte' }) }} ·
                  {{ t(model.multilingual ? 'manyLanguages' : 'englishOnly') }}
                </option>
              </select></label
            >
          </div>
          <div class="button-row">
            <button type="button" :disabled="speechBusy" @click="importModel">
              <AppIcon name="plus" :size="16" />{{ t('importModel') }}</button
            ><button type="button" :disabled="!draft.model_id || speechBusy" @click="removeModelDialog = true">
              {{ t('removeModel') }}
            </button>
          </div>
          <p v-if="importing" role="status" class="help">{{ t('importing') }}</p>
        </fieldset>
        <fieldset :disabled="busy" :aria-labelledby="`${id}-dictation`">
          <h2 :id="`${id}-dictation`">{{ t('dictation') }}</h2>
          <div class="setting-rows">
            <label class="setting-row"
              ><span class="setting-name">{{ t('speechLanguage') }}</span
              ><select v-model="draft.speech_language">
                <option
                  v-for="code in SPEECH_LANGUAGES"
                  :key="code"
                  :value="code"
                  :disabled="
                    !supported.includes(code) || (!!selectedModel && !selectedModel.multilingual && code !== 'en')
                  "
                >
                  {{ code === 'multi' ? t('multilingual') : LANGUAGE_NAMES[code] }}
                </option>
              </select></label
            >
            <label class="setting-row"
              ><span class="setting-name">{{ t('microphone') }}</span
              ><select v-model="draft.audio_device">
                <option :value="null">{{ t('defaultDevice') }}</option>
                <option v-for="device in devices" :key="device" :value="device" dir="auto">{{ device }}</option>
                <option
                  v-if="draft.audio_device && !devices.includes(draft.audio_device)"
                  :value="draft.audio_device"
                  dir="auto"
                >
                  {{ draft.audio_device }}
                </option>
              </select></label
            >
            <label class="setting-row"
              ><span class="setting-name">{{ t('threshold') }}</span
              ><span class="setting-value">{{ number(draft.speech_threshold, { minimumFractionDigits: 3 }) }}</span
              ><input
                v-model.number="draft.speech_threshold"
                type="range"
                min="0.001"
                max="0.1"
                step="0.001"
                aria-describedby="threshold-help"
            /></label>
            <p id="threshold-help" class="help">{{ t('thresholdHint') }}</p>
            <label class="setting-row"
              ><span class="setting-name">{{ t('copyAutomatically') }}</span
              ><input v-model="draft.auto_copy" type="checkbox" class="switch" aria-describedby="copy-help"
            /></label>
            <p id="copy-help" class="help">{{ t('copyHint') }}</p>
          </div>
          <div class="button-row">
            <button type="button" @click="run(refreshDevices)">{{ t('refreshDevices') }}</button>
          </div>
        </fieldset>
        <p class="help">{{ t(shortcutAvailable ? 'shortcut' : 'shortcutUnavailable') }}</p>
      </div>
      <div v-show="pane === 'ai'" class="settings-pane" data-pane="ai">
        <fieldset :disabled="busy" :aria-labelledby="`${id}-cloudAi`">
          <h2 :id="`${id}-cloudAi`">{{ t('cloudAi') }}</h2>
          <p id="cloud-help" class="help">{{ t('cloudHint') }}</p>
          <div class="setting-rows">
            <label class="setting-row"
              ><span class="setting-name">{{ t('enableAi') }}</span
              ><input v-model="draft.ai.enabled" type="checkbox" class="switch" aria-describedby="cloud-help"
            /></label>
            <label class="setting-row"
              ><span class="setting-name">{{ t('provider') }}</span
              ><select v-model="draft.ai.provider">
                <option v-for="provider in PROVIDERS" :key="provider" :value="provider">
                  {{ PROVIDER_NAMES[provider] }}
                </option>
              </select></label
            >
            <label class="setting-row"
              ><span class="setting-name">{{ t('modelId') }}</span
              ><input
                v-model.trim="draft.ai[selectedModelKey]"
                type="text"
                dir="ltr"
                :required="draft.ai.enabled"
                maxlength="200"
                autocomplete="off"
                spellcheck="false"
                aria-describedby="model-id-help"
            /></label>
            <p id="model-id-help" class="help">{{ t('modelIdHint') }}</p>
          </div>
        </fieldset>
        <fieldset :disabled="busy" :aria-labelledby="`${id}-providerKey`">
          <h2 :id="`${id}-providerKey`">{{ t('providerKey') }}</h2>
          <p id="key-help" class="help">{{ t('keyHint') }}</p>
          <div class="setting-rows">
            <label class="setting-row" for="provider-key"
              ><span class="setting-name"
                ><bdi>{{ PROVIDER_NAMES[draft.ai.provider] }}</bdi></span
              ><span class="badge" :class="{ success: keyStatus === 'saved', warning: keyStatus === 'locked' }">{{
                t(keyStatus === 'saved' ? 'keySaved' : keyStatus === 'locked' ? 'keyLocked' : 'keyMissing')
              }}</span
              ><input
                id="provider-key"
                v-model="apiKey"
                type="password"
                dir="ltr"
                maxlength="4096"
                autocomplete="new-password"
                spellcheck="false"
                :aria-label="t('providerKey')"
                :disabled="aiBusy"
                aria-describedby="key-help"
            /></label>
          </div>
          <div class="button-row">
            <button type="button" :disabled="!apiKey.trim() || aiBusy" @click="saveKey">
              {{ t('saveKey') }}</button><button
              type="button"
              :disabled="keyStatus !== 'saved' || aiBusy"
              @click="removeKey"
            >
              {{ t('removeKey') }}
            </button>
          </div>
        </fieldset>
      </div>
    </form>
    <TelephonyPanel v-show="pane === 'telephony'" ref="telephonyPanel" @dirty="telephonyDirty = $event" />
    <div v-show="pane === 'backup'"><slot /></div>
    <ConfirmDialog
      v-if="removeModelDialog"
      :title="t('removeModelTitle')"
      :confirm-label="t('delete')"
      :busy="busy"
      danger
      @cancel="removeModelDialog = false"
      @confirm="removeModel"
      ><p>{{ t('removeModelHint') }}</p></ConfirmDialog
    >
  </section>
</template>
