import { LOCALE_PREFERENCES, PROVIDERS, SPEECH_LANGUAGES, UI_LOCALES } from './types.ts';
import { INTENTS, MENU_COMMANDS } from './workbench.ts';

type Check = (value: unknown) => boolean;
const text: Check = (value) => typeof value === 'string';
const bool: Check = (value) => typeof value === 'boolean';
const integer: Check = (value) => Number.isSafeInteger(value) && Number(value) >= 0;
const date: Check = (value) => integer(value) && Number(value) <= 8_640_000_000_000_000;
const nullable =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);
const oneOf =
  (values: readonly unknown[]): Check =>
  (value) =>
    values.includes(value);
const list =
  (check: Check, max = 1000): Check =>
  (value) =>
    Array.isArray(value) && value.length <= max && value.every(check);
const shape =
  (fields: Record<string, Check>): Check =>
  (value) =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(fields).every(
      ([key, check]) => Object.hasOwn(value, key) && check((value as Record<string, unknown>)[key]),
    );
const bounded =
  (max: number): Check =>
  (value) =>
    text(value) && new TextEncoder().encode(value as string).length <= max && !(value as string).includes('\0');
// Any release may answer here. A fixed number would lock people out of their workspace after an update.
const appVersion: Check = (value) => text(value) && /^\d+\.\d+\.\d+$/.test(value as string);
const credential = oneOf(['saved', 'missing', 'locked']);
export const isNote = shape({
  id: text,
  title: bounded(200),
  text: bounded(200_000),
  ai_text: bounded(100_000),
  ai_source: nullable(text),
  warning: nullable(text),
  pinned: bool,
  archived: bool,
  created_at: date,
  updated_at: date,
  revision: integer,
});
export const isSettings = shape({
  schema_version: oneOf([1]),
  ui_locale: oneOf(LOCALE_PREFERENCES),
  theme: oneOf(['light', 'dark', 'system']),
  speech_language: oneOf(SPEECH_LANGUAGES),
  model_id: nullable(text),
  audio_device: nullable(text),
  auto_copy: bool,
  close_to_tray: bool,
  // Rust stores this value as f32; JSON may carry its widened representation.
  speech_threshold: (value) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0.001 && value <= Math.fround(0.1),
  ai: shape({
    enabled: bool,
    provider: oneOf(PROVIDERS),
    openai_model: text,
    anthropic_model: text,
    openrouter_model: text,
  }),
});
export const isRecording = shape({
  revision: integer,
  phase: oneOf(['idle', 'starting', 'recording', 'finalizing']),
  session_id: nullable(text),
  note_id: nullable(text),
  level: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1,
  elapsed_ms: integer,
  error: nullable(shape({ code: text, message: text })),
});
const model = shape({ id: text, name: text, size_bytes: integer, multilingual: bool });
export const isBootstrap = shape({
  version: appVersion,
  settings: isSettings,
  notes: list(isNote),
  models: list(model),
  recording: isRecording,
  credentials: shape(Object.fromEntries(PROVIDERS.map((provider) => [provider, credential]))),
  supported_speech_languages: list(oneOf(SPEECH_LANGUAGES), 45),
  shortcut_available: bool,
  ai_note_id: nullable(text),
});
const request = shape({ category: oneOf(INTENTS), statement: bounded(8000), summary: bounded(8000) });
const ticket = shape({
  id: text,
  note_id: text,
  note_revision: integer,
  title: bounded(200),
  transcript: bounded(200_000),
  requests: list(request, 20),
  report_language: oneOf(UI_LOCALES),
  created_at: date,
  updated_at: date,
  revision: integer,
  reviewed: bool,
  review_reasons: list(text, 200),
  history: list(shape({ at: date, action: text, reason: text }), 200),
  queued: bool,
  status: oneOf(['open', 'in_progress', 'resolved']),
});
const integrations = shape({
  revision: integer,
  smtp: shape({
    enabled: bool,
    host: text,
    port: (value) => integer(value) && Number(value) > 0 && Number(value) <= 65535,
    security: oneOf(['tls', 'starttls']),
    username: text,
    from: text,
  }),
  departments: list(
    shape({
      id: text,
      name: text,
      enabled: bool,
      priority: integer,
      categories: list(oneOf(INTENTS), 8),
      to: list(text, 30),
      cc: list(text, 30),
      fallback: bool,
    }),
    50,
  ),
});
const document = shape({
  id: text,
  title: bounded(200),
  text: bounded(200_000),
  language: oneOf(SPEECH_LANGUAGES.filter((language) => language !== 'multi')),
  scope: oneOf(['private', 'caller_safe']),
  source_hash: text,
  created_at: date,
  version: integer,
});
const delivery = shape({
  id: text,
  ticket_id: text,
  department_id: text,
  department: text,
  recipient: text,
  recipient_kind: oneOf(['to', 'cc']),
  state: oneOf(['pending', 'sending', 'submitted', 'delivery_unknown', 'failed', 'held', 'cancelled']),
  attempts: integer,
  next_attempt: date,
  created_at: date,
  updated_at: date,
  message_id: text,
  error_code: nullable(text),
});
export const isWorkbench = shape({
  revision: integer,
  tickets: list(ticket),
  deliveries: list(delivery),
  documents: list(document, 100),
  integrations,
  smtp_credential: credential,
});
const unit: Check = (value) => value === null || value === undefined;
const trunkConfig = shape({
  id: text,
  name: bounded(100),
  profile_id: text,
  profile_version: integer,
  mode: oneOf(['registration', 'direct']),
  transport: oneOf(['udp', 'tcp', 'tls']),
  registrar: text,
  port: integer,
  identity: text,
  username: text,
  bind: text,
  advertised: text,
  renewal_seconds: integer,
  trusted_ips: list(text, 64),
  tls_ca_pem: bounded(128000),
  diagnostic_number: text,
  enabled: bool,
});
const phoneEdit = shape({
  id: text,
  input: text,
  region: text,
  extension: text,
  trunk_id: text,
  provider_id: text,
  label: text,
  timezone: text,
  speech_language: oneOf(SPEECH_LANGUAGES),
  report_language: oneOf(UI_LOCALES),
  greeting: bounded(2000),
  enabled: bool,
});
const phoneNumber = shape({
  schema_version: oneOf([1]),
  edit: phoneEdit,
  e164: text,
  validated_at: date,
  observed_at: nullable(date),
});
const sipCheck = shape({
  request_id: text,
  trunk_id: text,
  phase: oneOf(['checking', 'checked', 'failed', 'cancelled', 'expired', 'saved', 'save_failed']),
  code: nullable(text),
  duration_ms: integer,
  receipt: nullable(text),
});
export const isTelephonySnapshot = shape({
  revision: integer,
  numbers: list(phoneNumber, 500),
  checks: list(sipCheck, 16),
  trunks: list(
    shape({
      config: trunkConfig,
      checked_at: date,
      credential_present: bool,
      signaling: bool,
      media: bool,
      admission: bool,
      blockers: list(text, 20),
    }),
    16,
  ),
});
/** One of several shapes, told apart by the field `type`. */
const variant =
  (shapes: Record<string, Record<string, Check>>): Check =>
  (value) => {
    const type = (value as { type?: unknown } | null)?.type;
    return typeof type === 'string' && Object.hasOwn(shapes, type) && shape(shapes[type]!)(value);
  };
// The notes are part of the app itself, so their length needs no limit. Both kinds of parts can contain more of their kind.
const releaseInlines: Check = (value) => list(releaseInline, Infinity)(value);
const releaseBlocks: Check = (value) => list(releaseBlock, Infinity)(value);
const releaseInline = variant({
  text: { text },
  code: { text },
  strong: { content: releaseInlines },
  emphasis: { content: releaseInlines },
  break: {},
});
const releaseBlock = variant({
  heading: { level: oneOf([1, 2, 3, 4, 5, 6]), content: releaseInlines },
  paragraph: { content: releaseInlines },
  list: { start: nullable(integer), items: list(releaseBlocks, Infinity) },
  quote: { blocks: releaseBlocks },
  code: { text },
  rule: {},
});
export const isAbout = shape({
  name: text,
  version: text,
  notes: nullable(
    shape({
      version: text,
      date: nullable((value) => text(value) && /^\d{4}-\d{2}-\d{2}$/.test(value as string)),
      blocks: releaseBlocks,
    }),
  ),
});
export const commandChecks: Record<string, Check> = {
  about: isAbout,
  telephony_profiles: list(
    shape({
      id: text,
      product: text,
      version: integer,
      mode: oneOf(['registration', 'direct']),
      transports: list(oneOf(['udp', 'tcp', 'tls']), 3),
      source: text,
      check_available: bool,
    }),
    16,
  ),
  telephony_snapshot: isTelephonySnapshot,
  telephony_check: sipCheck,
  telephony_cancel: (value) => value === null,
  telephony_commit: shape({ request_id: text, trunk_id: text, revision: integer }),
  telephony_disable: (value) => value === null,
  phone_normalize: text,
  phone_save: phoneNumber,
  phone_remove: (value) => value === null,
  phone_import_preview: shape({
    revision: integer,
    rows: list(shape({ row: integer, number: nullable(phoneNumber), error: nullable(text) }), 100),
  }),
  phone_import_commit: integer,
  bootstrap: isBootstrap,
  system_language: oneOf(UI_LOCALES),
  create_note: isNote,
  save_note: isNote,
  process_note: isNote,
  set_note_flags: isNote,
  save_settings: isSettings,
  audio_devices: list(text),
  import_model: nullable(model),
  start_recording: isRecording,
  export_note: bool,
  workbench_snapshot: isWorkbench,
  create_ticket: ticket,
  save_integrations: integrations,
  test_smtp: bool,
  import_text: bool,
  export_backup: bool,
  restore_backup: nullable(integer),
  search_knowledge: list(shape({ document_id: text, title: text, excerpt: text, source_hash: text }), 12),
  ...Object.fromEntries(
    [
      'delete_note',
      'delete_model',
      'save_provider_key',
      'remove_provider_key',
      'stop_recording',
      'cancel_ai',
      'finish_close',
      'review_ticket',
      'queue_ticket',
      'save_smtp_secret',
      'delivery_action',
      'knowledge_action',
      'delete_ticket',
    ].map((name) => [name, unit]),
  ),
};
export const eventChecks: Record<string, Check> = {
  'support:note': isNote,
  'support:recording': isRecording,
  'support:settings': isSettings,
  'support:system-language': oneOf(UI_LOCALES),
  'support:note-deleted': text,
  'support:ai-state': nullable(text),
  'support:close-requested': bool,
  'support:menu': oneOf(MENU_COMMANDS),
  'support:reload': unit,
  'support:workbench': integer,
};
export function validatePayload(check: Check | undefined, value: unknown): void {
  if (!check?.(value))
    throw {
      code: 'invalid_payload',
      message: 'The desktop returned invalid data. Retry or restart Support; the current draft was preserved.',
    };
}
