<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { invoke } from '../native';
import { useI18n } from 'vue-i18n';
import { SPEECH_LANGUAGES, LANGUAGE_NAMES } from '../domain/types';
import type { KnowledgeDocument, KnowledgeHit } from '../domain/workbench';
import { useFormat } from '../composables/useFormat';
import { vMaxBytes } from '../composables/maxBytes';
import AppIcon from '../components/AppIcon.vue';
import ConfirmDialog from '../components/ConfirmDialog.vue';
const props = defineProps<{ documents: KnowledgeDocument[] }>();
const emit = defineEmits<{ error: [value: unknown]; reload: []; dirty: [value: boolean] }>();
const { t } = useI18n();
const { date: format } = useFormat();
const query = ref('');
const scope = ref<'private' | 'caller_safe'>('private');
const importLanguage = ref('en');
const documentLanguages = SPEECH_LANGUAGES.filter((language) => language !== 'multi');
const hits = ref<KnowledgeHit[]>([]);
const searched = ref(false);
const busy = ref(false);
const selectedId = ref<string | null>(null);
const selected = computed(() =>
  props.documents.find((document) => document.id === selectedId.value && document.scope === scope.value),
);
const visible = computed(() => props.documents.filter((document) => document.scope === scope.value));
const modal = ref<{ document: KnowledgeDocument; action: 'private' | 'caller_safe' | 'delete' } | null>(null);
let generation = 0;
// Workbench refreshes replace the array; only real document changes invalidate results.
watch(
  [
    query,
    scope,
    () => props.documents.map((document) => `${document.id}:${document.version}:${document.scope}`).join(),
  ],
  () => {
    generation++;
    searched.value = false;
    hits.value = [];
  },
);
watch(scope, () => {
  selectedId.value = null;
});
watch(modal, (value) => emit('dirty', value !== null));
onBeforeUnmount(() => {
  generation++;
  emit('dirty', false);
});
async function search() {
  const request = ++generation;
  busy.value = true;
  try {
    const result = await invoke<KnowledgeHit[]>('search_knowledge', { query: query.value, scope: scope.value });
    if (request === generation) {
      hits.value = result;
      searched.value = true;
    }
  } catch (error) {
    emit('error', error);
  } finally {
    busy.value = false;
  }
}
async function importText() {
  busy.value = true;
  try {
    await invoke('import_text', { destination: 'knowledge', language: importLanguage.value });
    emit('reload');
  } catch (error) {
    emit('error', error);
  } finally {
    busy.value = false;
  }
}
function open(document: KnowledgeDocument, action: 'private' | 'caller_safe' | 'delete') {
  modal.value = { document: JSON.parse(JSON.stringify(document)) as KnowledgeDocument, action };
}
async function apply() {
  if (!modal.value) return;
  busy.value = true;
  try {
    await invoke('knowledge_action', {
      id: modal.value.document.id,
      version: modal.value.document.version,
      action: modal.value.action,
    });
    modal.value = null;
    emit('reload');
  } catch (error) {
    emit('error', error);
  } finally {
    busy.value = false;
  }
}
function date(value: number) {
  return format(value, { dateStyle: 'medium' });
}
</script>
<template>
  <section class="page knowledge-page" aria-labelledby="knowledge-heading">
    <div class="page-heading">
      <div>
        <p class="eyebrow">{{ t('localReference') }}</p>
        <h1 id="knowledge-heading">{{ t('knowledge') }}</h1>
        <p class="page-description">{{ t('knowledgeDescription') }}</p>
      </div>
      <div class="button-row">
        <select v-model="importLanguage" :aria-label="t('documentLanguage')">
          <option v-for="code in documentLanguages" :key="code" :value="code">
            {{ LANGUAGE_NAMES[code] }}
          </option></select
        ><button class="primary" :disabled="busy" @click="importText">
          <AppIcon name="upload" :size="17" />{{ t('importText') }}
        </button>
      </div>
    </div>
    <div class="notice-banner">
      <AppIcon name="shield" :size="20" />
      <div>
        <strong>{{ t('privateByDefault') }}</strong>
        <p>{{ t('knowledgePrivacyHint') }}</p>
      </div>
    </div>
    <div class="collection-toolbar">
      <div class="segmented" :aria-label="t('knowledgeScope')">
        <button :class="{ active: scope === 'private' }" :aria-pressed="scope === 'private'" @click="scope = 'private'">
          <AppIcon name="lock" :size="14" />{{ t('privateScope') }}</button
        ><button
          :class="{ active: scope === 'caller_safe' }"
          :aria-pressed="scope === 'caller_safe'"
          @click="scope = 'caller_safe'"
        >
          {{ t('callerSafeScope') }}
        </button>
      </div>
      <form class="search-form" @submit.prevent="search">
        <label class="search-field"
          ><AppIcon name="search" :size="17" /><input
            v-model="query"
            v-max-bytes="500"
            type="search"
            dir="auto"
            maxlength="500"
            :placeholder="t('searchKnowledge')"
            :aria-label="t('searchKnowledge')" /></label
        ><button :disabled="busy || !query.trim()">{{ t('searchAction') }}</button>
      </form>
    </div>
    <div v-if="searched" class="search-results panel">
      <h2>{{ t('searchResults') }}</h2>
      <p v-if="!hits.length" class="help">{{ t('knowledgeNoAnswer') }}</p>
      <button
        v-for="(hit, index) in hits"
        :key="`${hit.document_id}-${index}`"
        class="search-result"
        @click="selectedId = hit.document_id"
      >
        <strong dir="auto">{{ hit.title }}</strong>
        <p dir="auto">{{ hit.excerpt }}</p>
        <span class="technical-code">SHA-256 {{ hit.source_hash.slice(0, 16) }}…</span>
      </button>
    </div>
    <div v-if="!visible.length && !searched" class="panel empty-state large-empty">
      <span class="empty-icon"><AppIcon name="book" :size="32" /></span>
      <h2>{{ t('noKnowledge') }}</h2>
      <p>{{ t('noKnowledgeHint') }}</p>
      <button :disabled="busy" @click="importText"><AppIcon name="upload" :size="16" />{{ t('importText') }}</button>
    </div>
    <div v-else class="master-detail">
      <div class="panel master-list">
        <button
          v-for="document in visible"
          :key="document.id"
          class="knowledge-list-item"
          :class="{ selected: selectedId === document.id }"
          @click="selectedId = document.id"
        >
          <span class="file-icon"><AppIcon name="book" :size="20" /></span>
          <div>
            <strong dir="auto">{{ document.title }}</strong>
            <p>
              {{ date(document.created_at) }} · <bdi dir="ltr">v{{ document.version }}</bdi>
            </p>
          </div>
          <AppIcon name="chevronRight" :size="15" />
        </button>
      </div>
      <article v-if="selected" class="panel detail-panel">
        <header class="detail-heading">
          <div>
            <span class="badge">{{ t(selected.scope === 'private' ? 'privateScope' : 'callerSafeScope') }}</span>
            <h2 dir="auto">{{ selected.title }}</h2>
          </div>
          <button class="icon-button" :aria-label="t('delete')" :disabled="busy" @click="open(selected, 'delete')">
            <AppIcon name="trash" :size="18" />
          </button>
        </header>
        <div class="document-meta">
          <span>v{{ selected.version }}</span
          ><span>{{ selected.language }}</span
          ><span>{{ date(selected.created_at) }}</span>
        </div>
        <button :disabled="busy" @click="open(selected, selected.scope === 'private' ? 'caller_safe' : 'private')">
          <AppIcon name="shield" :size="16" />{{
            t(selected.scope === 'private' ? 'approveCallerSafe' : 'makePrivate')
          }}
        </button>
        <p class="preserve-text knowledge-text" dir="auto">{{ selected.text }}</p>
        <footer class="hash-footer">
          <strong>SHA-256</strong><code>{{ selected.source_hash }}</code>
        </footer>
      </article>
      <div v-else class="panel empty-state">
        <AppIcon name="book" :size="30" />
        <h3>{{ t('selectDocument') }}</h3>
      </div>
    </div>
    <ConfirmDialog
      v-if="modal"
      :title="t(modal.action === 'delete' ? 'deleteDocument' : 'changeScope')"
      :confirm-label="t(modal.action === 'delete' ? 'delete' : 'confirm')"
      :busy="busy"
      :danger="modal.action === 'delete'"
      @cancel="modal = null"
      @confirm="apply"
      ><p>
        {{
          t(
            modal.action === 'delete'
              ? 'deleteDocumentHint'
              : modal.action === 'caller_safe'
                ? 'callerSafeHint'
                : 'makePrivateHint',
          )
        }}
      </p>
      <strong dir="auto">{{ modal.document.title }}</strong></ConfirmDialog
    >
  </section>
</template>
