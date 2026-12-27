import type { Note, UiLocale } from './types.ts';

export type Page = 'overview' | 'workspace' | 'library' | 'tickets' | 'knowledge' | 'delivery' | 'health' | 'settings';
/** The parts of Settings, in the order of their buttons. */
export const SETTINGS_PANES = ['general', 'dictation', 'ai', 'telephony', 'backup'] as const;
export type SettingsPane = (typeof SETTINGS_PANES)[number];
/** The commands of the macOS menu bar and the tray that the page carries out, as named in lib.rs. */
export const MENU_COMMANDS = ['about', 'settings', 'new-note', 'import', 'search'] as const;
export type MenuCommand = (typeof MENU_COMMANDS)[number];
export type NoteFilter = 'all' | 'pinned' | 'archived';
export type TicketStatus = 'in_progress' | 'open' | 'resolved';
export type DeliveryState = 'pending' | 'sending' | 'submitted' | 'delivery_unknown' | 'failed' | 'held' | 'cancelled';
export const INTENTS = [
  'information_request',
  'quote_request',
  'booking_request',
  'order_request',
  'complaint',
  'technical_support',
  'callback_request',
  'other',
] as const;
export type Intent = (typeof INTENTS)[number];
export interface IntakeRequest {
  category: Intent;
  statement: string;
  summary: string;
}
export interface ReviewEvent {
  at: number;
  action: string;
  reason: string;
}
export interface Ticket {
  id: string;
  note_id: string;
  note_revision: number;
  title: string;
  transcript: string;
  requests: IntakeRequest[];
  report_language: UiLocale;
  created_at: number;
  updated_at: number;
  revision: number;
  reviewed: boolean;
  review_reasons: string[];
  history: ReviewEvent[];
  queued: boolean;
  status: TicketStatus;
}
export interface Department {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  categories: Intent[];
  to: string[];
  cc: string[];
  fallback: boolean;
}
export interface SmtpSettings {
  enabled: boolean;
  host: string;
  port: number;
  security: 'tls' | 'starttls';
  username: string;
  from: string;
}
export interface Integrations {
  revision: number;
  smtp: SmtpSettings;
  departments: Department[];
}
export interface Delivery {
  id: string;
  ticket_id: string;
  department_id: string;
  department: string;
  recipient: string;
  recipient_kind: 'to' | 'cc';
  state: DeliveryState;
  attempts: number;
  next_attempt: number;
  created_at: number;
  updated_at: number;
  message_id: string;
  error_code: string | null;
}
export interface KnowledgeDocument {
  id: string;
  title: string;
  text: string;
  language: string;
  scope: 'private' | 'caller_safe';
  source_hash: string;
  created_at: number;
  version: number;
}
export interface KnowledgeHit {
  document_id: string;
  title: string;
  excerpt: string;
  source_hash: string;
}
export interface Workbench {
  revision: number;
  tickets: Ticket[];
  deliveries: Delivery[];
  documents: KnowledgeDocument[];
  integrations: Integrations;
  smtp_credential: 'saved' | 'missing' | 'locked';
}
export const EMPTY_WORKBENCH: Workbench = {
  revision: 0,
  tickets: [],
  deliveries: [],
  documents: [],
  smtp_credential: 'missing',
  integrations: {
    revision: 0,
    smtp: { enabled: false, host: '', port: 465, security: 'tls', username: '', from: '' },
    departments: [],
  },
};

export function noteTitle(note: Pick<Note, 'title' | 'text'>, fallback: string): string {
  return note.title.trim() || [...(note.text.trim().split('\n')[0] ?? '')].slice(0, 70).join('') || fallback;
}
export function wordCount(text: string, locale = 'en'): number {
  if (typeof Intl.Segmenter === 'function') {
    return [...new Intl.Segmenter(locale, { granularity: 'word' }).segment(text)].filter((part) => part.isWordLike)
      .length;
  }
  return text.trim() ? text.trim().split(/\s+/u).length : 0;
}
export function filterNotes(notes: readonly Note[], query: string, filter: NoteFilter, locale = 'en'): Note[] {
  const needle = query.normalize('NFKC').trim().toLocaleLowerCase(locale);
  return notes
    .filter((note) => {
      if (filter === 'archived' ? !note.archived : note.archived) return false;
      if (filter === 'pinned' && !note.pinned) return false;
      return !needle || `${note.title}\n${note.text}`.normalize('NFKC').toLocaleLowerCase(locale).includes(needle);
    })
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updated_at - a.updated_at || a.id.localeCompare(b.id));
}
export function ticketStatus(
  reviewed: boolean,
  reasons: readonly string[],
  queued: boolean,
  states: readonly DeliveryState[],
): TicketStatus {
  if (
    !reviewed ||
    reasons.length > 0 ||
    states.some((state) => ['failed', 'held', 'delivery_unknown', 'cancelled'].includes(state))
  )
    return 'open';
  if (!queued || states.length === 0 || states.some((state) => state === 'pending' || state === 'sending'))
    return 'in_progress';
  return 'resolved';
}
export function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${Math.floor(seconds / 60)
    .toString()
    .padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`;
}
export function addresses(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[;,\n]/u)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}
export function activityByDay(
  notes: readonly Note[],
  now: number,
  locale: string,
): { label: string; count: number; key: string }[] {
  const end = new Date(now);
  end.setHours(12, 0, 0, 0);
  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(end);
    date.setDate(date.getDate() - (6 - index));
    const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    return {
      key,
      label: new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date),
      count: notes.filter((note) => {
        const created = new Date(note.created_at);
        return `${created.getFullYear()}-${created.getMonth()}-${created.getDate()}` === key;
      }).length,
    };
  });
}
export interface AudiencePreview {
  departmentId: string;
  department: string;
  to: string[];
  cc: string[];
  requests: IntakeRequest[];
}

export function routingPreview(settings: Integrations, requests: readonly IntakeRequest[]): AudiencePreview[] {
  const enabled = settings.departments.filter((department) => department.enabled);
  const fallback = enabled.filter((department) => department.fallback);
  if (fallback.length > 1) throw { code: 'routing_conflict', message: 'Configure one enabled fallback department.' };
  const groups = new Map<string, AudiencePreview>();
  for (const request of requests) {
    const matches = enabled
      .filter((department) => department.categories.includes(request.category))
      .sort((a, b) => a.priority - b.priority);
    if (matches.length > 1 && matches[0]!.priority === matches[1]!.priority) {
      throw { code: 'routing_conflict', message: 'Matching departments must have different priorities.' };
    }
    const destination = matches[0] ?? fallback[0];
    if (!destination)
      throw { code: 'route_missing', message: 'Configure a department for every request before sending.' };
    const audience = groups.get(destination.id) ?? {
      departmentId: destination.id,
      department: destination.name,
      to: [...destination.to],
      cc: [...destination.cc],
      requests: [],
    };
    audience.requests.push({ ...request });
    groups.set(destination.id, audience);
  }
  // Rust makes the authoritative routing decision against these same configuration and report revisions.
  return [...groups.values()];
}

export function intakeSource(notes: readonly Note[], id: string): Note | null {
  const note = notes.find((item) => item.id === id);
  return note ? { ...note } : null;
}
