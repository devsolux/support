<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { RecordingSnapshot } from '../domain/types';
import { duration } from '../domain/workbench';
import AppIcon from './AppIcon.vue';

const props = defineProps<{
  recording: RecordingSnapshot;
  active: boolean;
  speechReady: boolean;
  busy: boolean;
  modifier: string;
}>();
const emit = defineEmits<{ record: []; stop: []; cancel: [] }>();
const { t } = useI18n();
const BARS = 28;
const silence = () => Array<number>(BARS).fill(0);
// The native side reports a level about twelve times a second. The newest one enters at the end of the waveform.
const levels = ref(silence());
const level = computed(() => Math.min(1, Math.max(0, props.recording.level)));
watch(
  () => props.recording,
  (now, before) => {
    if (now.session_id !== before.session_id) levels.value = silence();
    if (now.phase === 'recording') levels.value = [...levels.value.slice(1), level.value];
  },
);
</script>
<template>
  <footer class="capture-bar" :class="{ 'is-recording': active }">
    <div class="capture-info">
      <strong role="status">{{ t(active || speechReady ? recording.phase : 'modelNotConfigured') }}</strong>
      <p>{{ t(active ? 'captureLimit' : 'capturePrivacy') }}</p>
    </div>
    <template v-if="active">
      <div
        class="audio-meter"
        role="meter"
        :aria-label="t('microphone')"
        :aria-valuenow="Math.round(level * 100)"
        :aria-valuemin="0"
        :aria-valuemax="100"
      >
        <span v-for="(value, index) in levels" :key="index" :style="{ height: `${10 + value * 90}%` }" />
      </div>
      <span class="elapsed" dir="ltr">{{ duration(recording.elapsed_ms) }}</span>
    </template>
    <div class="capture-controls">
      <template v-if="active">
        <button
          class="icon-button"
          :disabled="recording.phase === 'finalizing'"
          :aria-label="t('cancelCapture')"
          :title="t('cancelCapture')"
          @click="emit('cancel')"
        >
          <AppIcon name="close" :size="18" /></button
        ><button class="primary record-button" :disabled="recording.phase === 'finalizing'" @click="emit('stop')">
          <AppIcon name="stop" :size="15" />{{ t('stop') }}
        </button>
      </template>
      <template v-else>
        <kbd v-if="speechReady" class="shortcut-hint">{{ modifier }}⇧ {{ t('spaceKey') }}</kbd
        ><button class="record-button" :class="{ primary: speechReady }" :disabled="busy" @click="emit('record')">
          <AppIcon name="mic" :size="16" />{{ t(speechReady ? 'record' : 'setUpSpeech') }}
        </button>
      </template>
    </div>
  </footer>
</template>
