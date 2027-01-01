<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { invoke } from '../native';
import { LANGUAGE_NAMES, SPEECH_LANGUAGES, UI_LOCALES } from '../domain/types';
import {
  blankPhone,
  blankTrunk,
  type CheckSnapshot,
  type PhoneEdit,
  type PhoneImportPreview,
  type ProviderProfile,
  type TelephonySnapshot,
  type TrunkConfig,
} from '../domain/telephony';
import { useFormat } from '../composables/useFormat';
import AppIcon from './AppIcon.vue';
import { vMaxBytes } from '../composables/maxBytes';
const emit = defineEmits<{ dirty: [value: boolean] }>();
const { t, te, locale } = useI18n();
const id = useId();
const { number } = useFormat();
// Non-telephony codes (vault_locked, invalid_payload) have no SIP label; never show raw codes.
const label = (code: string) => (te(code, 'en') ? t(code) : t('sip_internal'));
const section = ref('sipTrunks');
const sections = ['sipTrunks', 'phoneNumbers', 'telephonyDiagnostics'];
const profiles = ref<ProviderProfile[]>([]);
const snapshot = ref<TelephonySnapshot>({ revision: 0, trunks: [], numbers: [], checks: [] });
const trunk = ref<TrunkConfig | null>(null);
const phone = ref<PhoneEdit | null>(null);
const password = ref('');
const secretAction = ref<'keep' | 'replace' | 'clear'>('replace');
const trusted = ref('');
const approved = ref(false);
const check = ref<CheckSnapshot | null>(null);
const requestId = ref<string | null>(null);
const baseRevision = ref(0);
const normalized = ref('');
const query = ref('');
const issue = ref('');
const notice = ref('');
const busy = ref(false);
const importText = ref('');
const importPreview = ref<PhoneImportPreview | null>(null);
const importId = ref(crypto.randomUUID());
let timer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
const dirty = computed(() => !!trunk.value || !!phone.value || !!importText.value || busy.value);
watch(dirty, (value) => emit('dirty', value));
const checking = computed(() => check.value?.phase === 'checking');
const selectedProfile = computed(() => profiles.value.find((p) => p.id === trunk.value?.profile_id));
const filteredTrunks = computed(() =>
  snapshot.value.trunks.filter((s) =>
    `${s.config.name} ${s.config.profile_id}`
      .toLocaleLowerCase(locale.value)
      .includes(query.value.toLocaleLowerCase(locale.value)),
  ),
);
const filteredPhones = computed(() =>
  snapshot.value.numbers.filter((n) =>
    `${n.e164} ${n.edit.label}`.toLocaleLowerCase(locale.value).includes(query.value.toLocaleLowerCase(locale.value)),
  ),
);
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
function fail(error: unknown) {
  issue.value = typeof error === 'object' && error && 'code' in error ? String(error.code) : 'sip_internal';
}
async function run(fn: () => Promise<void>, propagate = false) {
  if (busy.value) {
    if (propagate) throw { code: 'busy', message: 'An operation is still running.' };
    return;
  }
  busy.value = true;
  issue.value = '';
  notice.value = '';
  try {
    await fn();
  } catch (error) {
    fail(error);
    if (propagate) throw error;
  } finally {
    busy.value = false;
  }
}
async function refresh() {
  const value = await invoke<TelephonySnapshot>('telephony_snapshot');
  if (disposed) return;
  snapshot.value = value;
  if (requestId.value) check.value = value.checks.find((c) => c.request_id === requestId.value) ?? check.value;
}
async function poll() {
  try {
    await refresh();
  } catch (error) {
    fail(error);
  }
  if (!disposed) timer = setTimeout(() => void poll(), 1000);
}
onMounted(async () => {
  try {
    profiles.value = await invoke<ProviderProfile[]>('telephony_profiles');
  } catch (error) {
    fail(error);
  }
  void poll();
});
function invalidate() {
  const id = requestId.value;
  requestId.value = null;
  check.value = null;
  if (id) void invoke('telephony_cancel', { requestId: id }).catch(fail);
}
watch([trunk, trusted, secretAction], invalidate, { deep: true, flush: 'sync' });
watch(
  password,
  () => {
    if (!busy.value) invalidate();
  },
  { flush: 'sync' },
);
watch(
  () => [phone.value?.id, phone.value?.input, phone.value?.region],
  () => {
    normalized.value = '';
  },
  { flush: 'sync' },
);
watch(importText, () => {
  importPreview.value = null;
  importId.value = crypto.randomUUID();
});
onBeforeUnmount(() => {
  disposed = true;
  clearTimeout(timer);
  invalidate();
  password.value = '';
  emit('dirty', false);
});
function editTrunk(value?: TrunkConfig) {
  invalidate();
  password.value = '';
  approved.value = false;
  issue.value = '';
  notice.value = '';
  trunk.value = value ? clone(value) : blankTrunk();
  trusted.value = trunk.value.trusted_ips.join('\n');
  secretAction.value = value ? 'keep' : 'replace';
  baseRevision.value = snapshot.value.revision;
}
function chooseProfile() {
  const p = selectedProfile.value;
  if (!trunk.value || !p) return;
  trunk.value.mode = p.mode;
  trunk.value.profile_version = p.version;
  trunk.value.transport = p.transports[0] ?? 'udp';
  trunk.value.registrar = '';
  trunk.value.identity = '';
  trunk.value.username = '';
  trunk.value.diagnostic_number = '';
  trunk.value.tls_ca_pem = '';
  password.value = '';
  secretAction.value = p.mode === 'direct' ? 'clear' : 'replace';
  approved.value = false;
}
async function validateAndCheck() {
  await run(async () => {
    // A result that can still be saved belongs to exactly these fields, and checking again would only discard it.
    if (!trunk.value || check.value?.receipt) return;
    const id = crypto.randomUUID();
    requestId.value = id;
    const config = clone(trunk.value);
    config.trusted_ips = trusted.value.split(/[\s,]+/).filter(Boolean);
    const secret =
      secretAction.value === 'replace' ? { action: 'replace', value: password.value } : { action: secretAction.value };
    password.value = '';
    check.value = { request_id: id, trunk_id: config.id, phase: 'checking', code: null, duration_ms: 0, receipt: null };
    try {
      const result = await invoke<CheckSnapshot>('telephony_check', {
        request: {
          request_id: id,
          base_revision: baseRevision.value,
          config,
          secret,
          registration_risk_accepted: approved.value,
        },
      });
      if (requestId.value === id) check.value = result;
    } catch (error) {
      if (requestId.value === id) {
        check.value = null;
        requestId.value = null;
      }
      // Tauri itself refuses an address or a number that cannot be read, and then answers with a plain text.
      if (typeof error === 'string') throw { code: 'sip_invalid_config', message: error };
      throw error;
    }
  });
}
async function saveTrunk() {
  await run(async () => {
    if (!requestId.value || !check.value?.receipt) return;
    await invoke('telephony_commit', { requestId: requestId.value, receipt: check.value.receipt });
    requestId.value = null;
    check.value = null;
    trunk.value = null;
    password.value = '';
    notice.value = 'sip_saved';
    await refresh();
  });
}
async function discard() {
  if (requestId.value) await invoke('telephony_cancel', { requestId: requestId.value });
  requestId.value = null;
  check.value = null;
  trunk.value = null;
  phone.value = null;
  password.value = '';
  importText.value = '';
  issue.value = '';
}
defineExpose({ discardChanges: () => run(discard, true), busy });
function editPhone(value?: PhoneEdit) {
  phone.value = value ? clone(value) : blankPhone();
  normalized.value = '';
  baseRevision.value = snapshot.value.revision;
}
async function normalizePhone() {
  if (!phone.value) return;
  const { id, input, region } = phone.value;
  const result = await invoke<string>('phone_normalize', { input, region: region || null });
  if (phone.value?.id === id && phone.value.input === input && phone.value.region === region) normalized.value = result;
}
async function savePhone() {
  await run(async () => {
    if (!phone.value || !normalized.value) return;
    await invoke('phone_save', {
      edit: clone(phone.value),
      normalized: normalized.value,
      revision: baseRevision.value,
    });
    phone.value = null;
    notice.value = 'phoneSavedDisabled';
    await refresh();
  });
}
async function removeTrunk(id: string, remove: boolean) {
  await run(async () => {
    await invoke('telephony_disable', { id, revision: snapshot.value.revision, remove });
    await refresh();
  });
}
async function removePhone(id: string) {
  await run(async () => {
    await invoke('phone_remove', { id, revision: snapshot.value.revision });
    await refresh();
  });
}
async function previewImport() {
  await run(async () => {
    const input = importText.value;
    const id = importId.value;
    const preview = await invoke<PhoneImportPreview>('phone_import_preview', { input });
    if (!disposed && importId.value === id && importText.value === input) importPreview.value = preview;
  });
}
async function commitImport() {
  await run(async () => {
    if (!importPreview.value || importPreview.value.rows.some((r) => r.error)) return;
    await invoke('phone_import_commit', {
      input: importText.value,
      revision: importPreview.value.revision,
      requestId: importId.value,
    });
    importText.value = '';
    notice.value = 'phoneSavedDisabled';
    await refresh();
  });
}
</script>
<template>
  <section class="panel setting-group telephony-panel" aria-labelledby="telephony-heading">
    <h2 id="telephony-heading">{{ t('telephony') }}</h2>
    <p class="help">{{ t('sipVoiceBoundary') }}</p>
    <nav class="segmented" :aria-label="t('telephony')">
      <button
        v-for="s in sections"
        :key="s"
        type="button"
        :aria-pressed="section === s"
        :disabled="dirty && section !== s"
        @click="
          section = s;
          query = '';
        "
      >
        {{ t(s) }}
      </button>
    </nav>
    <p v-if="issue" role="alert" class="notice-banner">{{ label(issue) }}</p>
    <p v-if="notice" role="status">{{ t(notice) }}</p>
    <template v-if="section === 'sipTrunks'">
      <div v-if="!trunk" class="collection-toolbar">
        <label class="search-field"
          ><AppIcon name="search" :size="15" /><input
            v-model="query"
            type="search"
            dir="auto"
            :placeholder="t('searchAction')"
            :aria-label="t('searchAction')" /></label
        ><button type="button" :disabled="busy" @click="editTrunk()">{{ t('addTrunk') }}</button>
      </div>
      <p v-if="!trunk && !snapshot.trunks.length" class="inline-empty">{{ t('noTrunks') }}</p>
      <ul v-if="!trunk" class="telephony-list">
        <li v-for="s in filteredTrunks" :key="s.config.id">
          <div>
            <strong dir="auto">{{ s.config.name }}</strong>
            <p>
              <bdi>{{ profiles.find((p) => p.id === s.config.profile_id)?.product }}</bdi>
            </p>
            <span class="badge">{{ t(s.signaling ? 'sip_checked' : 'sip_signaling_unverified') }}</span>
            <span class="badge warning">{{ t('sip_voice_unavailable') }}</span>
          </div>
          <div class="button-row">
            <button type="button" :disabled="busy" @click="editTrunk(s.config)">{{ t('edit') }}</button><button
              type="button"
              :disabled="busy || !s.config.enabled"
              @click="removeTrunk(s.config.id, false)"
            >
              {{ t('disable') }}</button
            ><button type="button" :disabled="busy" @click="removeTrunk(s.config.id, true)">{{ t('remove') }}</button>
          </div>
        </li>
      </ul>
      <form v-if="trunk" class="settings-form" @submit.prevent="validateAndCheck">
        <p class="help">{{ t('unsavedChanges') }}</p>
        <fieldset :disabled="busy || checking" :aria-labelledby="`${id}-sipTrunks`">
          <h2 :id="`${id}-sipTrunks`">{{ t('sipTrunks') }}</h2>
          <div class="form-grid">
            <label
              >{{ t('connectionName')
              }}<input v-model="trunk.name" dir="auto" v-max-bytes="100" maxlength="100" required
            /></label>
            <label
              >{{ t('providerProduct')
              }}<select v-model="trunk.profile_id" @change="chooseProfile">
                <option v-for="p in profiles" :key="p.id" :value="p.id">{{ p.product }}</option>
              </select></label
            >
          </div>
          <p v-if="!selectedProfile?.check_available" role="status">{{ t('sip_profile_unreviewed') }}</p>
          <p class="help">{{ t(trunk.mode === 'direct' ? 'directInboundHint' : 'registrationHint') }}</p>
          <template v-if="trunk.mode === 'registration'">
            <div class="form-grid">
              <label
                >{{ t('registrarHost') }}<input v-model="trunk.registrar" dir="ltr" maxlength="253" required /></label
              ><label
                >{{ t('port') }}<input v-model.number="trunk.port" type="number" min="1" max="65535" required
              /></label>
              <label>{{ t('sipIdentity') }}<input v-model="trunk.identity" dir="ltr" maxlength="128" required /></label
              ><label
                >{{ t('authenticationUsername')
                }}<input v-model="trunk.username" dir="ltr" maxlength="128" required autocomplete="off"
              /></label>
              <label
                >{{ t('secretEdit')
                }}<select v-model="secretAction">
                  <option value="keep">{{ t('keepSecret') }}</option>
                  <option value="replace">{{ t('replaceSecret') }}</option>
                  <option value="clear">{{ t('clearSecret') }}</option>
                </select></label
              >
              <label v-if="secretAction === 'replace'"
                >{{ t('password')
                }}<input v-model="password" type="password" dir="ltr" maxlength="1024" autocomplete="new-password"
              /></label>
            </div>
          </template>
          <div class="form-grid">
            <label
              >{{ t('sipBind')
              }}<input v-model="trunk.bind" dir="ltr" maxlength="64" placeholder="192.0.2.10:5060" required /></label
            ><label
              >{{ t('sipAdvertised')
              }}<input v-model="trunk.advertised" dir="ltr" maxlength="64" placeholder="203.0.113.10:5060" required
            /></label>
            <label
              >{{ t('sipTransport')
              }}<select v-model="trunk.transport">
                <option v-for="transport in selectedProfile?.transports" :key="transport" :value="transport">
                  {{ transport.toUpperCase() }}
                </option>
              </select></label
            >
            <label v-if="trunk.mode === 'registration'"
              >{{ t('sipRenewal')
              }}<input v-model.number="trunk.renewal_seconds" type="number" min="60" max="3600" required
            /></label>
          </div>
          <label
            >{{ t('sipTrustedIps') }}<textarea v-model="trusted" dir="ltr" rows="3" maxlength="4096" required />
          </label>
          <p class="help">{{ t('sipTrustHint') }}</p>
          <label v-if="trunk.transport === 'tls'"
            >{{ t('sipTlsCa') }}<textarea v-model="trunk.tls_ca_pem" dir="ltr" rows="4" maxlength="128000" required />
          </label>
          <label v-if="trunk.mode === 'direct'"
            >{{ t('diagnosticNumber')
            }}<input v-model="trunk.diagnostic_number" dir="ltr" maxlength="80" placeholder="+12025550123" required
          /></label>
          <label class="check-row"><input v-model="trunk.enabled" type="checkbox" />{{ t('enableSignaling') }}</label>
          <label v-if="trunk.mode === 'registration'" class="check-row"
            ><input v-model="approved" type="checkbox" required />{{ t('registrationRisk') }}</label
          >
        </fieldset>
        <p v-if="check" role="status" aria-live="polite">
          {{ t(`sip_${check.phase}`) }} · {{ number(check.duration_ms, { style: 'unit', unit: 'millisecond' })
          }}<span v-if="check.code"> — {{ label(check.code) }}</span>
        </p>
        <div class="button-row">
          <button
            class="primary"
            type="submit"
            :disabled="busy || checking || !!check?.receipt || !selectedProfile?.check_available"
          >
            {{ t('validateCheck') }}
          </button>
          <button
            type="button"
            :disabled="busy || !check?.receipt || !['checked', 'save_failed'].includes(check.phase)"
            @click="saveTrunk"
          >
            {{ t('saveConnection') }}
          </button>
          <button
            v-if="checking"
            type="button"
            @click="
              invalidate();
              password = '';
            "
          >
            {{ t('cancel') }}
          </button>
          <button type="button" :disabled="busy" @click="run(discard)">{{ t('discard') }}</button>
        </div>
      </form>
    </template>
    <template v-else-if="section === 'phoneNumbers'">
      <div v-if="!phone" class="collection-toolbar">
        <label class="search-field"
          ><AppIcon name="search" :size="15" /><input
            v-model="query"
            type="search"
            dir="auto"
            :placeholder="t('searchAction')"
            :aria-label="t('searchAction')" /></label
        ><button type="button" :disabled="busy || !!importText || !snapshot.trunks.length" @click="editPhone()">
          {{ t('addPhoneNumber') }}
        </button>
      </div>
      <p v-if="!phone && !snapshot.numbers.length" class="inline-empty">{{ t('noPhoneNumbers') }}</p>
      <ul v-if="!phone" class="telephony-list">
        <li v-for="n in filteredPhones" :key="n.edit.id">
          <div>
            <strong
              ><bdi dir="ltr">{{ n.e164 }}</bdi></strong
            >
            <p>
              <bdi>{{ n.edit.label }}</bdi> · <bdi dir="ltr">{{ n.edit.timezone }}</bdi>
            </p>
            <span class="badge">{{ t('phoneValidFormat') }}</span>
            <span class="badge">{{ t(n.observed_at ? 'phoneRouteObserved' : 'phoneRouteUnverified') }}</span>
          </div>
          <div class="button-row">
            <button type="button" :disabled="busy || !!importText" @click="editPhone(n.edit)">
              {{ t('edit') }}</button><button type="button" :disabled="busy" @click="removePhone(n.edit.id)">
              {{ t('remove') }}
            </button>
          </div>
        </li>
      </ul>
      <form v-if="phone" class="settings-form" @submit.prevent="savePhone">
        <fieldset :disabled="busy" :aria-labelledby="`${id}-phoneNumbers`">
          <h2 :id="`${id}-phoneNumbers`">{{ t('phoneNumbers') }}</h2>
          <div class="form-grid">
            <label>{{ t('publicNumber') }}<input v-model="phone.input" dir="ltr" maxlength="80" required /></label
            ><label
              >{{ t('parsingRegion') }}<input v-model="phone.region" dir="ltr" maxlength="2" placeholder="DE"
            /></label>
            <label
              >{{ t('extension')
              }}<input v-model="phone.extension" dir="ltr" maxlength="12" inputmode="numeric" /></label
            ><label
              >{{ t('connectionName')
              }}<select v-model="phone.trunk_id" required>
                <option value="">{{ t('chooseTrunk') }}</option>
                <option v-for="s in snapshot.trunks" :key="s.config.id" :value="s.config.id">
                  {{ s.config.name }}
                </option>
              </select></label
            >
            <label>{{ t('label') }}<input v-model="phone.label" dir="auto" v-max-bytes="100" maxlength="100" /></label
            ><label
              >{{ t('providerNumberId')
              }}<input v-model="phone.provider_id" dir="ltr" v-max-bytes="128" maxlength="128"
            /></label>
            <label
              >{{ t('businessTimezone')
              }}<input v-model="phone.timezone" dir="ltr" placeholder="Europe/Berlin" maxlength="80" required
            /></label>
            <label
              >{{ t('speechLanguage')
              }}<select v-model="phone.speech_language">
                <option v-for="l in SPEECH_LANGUAGES" :key="l" :value="l">
                  {{ l === 'multi' ? t('multilingual') : LANGUAGE_NAMES[l] }}
                </option>
              </select></label
            >
            <label
              >{{ t('reportLanguage')
              }}<select v-model="phone.report_language">
                <option v-for="l in UI_LOCALES" :key="l" :value="l">{{ LANGUAGE_NAMES[l] }}</option>
              </select></label
            >
          </div>
          <label
            >{{ t('greetingText')
            }}<textarea v-model="phone.greeting" dir="auto" v-max-bytes="2000" maxlength="2000" required />
          </label>
          <p class="help">{{ t('phoneSavedDisabled') }}</p>
        </fieldset>
        <p v-if="normalized" role="status">
          <i18n-t keypath="labelled" tag="span" scope="global"
            ><template #label>{{ t('normalizedNumber') }}</template
            ><template #value
              ><strong
                ><bdi dir="ltr">{{ normalized }}</bdi></strong
              ></template
            ></i18n-t
          >
          · {{ t('phoneValidFormat') }}
        </p>
        <div class="button-row">
          <button type="button" :disabled="busy || !phone.input.trim()" @click="run(normalizePhone)">
            {{ t('validateNumber') }}</button><button type="submit" :disabled="busy || !normalized">
            {{ t('save') }}</button
          ><button type="button" :disabled="busy" @click="run(discard)">{{ t('discard') }}</button>
        </div>
      </form>
      <details v-if="!phone">
        <summary>{{ t('phoneImport') }}</summary>
        <p class="help">{{ t('phoneImportHint') }}</p>
        <label
          >{{ t('phoneImportData')
          }}<textarea v-model="importText" dir="ltr" :disabled="busy" maxlength="256000" rows="6" /></label
        ><button type="button" :disabled="busy || !importText" @click="previewImport">{{ t('preview') }}</button>
        <ol v-if="importPreview">
          <li v-for="row in importPreview.rows" :key="row.row">
            <i18n-t keypath="labelled" tag="span" scope="global"
              ><template #label>{{ number(row.row) }}</template
              ><template #value
                ><bdi>{{ row.number?.e164 ?? label(row.error || 'phone_import_format') }}</bdi></template
              ></i18n-t
            >
          </li>
        </ol>
        <div class="button-row">
          <button
            type="button"
            :disabled="busy || !importPreview || importPreview.rows.some((r) => r.error)"
            @click="commitImport"
          >
            {{ t('save') }}</button><button type="button" :disabled="busy" @click="run(discard)">
            {{ t('discard') }}
          </button>
        </div>
      </details>
    </template>
    <template v-else>
      <p>{{ t('diagnosticsHint') }}</p>
      <ul class="telephony-list">
        <li v-for="s in snapshot.trunks" :key="s.config.id">
          <div>
            <strong dir="auto">{{ s.config.name }}</strong>
            <p>
              {{
                t('labelled', {
                  label: t('signalingReadiness'),
                  value: t(s.signaling ? 'sip_checked' : 'sip_signaling_unverified'),
                })
              }}
            </p>
            <p>{{ t('labelled', { label: t('mediaReadiness'), value: t('sip_voice_unavailable') }) }}</p>
            <p>{{ t('labelled', { label: t('admissionReadiness'), value: t('disabled') }) }}</p>
            <i18n-t keypath="labelled" tag="p" scope="global"
              ><template #label>{{ t('sipBind') }}</template
              ><template #value
                ><bdi dir="ltr">{{ s.config.bind }}</bdi></template
              ></i18n-t
            >
          </div>
        </li>
      </ul>
      <button type="button" :disabled="busy" @click="run(refresh)">{{ t('refresh') }}</button>
    </template>
  </section>
</template>
