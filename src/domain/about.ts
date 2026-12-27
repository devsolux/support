/** The notes of the running release, as src-tauri/src/about/notes.rs describes them. */
export type ReleaseInline =
  | { type: 'text' | 'code'; text: string }
  | { type: 'strong' | 'emphasis'; content: ReleaseInline[] }
  | { type: 'break' };
export type ReleaseBlock =
  | { type: 'heading'; level: number; content: ReleaseInline[] }
  | { type: 'paragraph'; content: ReleaseInline[] }
  | { type: 'list'; start: number | null; items: ReleaseBlock[][] }
  | { type: 'quote'; blocks: ReleaseBlock[] }
  | { type: 'code'; text: string }
  | { type: 'rule' };
export interface ReleaseNotes {
  version: string;
  /** A day without a time, such as 2026-12-26. */
  date: string | null;
  blocks: ReleaseBlock[];
}
export interface About {
  name: string;
  version: string;
  notes: ReleaseNotes | null;
}
