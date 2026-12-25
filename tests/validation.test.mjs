import test from 'node:test';
import assert from 'node:assert/strict';
import { commandChecks, validatePayload } from '../src/domain/validation.ts';

test('settings accept native f32 rounding at the speech threshold boundary', () => {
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
  assert.doesNotThrow(() => validatePayload(commandChecks.save_settings, settings));
  for (const value of [NaN, Infinity, -0.1, 0.101]) {
    assert.throws(() => validatePayload(commandChecks.save_settings, { ...settings, speech_threshold: value }));
  }
  assert.doesNotThrow(() => validatePayload(commandChecks.save_settings, { ...settings, ui_locale: 'auto' }));
  for (const value of ['xx', 'multi', undefined])
    assert.throws(() => validatePayload(commandChecks.save_settings, { ...settings, ui_locale: value }));
});
