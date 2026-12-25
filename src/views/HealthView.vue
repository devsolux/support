<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Bootstrap } from '../domain/types';
import { PROVIDER_NAMES } from '../domain/types';
import type { Page, SettingsPane, Workbench } from '../domain/workbench';
import AppIcon from '../components/AppIcon.vue';
const props = defineProps<{ workspace: Bootstrap; workbench: Workbench }>();
const emit = defineEmits<{ navigate: [page: Page, pane?: SettingsPane]; refresh: [] }>();
const { t } = useI18n();
const model = computed(() => props.workspace.models.find((item) => item.id === props.workspace.settings.model_id));
const aiConfigured = computed(
  () =>
    props.workspace.settings.ai.enabled &&
    props.workspace.credentials[props.workspace.settings.ai.provider] === 'saved' &&
    !!props.workspace.settings.ai[`${props.workspace.settings.ai.provider}_model`],
);
</script>
<template>
  <section class="page health-page" aria-labelledby="health-heading">
    <div class="page-heading">
      <h1 id="health-heading">{{ t('systemHealth') }}</h1>
      <button @click="emit('refresh')"><AppIcon name="refresh" :size="15" />{{ t('refresh') }}</button>
    </div>
    <p class="page-description">{{ t('healthDescription') }}</p>
    <section class="panel">
      <header class="panel-heading">
        <h2>{{ t('desktopReadiness') }}</h2>
        <span class="muted small">{{ t('version', { version: workspace.version }) }}</span>
      </header>
      <div class="rows">
        <div class="row">
          <AppIcon name="lock" :size="18" />
          <div class="row-text">
            <h3>{{ t('encryptedStorage') }}</h3>
            <p>{{ t('storageHealthHint') }}</p>
          </div>
          <span class="badge success">{{ t('ready') }}</span>
        </div>
        <button class="row" @click="emit('navigate', 'settings', 'dictation')">
          <AppIcon name="mic" :size="18" />
          <span class="row-text">
            <strong>{{ t('speechModel') }}</strong>
            <span>
              <bdi>{{ model?.name ?? t('modelNotConfigured') }}</bdi>
            </span>
          </span>
          <span class="badge" :class="{ success: !!model, warning: !model }">{{
            t(model ? 'imported' : 'setupRequired')
          }}</span><AppIcon name="chevronRight" :size="14" />
        </button>
        <div class="row">
          <AppIcon name="keyboard" :size="18" />
          <div class="row-text">
            <h3>{{ t('desktopShortcut') }}</h3>
            <p>{{ t(workspace.shortcut_available ? 'shortcut' : 'shortcutUnavailable') }}</p>
          </div>
          <span
            class="badge"
            :class="{ success: workspace.shortcut_available, warning: !workspace.shortcut_available }"
            >{{ t(workspace.shortcut_available ? 'ready' : 'unavailable') }}</span
          >
        </div>
        <button class="row" @click="emit('navigate', 'settings', 'ai')">
          <AppIcon name="sparkles" :size="18" />
          <span class="row-text">
            <strong>{{ t('optionalAi') }}</strong>
            <span>
              {{
                workspace.settings.ai.enabled ? PROVIDER_NAMES[workspace.settings.ai.provider] : t('disabledByDefault')
              }}
            </span>
          </span>
          <span class="badge">{{ t(aiConfigured ? 'configuredNotTested' : 'notConfigured') }}</span><AppIcon
            name="chevronRight"
            :size="14"
          />
        </button>
        <button class="row" @click="emit('navigate', 'delivery')">
          <AppIcon name="mail" :size="18" />
          <span class="row-text">
            <strong>{{ t('smtpConnection') }}</strong>
            <span>
              <bdi>{{ workbench.integrations.smtp.host || t('notConfigured') }}</bdi>
            </span>
          </span>
          <span class="badge">{{
            t(workbench.integrations.smtp.enabled ? 'configuredNotTested' : 'disabled')
          }}</span><AppIcon name="chevronRight" :size="14" />
        </button>
      </div>
    </section>
    <section class="panel scope-panel">
      <header class="panel-heading">
        <h2>{{ t('integrationAvailability') }}</h2>
      </header>
      <p>{{ t('integrationBoundary') }}</p>
      <div class="capability-grid">
        <article>
          <h3>{{ t('inboundTelephony') }}</h3>
          <span class="badge warning">{{ t('sip_voice_unavailable') }}</span>
          <p>{{ t('sipVoiceBoundary') }}</p>
          <button type="button" @click="emit('navigate', 'settings', 'telephony')">{{ t('telephony') }}</button>
        </article>
        <article>
          <h3>{{ t('crmIntegration') }}</h3>
          <span class="badge warning">{{ t('notImplemented') }}</span>
          <p>{{ t('crmBoundary') }}</p>
        </article>
        <article>
          <h3>{{ t('advancedKnowledge') }}</h3>
          <span class="badge">{{ t('lexicalSearchOnly') }}</span>
          <p>{{ t('knowledgeBoundary') }}</p>
        </article>
      </div>
    </section>
    <section class="panel privacy-panel">
      <header class="panel-heading">
        <h2>{{ t('privacyBoundaries') }}</h2>
      </header>
      <p>{{ t('privacyBoundaryHint') }}</p>
      <p>{{ t('memoryBoundaryHint') }}</p>
    </section>
  </section>
</template>
