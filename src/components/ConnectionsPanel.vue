<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import { invoke } from '../native';
import { useI18n } from 'vue-i18n';
import { addresses, INTENTS, type Integrations } from '../domain/workbench';
import { sameValue } from '../domain/settings';
import { vMaxBytes } from '../composables/maxBytes';
import AppIcon from './AppIcon.vue';
const props = defineProps<{ settings: Integrations; credential: 'saved' | 'missing' | 'locked' }>();
const emit = defineEmits<{ error: [value: unknown]; reload: []; dirty: [value: boolean] }>();
const { t } = useI18n();
const id = useId();
const clone = (value: Integrations): Integrations => JSON.parse(JSON.stringify(value)) as Integrations;
const draft = ref(clone(props.settings));
const baseline = ref(clone(props.settings));
const recipientText = ref<Record<string, { to: string; cc: string }>>({});
const password = ref('');
const busy = ref(false);
const notice = ref<'' | 'settingsSaved' | 'credentialRemoved' | 'keySaved' | 'smtpTestPassed' | 'smtpTestFailed'>('');
function recipientDraft() {
  recipientText.value = Object.fromEntries(
    draft.value.departments.map((item) => [item.id, { to: item.to.join(', '), cc: item.cc.join(', ') }]),
  );
}
recipientDraft();
const settingsDirty = computed(
  () =>
    !sameValue(draft.value, baseline.value) ||
    draft.value.departments.some(
      (item) =>
        recipientText.value[item.id]?.to !== item.to.join(', ') ||
        recipientText.value[item.id]?.cc !== item.cc.join(', '),
    ),
);
const dirty = computed(() => settingsDirty.value || !!password.value || busy.value);
watch(dirty, (value) => emit('dirty', value), { immediate: true });
watch(
  () => props.settings,
  (value) => {
    if (value.revision < baseline.value.revision) return;
    if (!settingsDirty.value) {
      draft.value = clone(value);
      recipientDraft();
    }
    baseline.value = clone(value);
  },
);
watch(
  [draft, recipientText, password],
  () => {
    if (settingsDirty.value || password.value) notice.value = '';
  },
  { deep: true, flush: 'sync' },
);
onBeforeUnmount(() => {
  password.value = '';
  emit('dirty', false);
});
function discard() {
  draft.value = clone(baseline.value);
  recipientDraft();
  password.value = '';
  notice.value = '';
}
defineExpose({ discardChanges: discard, busy });
function addDepartment() {
  const id = crypto.randomUUID();
  draft.value.departments.push({
    id,
    name: '',
    enabled: false,
    priority: 10,
    categories: [],
    to: [],
    cc: [],
    fallback: false,
  });
  recipientText.value[id] = { to: '', cc: '' };
}
function removeDepartment(id: string) {
  draft.value.departments = draft.value.departments.filter((item) => item.id !== id);
  delete recipientText.value[id];
}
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
async function save() {
  await run(async () => {
    const settings = clone(draft.value);
    settings.departments = settings.departments.map((item) => ({
      ...item,
      to: addresses(recipientText.value[item.id]?.to ?? ''),
      cc: addresses(recipientText.value[item.id]?.cc ?? ''),
    }));
    const saved = await invoke<Integrations>('save_integrations', { settings });
    baseline.value = clone(saved);
    draft.value = saved;
    recipientDraft();
    emit('reload');
    notice.value = 'settingsSaved';
  });
}
async function savePassword(remove = false) {
  if (settingsDirty.value) return;
  const secret = password.value;
  password.value = '';
  await run(async () => {
    await invoke('save_smtp_secret', { password: secret, remove });
    emit('reload');
    notice.value = remove ? 'credentialRemoved' : 'keySaved';
  });
}
async function testConnection() {
  await run(async () => {
    const connected = await invoke<boolean>('test_smtp');
    notice.value = connected ? 'smtpTestPassed' : 'smtpTestFailed';
  });
}
</script>
<template>
  <form class="settings-form connections-form" @submit.prevent="save">
    <div class="settings-actions">
      <p class="help" role="status">{{ notice ? t(notice) : dirty ? t('unsaved') : '' }}</p>
      <button type="button" :disabled="busy || !dirty" @click="discard">{{ t('discard') }}</button><button
        class="primary"
        :disabled="busy || !settingsDirty"
        type="submit"
      >
        {{ t('save') }}
      </button>
    </div>
    <fieldset :disabled="busy" :aria-labelledby="`${id}-smtpConnection`">
      <h2 :id="`${id}-smtpConnection`">{{ t('smtpConnection') }}</h2>
      <p class="help">{{ t('smtpHint') }}</p>
      <label class="setting-row"
        ><span class="setting-name">{{ t('enableSmtp') }}</span
        ><input v-model="draft.smtp.enabled" type="checkbox" class="switch"
      /></label>
      <div class="form-grid">
        <label
          >{{ t('smtpHost')
          }}<input
            v-model="draft.smtp.host"
            dir="ltr"
            maxlength="253"
            autocomplete="off"
            spellcheck="false"
            placeholder="smtp.example.com" /></label
        ><label
          >{{ t('smtpPort')
          }}<input v-model.number="draft.smtp.port" type="number" min="1" max="65535" required /></label
        ><label
          >{{ t('transportSecurity')
          }}<select v-model="draft.smtp.security">
            <option value="tls">TLS</option>
            <option value="starttls">STARTTLS</option>
          </select></label
        ><label
          >{{ t('senderAddress')
          }}<input
            v-model="draft.smtp.from"
            type="email"
            dir="ltr"
            maxlength="320"
            autocomplete="off"
            placeholder="intake@example.com" /></label
        ><label
          >{{ t('smtpUsername')
          }}<input v-model="draft.smtp.username" dir="ltr" maxlength="320" autocomplete="off" spellcheck="false"
        /></label>
      </div>
      <div class="credential-header button-row">
        <label for="smtp-password">{{ t('smtpPassword') }}</label><span class="badge">{{
          t(credential === 'saved' ? 'keySaved' : credential === 'locked' ? 'keyLocked' : 'keyMissing')
        }}</span>
      </div>
      <input
        id="smtp-password"
        v-model="password"
        type="password"
        dir="ltr"
        autocomplete="new-password"
        maxlength="4096"
        spellcheck="false"
      />
      <p class="help">{{ t('saveConnectionFirst') }}</p>
      <div class="button-row">
        <button
          type="button"
          :disabled="settingsDirty || !password || !draft.smtp.host || !draft.smtp.from"
          @click="savePassword()"
        >
          {{ t('saveCredential') }}</button><button
          type="button"
          :disabled="settingsDirty || credential !== 'saved'"
          @click="savePassword(true)"
        >
          {{ t('removeKey') }}</button
        ><button
          type="button"
          :disabled="settingsDirty || !draft.smtp.enabled || (!!draft.smtp.username && credential === 'missing')"
          @click="testConnection"
        >
          <AppIcon name="activity" :size="16" />{{ t('testConnection') }}
        </button>
      </div>
    </fieldset>
    <fieldset :disabled="busy" :aria-labelledby="`${id}-departmentsRouting`">
      <h2 :id="`${id}-departmentsRouting`">{{ t('departmentsRouting') }}</h2>
      <p class="help">{{ t('routingHint') }}</p>
      <div v-if="!draft.departments.length" class="inline-empty">
        <AppIcon name="folder" :size="22" />
        <p>{{ t('noDepartments') }}</p>
      </div>
      <section v-for="department in draft.departments" :key="department.id" class="department-form">
        <header>
          <label class="check-row"
            ><input v-model="department.enabled" type="checkbox" class="switch" />{{ t('enabled') }}</label
          ><button
            type="button"
            class="icon-button"
            :aria-label="t('removeDepartment')"
            @click="removeDepartment(department.id)"
          >
            <AppIcon name="trash" :size="17" />
          </button>
        </header>
        <div class="form-grid">
          <label
            >{{ t('departmentName')
            }}<input v-model="department.name" dir="auto" v-max-bytes="120" maxlength="120" required /></label
          ><label
            >{{ t('priority') }}<input v-model.number="department.priority" type="number" min="0" max="100000" required
          /></label>
        </div>
        <label
          >{{ t('toRecipients')
          }}<textarea
            v-model="recipientText[department.id].to"
            dir="auto"
            rows="2"
            maxlength="9600"
            required
            :placeholder="t('recipientsPlaceholder')"
          /></label
        ><label
          >{{ t('ccRecipients')
          }}<textarea
            v-model="recipientText[department.id].cc"
            dir="auto"
            rows="2"
            maxlength="9600"
            :placeholder="t('optional')"
          /></label
        ><label class="check-row"
          ><input v-model="department.fallback" type="checkbox" />{{ t('fallbackDepartment') }}</label
        >
        <div class="category-grid" role="group" :aria-label="t('categories')">
          <label v-for="intent in INTENTS" :key="intent" class="check-row"
            ><input v-model="department.categories" type="checkbox" :value="intent" />{{ t(intent) }}</label
          >
        </div>
      </section>
      <button type="button" :disabled="draft.departments.length >= 50" @click="addDepartment">
        <AppIcon name="plus" :size="16" />{{ t('addDepartment') }}
      </button>
    </fieldset>
  </form>
</template>
