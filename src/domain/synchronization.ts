import { acceptRecording, mergeNote } from './editor.ts';
import type { Bootstrap, Note, RecordingSnapshot, Settings } from './types.ts';

/** Reconcile desktop events with snapshots requested before those events arrived. */
export class WorkspaceEvents {
  private sequence = 0;
  private readonly notes = new Map<string, Note>();
  private readonly deleted = new Map<string, number>();
  private recording: RecordingSnapshot | null = null;
  private settings: { sequence: number; value: Settings } | null = null;
  private ai: { sequence: number; value: string | null } | null = null;

  cursor(): number {
    return this.sequence;
  }

  note(note: Note): boolean {
    if (this.deleted.has(note.id)) return false;
    const current = this.notes.get(note.id);
    if (current && current.revision > note.revision) return false;
    this.notes.set(note.id, note);
    this.sequence += 1;
    return true;
  }

  deleteNote(id: string): void {
    this.deleted.set(id, this.sequence + 1);
    this.notes.delete(id);
    this.sequence += 1;
  }

  recordingState(snapshot: RecordingSnapshot): boolean {
    if (this.recording && this.recording.revision > snapshot.revision) return false;
    this.recording = snapshot;
    this.sequence += 1;
    return true;
  }

  settingsState(value: Settings): void {
    this.settings = { sequence: ++this.sequence, value };
  }

  aiState(value: string | null): void {
    this.ai = { sequence: ++this.sequence, value };
  }

  reconcile(snapshot: Bootstrap, requestedAt: number): Bootstrap {
    // A snapshot requested after deletion may contain an explicitly restored note.
    for (const note of snapshot.notes) {
      const deletion = this.deleted.get(note.id);
      if (deletion !== undefined && deletion <= requestedAt) this.deleted.delete(note.id);
    }
    let notes = snapshot.notes.filter((note) => !this.deleted.has(note.id));
    for (const note of this.notes.values()) notes = mergeNote(notes, note);
    return {
      ...snapshot,
      notes,
      recording: this.recording ? acceptRecording(snapshot.recording, this.recording) : snapshot.recording,
      settings: this.settings && this.settings.sequence > requestedAt ? this.settings.value : snapshot.settings,
      ai_note_id: this.ai && this.ai.sequence > requestedAt ? this.ai.value : snapshot.ai_note_id,
    };
  }
}
