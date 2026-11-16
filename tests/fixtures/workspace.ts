import { SPEECH_LANGUAGES, type Bootstrap, type Note, type Settings } from '../../src/domain/types';

export const settings = (): Settings => ({
  schema_version: 1,
  ui_locale: 'en',
  theme: 'system',
  speech_language: 'tr',
  model_id: null,
  audio_device: null,
  auto_copy: false,
  close_to_tray: true,
  speech_threshold: 0.008,
  ai: { enabled: false, provider: 'openai', openai_model: '', anthropic_model: '', openrouter_model: '' },
});
export const note = (id = 'synthetic-note', revision = 0): Note => ({
  id,
  revision,
  title: 'Synthetic note',
  text: 'Please send a quote.',
  ai_text: '',
  ai_source: null,
  warning: null,
  pinned: false,
  archived: false,
  created_at: 1,
  updated_at: 1,
});
export const workspace = (): Bootstrap => ({
  version: '1.0.0',
  settings: settings(),
  notes: [note()],
  models: [],
  recording: { revision: 0, phase: 'idle', session_id: null, note_id: null, level: 0, elapsed_ms: 0, error: null },
  credentials: { openai: 'missing', anthropic: 'missing', openrouter: 'missing' },
  supported_speech_languages: [...SPEECH_LANGUAGES],
  shortcut_available: true,
  ai_note_id: null,
});
