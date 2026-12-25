<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { invoke } from '../native';
import { useI18n } from 'vue-i18n';
import type { Delivery, Workbench } from '../domain/workbench';
import { useFormat } from '../composables/useFormat';
import AppIcon from '../components/AppIcon.vue';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import ConnectionsPanel from '../components/ConnectionsPanel.vue';
const props = defineProps<{ workbench: Workbench }>();
const emit = defineEmits<{ error: [value: unknown]; reload: []; dirty: [value: boolean] }>();
const { t } = useI18n();
const { date: format, number } = useFormat();
const tab = ref<'outbox' | 'connections'>('outbox');
const filter = ref<'all' | 'attention' | 'submitted'>('all');
const connectionDirty = ref(false);
const connections = ref<InstanceType<typeof ConnectionsPanel>>();
const busy = ref(false);
const modal = ref<{ delivery: Delivery; action: 'retry' | 'cancel' } | null>(null);
const discardTab = ref(false);
const acknowledged = ref(false);
const jobs = computed(() =>
  props.workbench.deliveries
    .filter(
      (job) =>
        filter.value === 'all' ||
        (filter.value === 'submitted'
          ? job.state === 'submitted'
          : ['failed', 'held', 'delivery_unknown'].includes(job.state)),
    )
    .sort((a, b) => b.created_at - a.created_at),
);
const summary = computed(() => ({
  pending: props.workbench.deliveries.filter((job) => ['pending', 'sending'].includes(job.state)).length,
  attention: props.workbench.deliveries.filter((job) => ['held', 'failed', 'delivery_unknown'].includes(job.state))
    .length,
  submitted: props.workbench.deliveries.filter((job) => job.state === 'submitted').length,
}));
watch([connectionDirty, modal, discardTab], () =>
  emit('dirty', connectionDirty.value || modal.value !== null || discardTab.value),
);
onBeforeUnmount(() => emit('dirty', false));
function discardChanges() {
  if (busy.value || connections.value?.busy) throw { code: 'busy', message: 'An operation is still running.' };
  connections.value?.discardChanges();
}
defineExpose({
  discardChanges,
  busy: computed(() => busy.value || !!connections.value?.busy),
  canDiscard: computed(() => !modal.value && !discardTab.value),
});
function changeTab(value: typeof tab.value) {
  if (value === tab.value) return;
  if (!connectionDirty.value) tab.value = value;
  else if (connections.value?.busy) emit('error', { code: 'busy', message: t('errorBusy') });
  else discardTab.value = true;
}
function discardAndChangeTab() {
  discardChanges();
  discardTab.value = false;
  tab.value = 'outbox';
}
function date(value: number) {
  return format(value, { dateStyle: 'medium', timeStyle: 'short' });
}
function open(delivery: Delivery, action: 'retry' | 'cancel') {
  acknowledged.value = false;
  modal.value = { delivery: { ...delivery }, action };
}
async function apply() {
  if (!modal.value || busy.value) return;
  busy.value = true;
  try {
    await invoke('delivery_action', {
      id: modal.value.delivery.id,
      action: modal.value.action,
      duplicateAcknowledged: acknowledged.value,
    });
    modal.value = null;
    emit('reload');
  } catch (error) {
    emit('error', error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="page delivery-page" aria-labelledby="delivery-heading">
    <div class="page-heading">
      <div>
        <p class="eyebrow">{{ t('reviewedTextOnly') }}</p>
        <h1 id="delivery-heading">{{ t('handoffs') }}</h1>
        <p class="page-description">{{ t('handoffsDescription') }}</p>
      </div>
      <button @click="changeTab(tab === 'outbox' ? 'connections' : 'outbox')">
        <AppIcon :name="tab === 'outbox' ? 'sliders' : 'mail'" :size="17" />{{
          t(tab === 'outbox' ? 'connections' : 'outbox')
        }}
      </button>
    </div>
    <nav class="page-tabs" :aria-label="t('handoffs')">
      <button
        :class="{ active: tab === 'outbox' }"
        :aria-current="tab === 'outbox' ? 'page' : undefined"
        @click="changeTab('outbox')"
      >
        {{ t('outbox') }}<span>{{ number(workbench.deliveries.length) }}</span></button
      ><button
        :class="{ active: tab === 'connections' }"
        :aria-current="tab === 'connections' ? 'page' : undefined"
        @click="changeTab('connections')"
      >
        {{ t('connections') }}
      </button>
    </nav>
    <ConnectionsPanel
      v-if="tab === 'connections'"
      ref="connections"
      :settings="workbench.integrations"
      :credential="workbench.smtp_credential"
      @reload="emit('reload')"
      @error="emit('error', $event)"
      @dirty="connectionDirty = $event"
    />
    <template v-else
      ><div class="stats-grid three">
        <article class="stat-card">
          <div class="stat-label">
            <span>{{ t('pending') }}</span><AppIcon name="clock" :size="18" />
          </div>
          <strong>{{ number(summary.pending) }}</strong>
        </article>
        <article class="stat-card">
          <div class="stat-label">
            <span>{{ t('needsAttention') }}</span><AppIcon name="alert" :size="18" />
          </div>
          <strong>{{ number(summary.attention) }}</strong>
        </article>
        <article class="stat-card">
          <div class="stat-label">
            <span>{{ t('submitted') }}</span><AppIcon name="checkCircle" :size="18" />
          </div>
          <strong>{{ number(summary.submitted) }}</strong>
        </article>
      </div>
      <div class="notice-banner">
        <AppIcon name="info" :size="19" />
        <div>
          <p>{{ t('submissionNotDelivery') }}</p>
        </div>
      </div>
      <div class="collection-toolbar">
        <div class="segmented" :aria-label="t('filter')">
          <button
            v-for="value in ['all', 'attention', 'submitted'] as const"
            :key="value"
            :class="{ active: filter === value }"
            :aria-pressed="filter === value"
            @click="filter = value"
          >
            {{ t(value === 'attention' ? 'needsAttention' : value) }}
          </button>
        </div>
        <button class="text-button" @click="emit('reload')">
          <AppIcon name="refresh" :size="16" />{{ t('refresh') }}
        </button>
      </div>
      <div v-if="!jobs.length" class="panel empty-state large-empty">
        <span class="empty-icon"><AppIcon name="mail" :size="32" /></span>
        <h2>{{ t('noHandoffs') }}</h2>
        <p>{{ t('noHandoffsHint') }}</p>
        <button @click="changeTab('connections')">
          {{ t('configureHandoffs') }}<AppIcon name="arrowRight" :size="16" />
        </button>
      </div>
      <div v-else class="panel table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th scope="col">{{ t('recipient') }}</th>
              <th scope="col">{{ t('department') }}</th>
              <th scope="col">{{ t('status') }}</th>
              <th scope="col">{{ t('attempts') }}</th>
              <th scope="col">{{ t('actions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="job in jobs" :key="job.id">
              <td>
                <strong
                  ><bdi dir="ltr">{{ job.recipient }}</bdi></strong
                ><small>{{ date(job.updated_at) }}</small>
                <details>
                  <summary>{{ t('receiptDetails') }}</summary>
                  <p class="technical-code">{{ job.message_id }}</p>
                  <p v-if="job.error_code" class="technical-code">{{ job.error_code }}</p>
                  <p v-if="job.state === 'pending'">{{ t('nextAttempt', { date: date(job.next_attempt) }) }}</p>
                </details>
              </td>
              <td>
                <bdi>{{ job.department }}</bdi><small
                  ><bdi dir="ltr">#{{ job.ticket_id.slice(0, 8) }}</bdi></small
                >
              </td>
              <td>
                <span class="badge" :class="job.state">{{ t(job.state) }}</span>
              </td>
              <td>{{ number(job.attempts) }}</td>
              <td>
                <div class="button-row">
                  <button
                    v-if="['failed', 'held', 'delivery_unknown', 'cancelled'].includes(job.state)"
                    class="icon-button"
                    :disabled="busy"
                    :aria-label="t('retry')"
                    @click="open(job, 'retry')"
                  >
                    <AppIcon name="refresh" :size="17" /></button
                  ><button
                    v-if="!['submitted', 'sending', 'cancelled'].includes(job.state)"
                    class="icon-button"
                    :disabled="busy"
                    :aria-label="t('cancelHandoff')"
                    @click="open(job, 'cancel')"
                  >
                    <AppIcon name="close" :size="17" />
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <ConfirmDialog
      v-if="modal"
      :title="t(modal.action === 'retry' ? 'retryHandoff' : 'cancelHandoff')"
      :confirm-label="t(modal.action === 'retry' ? 'retry' : 'confirm')"
      :busy="busy"
      :danger="modal.action === 'cancel'"
      :disabled="modal.action === 'retry' && !acknowledged"
      @cancel="modal = null"
      @confirm="apply"
      ><p>{{ t(modal.action === 'retry' ? 'retryHandoffHint' : 'cancelHandoffHint') }}</p>
      <p class="model-chip">{{ modal.delivery.recipient }}</p>
      <label v-if="modal.action === 'retry'" class="check-row"
        ><input v-model="acknowledged" type="checkbox" />{{ t('duplicateAcknowledgement') }}</label
      ></ConfirmDialog
    >
  </section>
  <ConfirmDialog
    v-if="discardTab"
    :title="t('unsavedChanges')"
    :confirm-label="t('discard')"
    danger
    @cancel="discardTab = false"
    @confirm="discardAndChangeTab"
    ><p>{{ t('discardChangesHint') }}</p></ConfirmDialog
  >
</template>
