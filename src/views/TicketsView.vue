<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { invoke } from '../native';
import { useI18n } from 'vue-i18n';
import { UI_LOCALES, LANGUAGE_NAMES, type Note, type UiLocale } from '../domain/types';
import {
  INTENTS,
  intakeSource,
  noteTitle,
  routingPreview,
  type AudiencePreview,
  type IntakeRequest,
  type Ticket,
  type TicketStatus,
  type Workbench,
} from '../domain/workbench';
import { useFormat } from '../composables/useFormat';
import { vMaxBytes } from '../composables/maxBytes';
import AppIcon from '../components/AppIcon.vue';
import ConfirmDialog from '../components/ConfirmDialog.vue';
const props = defineProps<{ workbench: Workbench; notes: Note[]; sourceId: string | null }>();
const emit = defineEmits<{
  error: [value: unknown];
  reload: [];
  dirty: [value: boolean];
  settings: [];
  consumed: [];
}>();
const { t, te, locale } = useI18n();
const { date: format, number } = useFormat();
const filter = ref<'all' | TicketStatus>('all');
const search = ref('');
const selectedId = ref<string | null>(null);
const modal = ref<'create' | 'review' | 'queue' | 'delete' | null>(null);
const busy = ref(false);
const selectedSourceId = ref('');
const source = ref<Note | null>(null);
const requests = ref<IntakeRequest[]>([]);
const language = ref<UiLocale>('en');
const reviewReason = ref('');
const confirmed = ref(false);
const snapshot = ref<Ticket | null>(null);
const configRevision = ref(0);
const audiences = ref<AudiencePreview[]>([]);
const selected = computed(() => props.workbench.tickets.find((ticket) => ticket.id === selectedId.value));
const tickets = computed(() =>
  props.workbench.tickets
    .filter(
      (ticket) =>
        (filter.value === 'all' || ticket.status === filter.value) &&
        (!search.value.trim() ||
          `${ticket.title} ${ticket.transcript}`
            .toLocaleLowerCase(locale.value)
            .includes(search.value.trim().toLocaleLowerCase(locale.value))),
    )
    .sort((a, b) => b.updated_at - a.updated_at),
);
const jobs = computed(() => props.workbench.deliveries.filter((job) => job.ticket_id === selectedId.value));
const validCreate = computed(
  () =>
    !!source.value &&
    requests.value.length > 0 &&
    requests.value.every(
      (request) =>
        !!request.statement.trim() &&
        source.value!.text.includes(request.statement) &&
        !!request.summary.trim() &&
        new TextEncoder().encode(request.summary).length <= 8000 &&
        new TextEncoder().encode(request.statement).length <= 8000,
    ),
);
watch(modal, (value) => emit('dirty', value !== null));
onBeforeUnmount(() => emit('dirty', false));
function loadSource(id: string) {
  source.value = intakeSource(props.notes, id);
  requests.value = [{ category: 'other', statement: '', summary: '' }];
}
watch(selectedSourceId, loadSource);
// An AI result or a finished recording gives the note a new revision while the form is open. What was typed stays.
watch(
  () => props.notes,
  (notes) => {
    const current = notes.find((note) => note.id === source.value?.id);
    if (current && source.value && current.revision > source.value.revision) source.value = { ...current };
  },
);
watch(
  () => props.sourceId,
  (id) => {
    if (id) {
      openCreate(id);
      emit('consumed');
    }
  },
  { immediate: true },
);
watch(
  () => props.workbench.tickets,
  (value) => {
    if (selectedId.value && !value.some((ticket) => ticket.id === selectedId.value)) selectedId.value = null;
  },
);
function date(value: number) {
  return format(value, { dateStyle: 'medium', timeStyle: 'short' });
}
// Support writes the reason of its own steps in English into the stored history. Only a review has a reason by a person.
function historyText(action: string) {
  return te(`history_${action}`, 'en') ? t(`history_${action}`) : '';
}
function openCreate(id = '') {
  selectedSourceId.value = id;
  loadSource(id);
  language.value = locale.value as UiLocale;
  modal.value = 'create';
}
function open(kind: 'review' | 'queue' | 'delete') {
  if (!selected.value) return;
  snapshot.value = JSON.parse(JSON.stringify(selected.value)) as Ticket;
  reviewReason.value = '';
  confirmed.value = false;
  configRevision.value = props.workbench.integrations.revision;
  if (kind === 'queue') {
    try {
      audiences.value = routingPreview(props.workbench.integrations, snapshot.value.requests);
    } catch (error) {
      emit('error', error);
      return;
    }
  }
  modal.value = kind;
}
async function run(operation: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  try {
    await operation();
    modal.value = null;
    emit('reload');
  } catch (error) {
    emit('error', error);
  } finally {
    busy.value = false;
  }
}
async function create() {
  if (!source.value || !validCreate.value) return;
  await run(async () => {
    const result = await invoke<Ticket>('create_ticket', {
      input: {
        note_id: source.value!.id,
        note_revision: source.value!.revision,
        requests: requests.value.map((item) => ({ ...item })),
        report_language: language.value,
      },
    });
    selectedId.value = result.id;
  });
}
async function review() {
  if (snapshot.value)
    await run(async () => {
      await invoke('review_ticket', {
        id: snapshot.value!.id,
        revision: snapshot.value!.revision,
        reason: reviewReason.value,
        confirmed: confirmed.value,
      });
    });
}
async function queue() {
  if (snapshot.value)
    await run(async () => {
      await invoke('queue_ticket', {
        id: snapshot.value!.id,
        revision: snapshot.value!.revision,
        integrationsRevision: configRevision.value,
        consent: confirmed.value,
      });
    });
}
async function remove() {
  if (snapshot.value)
    await run(async () => {
      await invoke('delete_ticket', { id: snapshot.value!.id, revision: snapshot.value!.revision });
    });
}
</script>
<template>
  <section class="page tickets-page" aria-labelledby="tickets-heading">
    <div class="page-heading">
      <h1 id="tickets-heading">{{ t('intakes') }}</h1>
      <button class="primary" :disabled="busy" @click="openCreate()">
        <AppIcon name="plus" :size="16" />{{ t('createIntake') }}
      </button>
    </div>
    <p class="page-description">{{ t('intakesDescription') }}</p>
    <div class="collection-toolbar">
      <div class="segmented" role="group" :aria-label="t('filter')">
        <button
          v-for="status in ['all', 'open', 'in_progress', 'resolved'] as const"
          :key="status"
          :class="{ active: filter === status }"
          :aria-pressed="filter === status"
          @click="filter = status"
        >
          {{ t(status) }}
        </button>
      </div>
      <label class="search-field"
        ><AppIcon name="search" :size="15" /><input
          v-model="search"
          type="search"
          dir="auto"
          :placeholder="t('searchIntakes')"
          :aria-label="t('searchIntakes')"
      /></label>
    </div>
    <div v-if="!tickets.length" class="empty-state large-empty">
      <AppIcon name="ticket" :size="32" />
      <h2>{{ t(workbench.tickets.length ? 'noMatches' : 'noIntakes') }}</h2>
      <p>{{ t(workbench.tickets.length ? 'tryAnotherSearch' : 'noIntakesHint') }}</p>
    </div>
    <div v-else class="master-detail">
      <div class="panel master-list">
        <button
          v-for="ticket in tickets"
          :key="ticket.id"
          class="list-item ticket-list-item"
          :class="{ selected: selectedId === ticket.id }"
          :aria-current="selectedId === ticket.id ? 'true' : undefined"
          @click="selectedId = ticket.id"
        >
          <div>
            <strong dir="auto">{{ ticket.title || t('untitled') }}</strong><span class="badge" :class="ticket.status">{{
              t(ticket.status)
            }}</span>
          </div>
          <p>
            {{ t('requestCount', { count: number(ticket.requests.length) }, ticket.requests.length) }} ·
            {{ date(ticket.created_at) }}
          </p>
        </button>
      </div>
      <article v-if="selected" class="detail-panel">
        <header class="detail-heading">
          <h2 dir="auto">{{ selected.title || t('untitled') }}</h2>
          <button
            class="icon-button subtle-danger"
            :aria-label="t('delete')"
            :title="t('delete')"
            @click="open('delete')"
          >
            <AppIcon name="trash" :size="17" />
          </button>
        </header>
        <div class="detail-meta">
          <span class="badge" :class="selected.status">{{ t(selected.status) }}</span><span class="ticket-id"
            >#{{ selected.id.slice(0, 8) }}</span
          ><span>{{ date(selected.created_at) }}</span>
        </div>
        <p class="help">{{ t('resolutionMeaning') }}</p>
        <div v-if="selected.review_reasons.length" class="notice-banner warning">
          <AppIcon name="alert" :size="18" />
          <div>
            <strong>{{ t('needsReview') }}</strong>
            <p>{{ t('reviewWarning') }}</p>
            <span v-for="reason in selected.review_reasons" :key="reason" class="technical-code">{{ reason }}</span>
          </div>
        </div>
        <div class="button-row detail-actions">
          <button :disabled="busy" @click="open('review')">
            <AppIcon name="checkCircle" :size="16" />{{ t('reviewEvidence') }}</button
          ><button
            class="primary"
            :disabled="
              busy ||
              !selected.reviewed ||
              !!selected.review_reasons.length ||
              selected.queued ||
              !workbench.integrations.smtp.enabled
            "
            @click="open('queue')"
          >
            <AppIcon name="mail" :size="16" />{{ t(selected.queued ? 'queued' : 'reviewHandoff') }}
          </button>
        </div>
        <button v-if="!workbench.integrations.smtp.enabled" class="text-button" @click="emit('settings')">
          {{ t('configureHandoffs') }}<AppIcon name="chevronRight" :size="13" />
        </button>
        <section class="request-detail" v-for="(request, index) in selected.requests" :key="index">
          <h3>{{ t(request.category) }}</h3>
          <p dir="auto">{{ request.summary }}</p>
          <span class="caption">{{ t('sourceQuote') }}</span>
          <blockquote dir="auto">{{ request.statement }}</blockquote>
        </section>
        <details class="source-details">
          <summary>{{ t('sourceTranscript') }}</summary>
          <p dir="auto" class="preserve-text">{{ selected.transcript }}</p>
        </details>
        <section v-if="jobs.length" class="detail-section">
          <h3>{{ t('deliveryReceipts') }}</h3>
          <div v-for="job in jobs" :key="job.id" class="receipt-row">
            <div>
              <strong dir="auto">{{ job.department }}</strong><span
                ><bdi dir="ltr">{{ job.recipient }}</bdi></span
              >
            </div>
            <span class="badge" :class="job.state">{{ t(job.state) }}</span>
          </div>
        </section>
        <details class="source-details">
          <summary>{{ t('reviewHistory') }}</summary>
          <ol class="timeline">
            <li v-for="(event, index) in selected.history" :key="index">
              <strong>{{ date(event.at) }}</strong> ·
              <span v-if="historyText(event.action)">{{ historyText(event.action) }}</span><span
                v-else
                class="technical-code"
                >{{ event.action }}</span
              >
              <p v-if="event.action === 'reviewed' || !historyText(event.action)" dir="auto">{{ event.reason }}</p>
            </li>
          </ol>
        </details>
      </article>
      <div v-else class="empty-state large-empty">
        <AppIcon name="ticket" :size="30" />
        <p>{{ t('selectIntake') }}</p>
      </div>
    </div>
    <ConfirmDialog
      v-if="modal === 'create'"
      :title="t('createIntake')"
      :confirm-label="t('createIntake')"
      :busy="busy"
      :disabled="!validCreate"
      @cancel="modal = null"
      @confirm="create"
      ><p class="help">{{ t('createIntakeHint') }}</p>
      <label
        >{{ t('sourceNote')
        }}<select v-model="selectedSourceId">
          <option value="">{{ t('chooseNote') }}</option>
          <option v-for="note in notes.filter((item) => !!item.text.trim())" :key="note.id" :value="note.id" dir="auto">
            {{ noteTitle(note, t('untitled')) }}
          </option>
        </select></label
      >
      <details v-if="source" class="source-details" open>
        <summary>{{ t('sourceTranscript') }}</summary>
        <p class="source-preview preserve-text" dir="auto">{{ source.text }}</p>
      </details>
      <div v-for="(request, index) in requests" :key="index" class="request-form">
        <header>
          <strong>{{ t('requestNumber', { number: number(index + 1) }) }}</strong><button
            class="icon-button"
            :aria-label="t('delete')"
            :disabled="requests.length === 1"
            @click="requests.splice(index, 1)"
          >
            <AppIcon name="close" :size="16" />
          </button>
        </header>
        <label
          >{{ t('category')
          }}<select v-model="request.category">
            <option v-for="intent in INTENTS" :key="intent" :value="intent">{{ t(intent) }}</option>
          </select></label
        ><label
          >{{ t('exactQuote')
          }}<textarea v-model="request.statement" v-max-bytes="8000" rows="3" maxlength="8000" dir="auto" />
        </label>
        <p v-if="request.statement && !source?.text.includes(request.statement)" class="field-error">
          {{ t('quoteMustMatch') }}
        </p>
        <label
          >{{ t('reviewedSummary')
          }}<textarea v-model="request.summary" v-max-bytes="8000" rows="3" maxlength="8000" dir="auto" />
        </label>
      </div>
      <button
        :disabled="!source || requests.length >= 20"
        @click="requests.push({ category: 'other', statement: '', summary: '' })"
      >
        <AppIcon name="plus" :size="16" />{{ t('addRequest') }}</button
      ><label
        >{{ t('reportLanguage')
        }}<select v-model="language">
          <option v-for="code in UI_LOCALES" :key="code" :value="code">{{ LANGUAGE_NAMES[code] }}</option>
        </select></label
      ></ConfirmDialog
    >
    <ConfirmDialog
      v-if="modal === 'review' && snapshot"
      :title="t('reviewEvidence')"
      :confirm-label="t('approveReview')"
      :busy="busy"
      :disabled="!confirmed || reviewReason.trim().length < 10"
      @cancel="modal = null"
      @confirm="review"
      ><p>{{ t('reviewEvidenceHint') }}</p>
      <div v-for="(request, index) in snapshot.requests" :key="index" class="request-form">
        <strong>{{ t(request.category) }}</strong>
        <p dir="auto">{{ request.summary }}</p>
        <blockquote dir="auto">{{ request.statement }}</blockquote>
      </div>
      <label
        >{{ t('reviewReason')
        }}<textarea v-model="reviewReason" v-max-bytes="2000" rows="3" maxlength="2000" dir="auto" /></label
      ><label class="check-row"
        ><input v-model="confirmed" type="checkbox" />{{ t('reviewConfirmation') }}</label
      ></ConfirmDialog
    >
    <ConfirmDialog
      v-if="modal === 'queue'"
      :title="t('reviewHandoff')"
      :confirm-label="t('queueHandoff')"
      :busy="busy"
      :disabled="!confirmed"
      @cancel="modal = null"
      @confirm="queue"
      ><p>{{ t('handoffConsent') }}</p>
      <div v-for="audience in audiences" :key="audience.department" class="request-form">
        <h3 dir="auto">{{ audience.department }}</h3>
        <i18n-t keypath="labelled" tag="p" scope="global"
          ><template #label
            ><strong>{{ t('toRecipients') }}</strong></template
          ><template #value
            ><bdi dir="ltr">{{ audience.to.join(', ') }}</bdi></template
          ></i18n-t
        >
        <i18n-t v-if="audience.cc.length" keypath="labelled" tag="p" scope="global"
          ><template #label
            ><strong>{{ t('ccRecipients') }}</strong></template
          ><template #value
            ><bdi dir="ltr">{{ audience.cc.join(', ') }}</bdi></template
          ></i18n-t
        >
        <p v-for="(request, index) in audience.requests" :key="index">
          <i18n-t keypath="labelled" tag="span" scope="global"
            ><template #label>{{ t(request.category) }}</template
            ><template #value
              ><bdi>{{ request.summary }}</bdi></template
            ></i18n-t
          ><br /><q dir="auto">{{ request.statement }}</q>
        </p>
      </div>
      <label class="check-row"
        ><input v-model="confirmed" type="checkbox" />{{ t('approveAudience') }}</label
      ></ConfirmDialog
    >
    <ConfirmDialog
      v-if="modal === 'delete'"
      :title="t('deleteIntake')"
      :confirm-label="t('delete')"
      :busy="busy"
      danger
      @cancel="modal = null"
      @confirm="remove"
      ><p>{{ t('deleteIntakeHint') }}</p></ConfirmDialog
    >
  </section>
</template>
