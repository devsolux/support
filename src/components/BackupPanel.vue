<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { invoke } from '../native';
import { useI18n } from 'vue-i18n';
import AppIcon from './AppIcon.vue';
import ConfirmDialog from './ConfirmDialog.vue';
const emit = defineEmits<{ error: [value: unknown]; reload: []; dirty: [value: boolean] }>();
const { t } = useI18n();
const mode = ref<'export' | 'restore' | null>(null);
const password = ref('');
const repeat = ref('');
const busy = ref(false);
const notice = ref<'' | 'backupCreated' | 'backupRestored'>('');
const valid = computed(
  () => [...password.value].length >= 12 && (mode.value === 'restore' || password.value === repeat.value),
);
watch(mode, (value) => {
  password.value = '';
  repeat.value = '';
  emit('dirty', value !== null);
});
onBeforeUnmount(() => {
  password.value = '';
  repeat.value = '';
  emit('dirty', false);
});
async function apply() {
  if (!valid.value || !mode.value || busy.value) return;
  const action = mode.value;
  const passphrase = password.value;
  password.value = '';
  repeat.value = '';
  busy.value = true;
  try {
    const result = await invoke<boolean | number | null>(action === 'export' ? 'export_backup' : 'restore_backup', {
      password: passphrase,
    });
    mode.value = null;
    if (result !== null && result !== false) notice.value = action === 'export' ? 'backupCreated' : 'backupRestored';
    emit('reload');
  } catch (error) {
    emit('error', error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="panel backup-panel">
    <header class="panel-heading">
      <div>
        <h2>{{ t('privacyBackup') }}</h2>
        <p class="help">{{ t('backupHint') }}</p>
      </div>
      <AppIcon name="shield" :size="24" />
    </header>
    <div class="backup-options">
      <div>
        <span class="file-icon"><AppIcon name="download" :size="20" /></span>
        <h3>{{ t('exportBackup') }}</h3>
        <p>{{ t('exportBackupHint') }}</p>
        <button @click="mode = 'export'">{{ t('exportBackup') }}</button>
      </div>
      <div>
        <span class="file-icon"><AppIcon name="restore" :size="20" /></span>
        <h3>{{ t('restoreBackup') }}</h3>
        <p>{{ t('restoreBackupHint') }}</p>
        <button @click="mode = 'restore'">{{ t('restoreBackup') }}</button>
      </div>
    </div>
    <p v-if="notice" role="status" class="success-notice">{{ t(notice) }}</p>
    <p class="help">{{ t('retentionHint') }}</p>
  </section>
  <ConfirmDialog
    v-if="mode"
    :title="t(mode === 'export' ? 'exportBackup' : 'restoreBackup')"
    :confirm-label="t(mode === 'export' ? 'exportBackup' : 'restoreBackup')"
    :busy="busy"
    :disabled="!valid"
    @cancel="mode = null"
    @confirm="apply"
    ><p>{{ t(mode === 'export' ? 'backupPasswordHint' : 'restoreBackupWarning') }}</p>
    <label
      >{{ t('backupPassword')
      }}<input
        v-model="password"
        type="password"
        autocomplete="new-password"
        maxlength="4096"
        spellcheck="false" /></label
    ><label v-if="mode === 'export'"
      >{{ t('repeatPassword')
      }}<input v-model="repeat" type="password" autocomplete="new-password" maxlength="4096" spellcheck="false"
    /></label>
    <p v-if="repeat && repeat !== password" class="field-error">{{ t('passwordMismatch') }}</p></ConfirmDialog
  >
</template>
