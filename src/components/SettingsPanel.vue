<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { invoke } from '../native';
import { useI18n } from 'vue-i18n';
import { LANGUAGE_NAMES, PROVIDERS, PROVIDER_NAMES, SPEECH_LANGUAGES, UI_LOCALES } from '../domain/types';
import type { AiProvider, CredentialStatus, ModelInfo, Settings, SpeechLanguage } from '../domain/types';
import { sameSettings } from '../domain/settings';
import AppIcon from './AppIcon.vue';
import TelephonyPanel from './TelephonyPanel.vue';
import ConfirmDialog from './ConfirmDialog.vue';

const props = defineProps<{
  settings: Settings;
  models: ModelInfo[];
  credentials: Record<AiProvider, CredentialStatus>;
  supported: SpeechLanguage[];
  speechBusy: boolean;
  aiBusy: boolean;
  shortcutAvailable: boolean;
}>();
const emit = defineEmits<{ saved: [value: Settings]; reload: []; error: [value: unknown]; dirty: [value: boolean] }>();
const { t } = useI18n();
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
const notice = ref('');
const settingsChanged = computed(() => !sameSettings(draft.value, baseline.value));
const generalDirty = computed(
  () => settingsChanged.value || apiKey.value.length > 0 || removeModelDialog.value || busy.value,
);
const dirty = computed(() => telephonyDirty.value || generalDirty.value);
const selectedModel = computed(() => props.models.find((model) => model.id === draft.value.model_id));
const selectedModelKey = computed(() => `${draft.value.ai.provider}_model` as const);
const keyStatus = computed(() => props.credentials[draft.value.ai.provider]);
watch(dirty, (value) => emit('dirty', value), { immediate: true });
watch(
  () => props.settings,
  (value) => {
    if (!settingsChanged.value) draft.value = clone(value);
    baseline.value = clone(value);
  },
);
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
async function apply() {
  await run(async () => {
    const saved = await invoke<Settings>('save_settings', { settings: clone(draft.value) });
    baseline.value = clone(saved);
    draft.value = clone(saved);
    emit('saved', saved);
    notice.value = t('settingsSaved');
  });
}
function discard() {
  draft.value = clone(baseline.value);
  apiKey.value = '';
  notice.value = '';
}
async function discardChanges() {
  if (busy.value || telephonyPanel.value?.busy) throw { code: 'busy', message: 'An operation is still running.' };
  if (telephonyDirty.value) await telephonyPanel.value?.discardChanges();
  discard();
}
defineExpose({
  discardChanges,
  busy: computed(() => busy.value || !!telephonyPanel.value?.busy),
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
    notice.value = t('keySaved');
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
  <section class="settings-view" :aria-label="t('settings')">
    <div class="page-heading">
      <div>
        <p class="eyebrow">Support 1.0.0</p>
        <h1>{{ t('settings') }}</h1>
      </div>
      <AppIcon name="settings" :size="30" />
    </div>
    <TelephonyPanel ref="telephonyPanel" @dirty="telephonyDirty = $event" />
    <form class="settings-form" @submit.prevent="apply">
      <fieldset :disabled="busy">
        <legend>{{ t('appearance') }}</legend>
        <div class="form-grid">
          <label
            >{{ t('interfaceLanguage')
            }}<select v-model="draft.ui_locale">
              <option v-for="language in UI_LOCALES" :key="language" :value="language">
                {{ LANGUAGE_NAMES[language] }}
              </option>
            </select></label
          >
          <label
            >{{ t('theme')
            }}<select v-model="draft.theme">
              <option v-for="theme in ['system', 'light', 'dark']" :key="theme" :value="theme">{{ t(theme) }}</option>
            </select></label
          >
        </div>
        <label class="check-row"><input v-model="draft.close_to_tray" type="checkbox" />{{ t('closeToTray') }}</label>
      </fieldset>
      <fieldset :disabled="busy">
        <legend>{{ t('speech') }}</legend>
        <p class="help">{{ t('modelHint') }}</p>
        <label
          >{{ t('model') }}
          <select v-model="draft.model_id">
            <option :value="null">{{ t('chooseModel') }}</option>
            <option v-for="model in models" :key="model.id" :value="model.id">
              {{ model.name }} · {{ Math.round(model.size_bytes / 1048576) }} MB ·
              {{ t(model.multilingual ? 'manyLanguages' : 'englishOnly') }}
            </option>
          </select>
        </label>
        <div class="button-row">
          <button type="button" :disabled="speechBusy" @click="importModel">
            <AppIcon name="plus" />{{ t('importModel') }}</button
          ><button type="button" :disabled="!draft.model_id || speechBusy" @click="removeModelDialog = true">
            {{ t('removeModel') }}
          </button>
        </div>
        <p v-if="importing" role="status" class="help">{{ t('importing') }}</p>
        <div class="form-grid">
          <label
            >{{ t('speechLanguage')
            }}<select v-model="draft.speech_language">
              <option
                v-for="language in SPEECH_LANGUAGES"
                :key="language"
                :value="language"
                :disabled="
                  !supported.includes(language) || (!!selectedModel && !selectedModel.multilingual && language !== 'en')
                "
              >
                {{ language === 'multi' ? t('multilingual') : LANGUAGE_NAMES[language] }}
              </option>
            </select></label
          >
          <label
            >{{ t('microphone')
            }}<select v-model="draft.audio_device">
              <option :value="null">{{ t('defaultDevice') }}</option>
              <option v-for="device in devices" :key="device" :value="device">{{ device }}</option>
              <option v-if="draft.audio_device && !devices.includes(draft.audio_device)" :value="draft.audio_device">
                {{ draft.audio_device }}
              </option>
            </select></label
          >
        </div>
        <button type="button" class="text-button" @click="run(refreshDevices)">{{ t('refreshDevices') }}</button>
        <label
          >{{ t('threshold') }} <span class="muted">{{ draft.speech_threshold.toFixed(3) }}</span><input
            v-model.number="draft.speech_threshold"
            type="range"
            min="0.001"
            max="0.1"
            step="0.001"
        /></label>
        <p class="help">{{ t('thresholdHint') }}</p>
        <label class="check-row"><input v-model="draft.auto_copy" type="checkbox" />{{ t('copyAutomatically') }}</label>
        <p class="help">{{ t('copyHint') }}</p>
        <p class="help">{{ t(shortcutAvailable ? 'shortcut' : 'shortcutUnavailable') }}</p>
      </fieldset>
      <fieldset :disabled="busy">
        <legend>{{ t('cloudAi') }}</legend>
        <label class="check-row"><input v-model="draft.ai.enabled" type="checkbox" />{{ t('enableAi') }}</label>
        <p class="help">{{ t('cloudHint') }}</p>
        <div class="form-grid">
          <label
            >{{ t('provider')
            }}<select v-model="draft.ai.provider">
              <option v-for="provider in PROVIDERS" :key="provider" :value="provider">
                {{ PROVIDER_NAMES[provider] }}
              </option>
            </select></label
          >
          <label
            >{{ t('modelId')
            }}<input
              v-model.trim="draft.ai[selectedModelKey]"
              type="text"
              :required="draft.ai.enabled"
              maxlength="200"
              autocomplete="off"
              spellcheck="false"
              :aria-describedby="'model-id-help'"
          /></label>
        </div>
        <p id="model-id-help" class="help">{{ t('modelIdHint') }}</p>
        <div class="credential-header">
          <label for="provider-key">{{ t('providerKey') }}</label><span class="small-badge">{{
            t(keyStatus === 'saved' ? 'keySaved' : keyStatus === 'locked' ? 'keyLocked' : 'keyMissing')
          }}</span>
        </div>
        <input
          id="provider-key"
          v-model="apiKey"
          type="password"
          maxlength="4096"
          autocomplete="new-password"
          spellcheck="false"
          :disabled="aiBusy"
          :aria-describedby="'key-help'"
        />
        <p id="key-help" class="help">{{ t('keyHint') }}</p>
        <div class="button-row">
          <button type="button" :disabled="!apiKey.trim() || aiBusy" @click="saveKey">{{ t('saveKey') }}</button><button
            type="button"
            :disabled="keyStatus !== 'saved' || aiBusy"
            @click="removeKey"
          >
            {{ t('removeKey') }}
          </button>
        </div>
      </fieldset>
      <div class="settings-actions">
        <p role="status" class="help">{{ notice || (generalDirty ? t('unsaved') : '') }}</p>
        <button type="button" :disabled="busy || !generalDirty" @click="discard">{{ t('discard') }}</button><button
          class="primary"
          type="submit"
          :disabled="busy || !settingsChanged"
        >
          {{ t('save') }}
        </button>
      </div>
    </form>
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
