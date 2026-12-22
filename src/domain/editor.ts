import type { AppError, Note, RecordingSnapshot, Settings } from './types.ts';
import { MAX_AI_INPUT_BYTES, MAX_TEXT_BYTES } from './types.ts';

export interface Draft {
  id: string;
  title: string;
  text: string;
  baseTitle: string;
  baseText: string;
  baseRevision: number;
}
export interface NoteEdit {
  id: string;
  title: string;
  text: string;
  expected_revision: number;
}
export function makeDraft(note?: Note): Draft {
  return {
    id: note?.id ?? '',
    title: note?.title ?? '',
    text: note?.text ?? '',
    baseTitle: note?.title ?? '',
    baseText: note?.text ?? '',
    baseRevision: note?.revision ?? 0,
  };
}
export function isDirty(draft: Draft): boolean {
  return draft.title !== draft.baseTitle || draft.text !== draft.baseText;
}
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
// Native limits count UTF-8 bytes, while `maxlength` counts UTF-16 units. Truncate whole
// characters so non-Latin input cannot exceed a limit the user is never shown.
export function clampBytes(text: string, max: number): string {
  if (byteLength(text) <= max) return text;
  let result = '';
  let bytes = 0;
  for (const character of text) {
    bytes += byteLength(character);
    if (bytes > max) break;
    result += character;
  }
  return result;
}
// Like `maxlength`, an oversized insertion loses its own end, never the text after the caret.
export function clampInsertion(text: string, caret: number, max: number): { text: string; caret: number } {
  if (byteLength(text) <= max) return { text, caret };
  const after = text.slice(caret);
  const before = clampBytes(text.slice(0, caret), Math.max(0, max - byteLength(after)));
  return { text: clampBytes(before + after, max), caret: before.length };
}
export function editSnapshot(draft: Draft): NoteEdit {
  if (!draft.id) throw { code: 'note_missing', message: 'Select a note.' } satisfies AppError;
  if (
    byteLength(draft.title) > 200 ||
    byteLength(draft.text) > MAX_TEXT_BYTES ||
    draft.title.includes('\0') ||
    draft.text.includes('\0')
  ) {
    throw {
      code: 'text_limit',
      message: 'The text is too long or contains unsupported characters.',
    } satisfies AppError;
  }
  return { id: draft.id, title: draft.title, text: draft.text, expected_revision: draft.baseRevision };
}
export function acknowledgeSave(draft: Draft, sent: NoteEdit, saved: Note): Draft {
  if (draft.id !== sent.id || saved.id !== sent.id || saved.revision <= sent.expected_revision) return draft;
  // Preserve edits made while the native save was in flight.
  return {
    ...draft,
    baseTitle: saved.title,
    baseText: saved.text,
    baseRevision: saved.revision,
    title: draft.title === sent.title ? saved.title : draft.title,
    text: draft.text === sent.text ? saved.text : draft.text,
  };
}
export function mergeNote(notes: readonly Note[], incoming: Note): Note[] {
  const current = notes.find((note) => note.id === incoming.id);
  if (current && current.revision >= incoming.revision) return [...notes];
  return [...notes.filter((note) => note.id !== incoming.id), incoming].sort(
    (a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id),
  );
}
export function acceptRecording(current: RecordingSnapshot, incoming: RecordingSnapshot): RecordingSnapshot {
  return incoming.revision >= current.revision ? incoming : current;
}
export function canSendToAi(settings: Settings, text: string): boolean {
  return (
    settings.ai.enabled && text.trim().length > 0 && byteLength(text) <= MAX_AI_INPUT_BYTES && !text.includes('\0')
  );
}
export function selectedAiModel(settings: Settings): string {
  return settings.ai[`${settings.ai.provider}_model`];
}
export function asAppError(value: unknown): AppError {
  if (
    value &&
    typeof value === 'object' &&
    'code' in value &&
    'message' in value &&
    typeof value.code === 'string' &&
    typeof value.message === 'string'
  )
    return { code: value.code, message: value.message };
  return { code: 'internal', message: 'The operation could not be completed. Please try again.' };
}
