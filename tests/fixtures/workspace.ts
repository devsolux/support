import type { About, ReleaseBlock } from '../../src/domain/about';
import { EMPTY_WORKBENCH, type Workbench } from '../../src/domain/workbench';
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
/** One category with these entries. */
export const release = (...entries: string[]): About['notes'] => ({
  version: '1.0.0',
  date: '2026-01-01',
  blocks: [
    { type: 'heading', level: 3, content: [{ type: 'text', text: 'Added' }] },
    {
      type: 'list',
      start: null,
      items: entries.map((text): ReleaseBlock[] => [{ type: 'paragraph', content: [{ type: 'text', text }] }]),
    },
  ],
});
export const about = (notes: About['notes'] = release('A synthetic change.')): About => ({
  name: 'Support',
  version: '1.0.0',
  notes,
});
/** An intake with a handoff and a document, so that addresses, identifiers, and user text appear together. */
export const filledWorkbench = (): Workbench => ({
  ...structuredClone(EMPTY_WORKBENCH),
  tickets: [
    {
      id: '3f2a9c10-synthetic',
      note_id: 'synthetic-note',
      note_revision: 0,
      title: 'Synthetic intake',
      transcript: 'Please send a quote.',
      requests: [{ category: 'quote_request', statement: 'Please send a quote.', summary: 'A quote is requested.' }],
      report_language: 'en',
      created_at: Date.UTC(2026, 0, 5, 9),
      updated_at: Date.UTC(2026, 0, 5, 9),
      revision: 0,
      reviewed: true,
      review_reasons: [],
      history: [
        { at: Date.UTC(2026, 0, 5, 9), action: 'created', reason: 'Text intake created by the local operator.' },
        { at: Date.UTC(2026, 0, 5, 10), action: 'reviewed', reason: 'Checked against the synthetic source.' },
      ],
      queued: true,
      status: 'in_progress',
    },
  ],
  deliveries: [
    {
      id: 'synthetic-delivery',
      ticket_id: '3f2a9c10-synthetic',
      department_id: 'synthetic-department',
      department: 'Synthetic sales',
      recipient: 'sales@example.test',
      recipient_kind: 'to',
      state: 'pending',
      attempts: 1,
      next_attempt: Date.UTC(2026, 0, 6, 9),
      created_at: Date.UTC(2026, 0, 5, 10),
      updated_at: Date.UTC(2026, 0, 5, 10),
      message_id: '<synthetic@example.test>',
      error_code: null,
    },
  ],
  documents: [
    {
      id: 'synthetic-document',
      title: 'Synthetic opening hours.txt',
      text: 'Open on weekdays.',
      language: 'en',
      scope: 'private',
      source_hash: 'a'.repeat(64),
      created_at: Date.UTC(2026, 0, 5),
      version: 1,
    },
  ],
});
