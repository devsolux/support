import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { commandChecks, validatePayload } from '../src/domain/validation.ts';

const settings = {
  schema_version: 1,
  ui_locale: 'en',
  theme: 'system',
  speech_language: 'en',
  model_id: null,
  audio_device: null,
  auto_copy: false,
  close_to_tray: true,
  speech_threshold: Math.fround(0.1),
  ai: { enabled: false, provider: 'openai', openai_model: '', anthropic_model: '', openrouter_model: '' },
};
test('settings accept native f32 rounding at the speech threshold boundary', () => {
  assert.doesNotThrow(() => validatePayload(commandChecks.save_settings, settings));
  for (const value of [NaN, Infinity, -0.1, 0.101]) {
    assert.throws(() => validatePayload(commandChecks.save_settings, { ...settings, speech_threshold: value }));
  }
  assert.doesNotThrow(() => validatePayload(commandChecks.save_settings, { ...settings, ui_locale: 'auto' }));
  for (const value of ['xx', 'multi', undefined])
    assert.throws(() => validatePayload(commandChecks.save_settings, { ...settings, ui_locale: value }));
});
test('the workspace opens with every version of the app, not only with the first one', () => {
  const bootstrap = {
    settings,
    notes: [],
    models: [],
    recording: {
      revision: 0,
      phase: 'idle',
      session_id: null,
      note_id: null,
      level: 0,
      elapsed_ms: 0,
      error: null,
    },
    credentials: { openai: 'missing', anthropic: 'missing', openrouter: 'missing' },
    supported_speech_languages: ['en'],
    shortcut_available: true,
    ai_note_id: null,
  };
  const own = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  for (const version of [own, '1.0.1', '2.10.0'])
    assert.doesNotThrow(() => validatePayload(commandChecks.bootstrap, { ...bootstrap, version }), version);
  for (const version of ['', '1.0', 'v1.0.0', 1, undefined])
    assert.throws(() => validatePayload(commandChecks.bootstrap, { ...bootstrap, version }));
});
