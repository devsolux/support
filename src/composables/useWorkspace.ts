import { computed, onScopeDispose, ref, watch } from 'vue';
import { invoke } from '../native';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { listen } from '../native';
import {
  acknowledgeSave,
  acceptRecording,
  asAppError,
  editSnapshot,
  isDirty,
  makeDraft,
  mergeNote,
} from '../domain/editor';
import { interfaceLanguage } from '../domain/language';
import { WorkspaceEvents } from '../domain/synchronization';
import type { AiRequest, AppError, Bootstrap, Note, RecordingSnapshot, Settings, UiLocale } from '../domain/types';

export function useWorkspace(onCloseRequested?: (quit: boolean) => Promise<void>) {
  const data = ref<Bootstrap | null>(null);
  const draft = ref(makeDraft());
  const error = ref<AppError | null>(null);
  const loading = ref(true);
  const saving = ref(false);
  const pending = ref(false);
  const closeBlocked = ref(false);
  const systemLanguage = ref<UiLocale>('en');
  const language = computed(() => interfaceLanguage(data.value?.settings.ui_locale, systemLanguage.value));
  const ready = computed(() => data.value !== null);
  const selected = computed(() => data.value?.notes.find((note) => note.id === draft.value.id) ?? null);
  const dirty = computed(() => isDirty(draft.value));
  const recordingActive = computed(() => !!data.value && data.value.recording.phase !== 'idle');
  const noteBusy = computed(
    () =>
      !!data.value &&
      ((recordingActive.value && data.value.recording.note_id === draft.value.id) ||
        data.value.ai_note_id === draft.value.id),
  );
  let saveTask: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unlisteners: UnlistenFn[] = [];
  let disposed = false;
  let followNote: string | null = null;
  let following = false;
  let refreshGeneration = 0;
  const events = new WorkspaceEvents();

  function fail(value: unknown) {
    error.value = asAppError(value);
  }
  function adopt(note: Note) {
    // The event of a save arrives before its reply. An edit that was undone in the meantime looks clean until then.
    if (!saveTask && draft.value.id === note.id && !dirty.value && note.revision >= draft.value.baseRevision)
      draft.value = makeDraft(note);
  }
  function receiveNote(note: Note) {
    if (!events.note(note) || !data.value) return;
    data.value.notes = mergeNote(data.value.notes, note);
    adopt(note);
    void followRecording();
  }
  async function followRecording() {
    if (following || !followNote || !data.value?.notes.some((note) => note.id === followNote)) return;
    following = true;
    const id = followNote;
    try {
      await selectNote(id);
      followNote = null;
    } catch (value) {
      fail(value);
      followNote = null;
    } finally {
      following = false;
    }
  }
  function receiveRecording(snapshot: RecordingSnapshot) {
    if (!events.recordingState(snapshot) || !data.value) return;
    const prior = data.value.recording;
    data.value.recording = acceptRecording(prior, snapshot);
    if (snapshot.revision < prior.revision) return;
    if (snapshot.session_id && snapshot.session_id !== prior.session_id) {
      followNote = snapshot.note_id;
      void followRecording();
    }
    // Discarding pending audio is the user's own request, not a failure to report.
    if (snapshot.error && snapshot.error.code !== 'recording_cancelled') fail(snapshot.error);
  }
  async function flush(): Promise<void> {
    clearTimeout(timer);
    if (saveTask) {
      await saveTask;
      if (dirty.value) return flush();
      return;
    }
    if (!dirty.value || !draft.value.id) return;
    saving.value = true;
    saveTask = (async () => {
      while (dirty.value) {
        const sent = editSnapshot(draft.value);
        const note = await invoke<Note>('save_note', { edit: sent });
        if (note.id !== sent.id || note.revision <= sent.expected_revision) {
          throw {
            code: 'conflict',
            message: 'The save did not acknowledge this revision. Your draft is still available.',
          };
        }
        draft.value = acknowledgeSave(draft.value, sent, note);
        receiveNote(note);
      }
    })();
    try {
      await saveTask;
    } finally {
      saveTask = null;
      saving.value = false;
      if (selected.value) adopt(selected.value);
    }
  }
  watch(
    () => [draft.value.title, draft.value.text],
    () => {
      clearTimeout(timer);
      if (dirty.value)
        timer = setTimeout(() => {
          void flush().catch(fail);
        }, 650);
    },
  );
  async function selectNote(id: string) {
    if (id === draft.value.id) return;
    await flush();
    const note = data.value?.notes.find((note) => note.id === id);
    if (note) draft.value = makeDraft(note);
  }
  function receiveDeletion(id: string) {
    events.deleteNote(id);
    if (data.value) data.value.notes = data.value.notes.filter((note) => note.id !== id);
    if (draft.value.id === id) draft.value = makeDraft(data.value?.notes[0]);
  }
  async function detectLanguage() {
    try {
      systemLanguage.value = await invoke<UiLocale>('system_language');
    } catch {
      // Without an answer the last known language stays; at the start that is English.
    }
  }
  async function refresh() {
    await flush();
    const generation = ++refreshGeneration;
    const requestedAt = events.cursor();
    const received = await invoke<Bootstrap>('bootstrap');
    if (disposed || generation !== refreshGeneration) return;
    const snapshot = events.reconcile(received, requestedAt);
    const session = data.value?.recording.session_id;
    data.value = snapshot;
    const existing = snapshot.notes.find((note) => note.id === draft.value.id);
    if (existing && !dirty.value) draft.value = makeDraft(existing);
    else if (!draft.value.id) draft.value = makeDraft(snapshot.notes[0]);
    // Only a recording that is new here opens its note; during one, another note may be open.
    if (snapshot.recording.phase !== 'idle' && snapshot.recording.session_id !== session)
      followNote = snapshot.recording.note_id;
    void followRecording();
  }
  async function initialize() {
    loading.value = true;
    error.value = null;
    window.addEventListener('languagechange', detectLanguage);
    try {
      if (!unlisteners.length) {
        const registrations: Array<() => Promise<UnlistenFn>> = [
          () => listen<Note>('support:note', (event) => receiveNote(event.payload), fail),
          () =>
            listen(
              'support:reload',
              () => {
                void refresh().catch(fail);
              },
              fail,
            ),
          () => listen<RecordingSnapshot>('support:recording', (event) => receiveRecording(event.payload), fail),
          () => listen<string>('support:note-deleted', (event) => receiveDeletion(event.payload), fail),
          () =>
            listen<string | null>(
              'support:ai-state',
              (event) => {
                events.aiState(event.payload);
                if (data.value) data.value.ai_note_id = event.payload;
              },
              fail,
            ),
          () =>
            listen<Settings>(
              'support:settings',
              (event) => {
                events.settingsState(event.payload);
                if (data.value) data.value.settings = event.payload;
              },
              fail,
            ),
          () =>
            listen<UiLocale>(
              'support:system-language',
              (event) => {
                systemLanguage.value = event.payload;
              },
              fail,
            ),
          () =>
            listen<boolean>(
              'support:close-requested',
              (event) => {
                void (onCloseRequested ?? close)(event.payload).catch(fail);
              },
              fail,
            ),
        ];
        try {
          for (const registration of registrations) {
            if (disposed) return;
            const unlisten = await registration();
            if (disposed) unlisten();
            else unlisteners.push(unlisten);
          }
        } catch (value) {
          unlisteners.splice(0).forEach((unlisten) => unlisten());
          throw value;
        }
      }
      // Asked first, so that a workspace that cannot open explains itself in the right language.
      if (!disposed) await detectLanguage();
      if (!disposed) await refresh();
    } catch (value) {
      fail(value);
    } finally {
      loading.value = false;
    }
  }
  async function perform<T>(operation: () => Promise<T>): Promise<T | undefined> {
    if (pending.value) return undefined;
    pending.value = true;
    error.value = null;
    try {
      return await operation();
    } catch (value) {
      fail(value);
      return undefined;
    } finally {
      pending.value = false;
    }
  }
  async function newNote() {
    await flush();
    const note = await invoke<Note>('create_note');
    receiveNote(note);
    // The previous note can be edited until the new one exists, so it is saved once more.
    await selectNote(note.id);
  }
  async function removeNote(id: string = draft.value.id) {
    if (!id) return;
    await flush();
    await invoke('delete_note', { id });
    receiveDeletion(id);
  }
  async function startRecording(noteId: string | null = draft.value.id || null) {
    await flush();
    const snapshot = await invoke<RecordingSnapshot>('start_recording', { noteId });
    receiveRecording(snapshot);
  }
  async function processNote(request: AiRequest) {
    await flush();
    try {
      receiveNote(await invoke<Note>('process_note', { request }));
    } catch (value) {
      // Cancel AI is the user's own request, not a failure to report.
      if (asAppError(value).code !== 'cancelled') throw value;
    }
  }
  async function close(quit: boolean) {
    if (closeBlocked.value) throw { code: 'settings_draft', message: 'Apply or discard settings before closing.' };
    await flush();
    await invoke('finish_close', { quit });
  }
  function discardDraft() {
    const note = data.value?.notes.find((note) => note.id === draft.value.id);
    if (note) {
      draft.value = makeDraft(note);
      error.value = null;
    }
  }
  onScopeDispose(() => {
    disposed = true;
    clearTimeout(timer);
    window.removeEventListener('languagechange', detectLanguage);
    unlisteners.splice(0).forEach((unlisten) => unlisten());
  });
  return {
    data,
    language,
    draft,
    error,
    loading,
    saving,
    pending,
    closeBlocked,
    ready,
    selected,
    dirty,
    recordingActive,
    noteBusy,
    fail,
    initialize,
    refresh,
    perform,
    flush,
    selectNote,
    newNote,
    removeNote,
    startRecording,
    processNote,
    close,
    discardDraft,
  };
}
