import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceEvents } from '../src/domain/synchronization.ts';

const note = (id = 'n1', revision = 1) => ({
  id,
  revision,
  title: '',
  text: `revision ${revision}`,
  ai_text: '',
  ai_source: null,
  warning: null,
  created_at: 1,
  updated_at: revision,
});
const settings = (ui_locale = 'en') => ({
  schema_version: 1,
  ui_locale,
  theme: 'system',
  speech_language: 'en',
  model_id: null,
  audio_device: null,
  auto_copy: false,
  close_to_tray: true,
  speech_threshold: 0.008,
  ai: { enabled: false, provider: 'openai', openai_model: '', anthropic_model: '', openrouter_model: '' },
});
const recording = (revision = 1) => ({
  revision,
  phase: 'idle',
  session_id: null,
  note_id: null,
  level: 0,
  elapsed_ms: 0,
  error: null,
});
const snapshot = () => ({
  version: '1.0.0',
  settings: settings(),
  notes: [note()],
  models: [],
  recording: recording(),
  credentials: { openai: 'missing', anthropic: 'missing', openrouter: 'missing' },
  supported_speech_languages: ['en'],
  shortcut_available: true,
  ai_note_id: null,
});

test('buffers committed text received before the initial snapshot', () => {
  const events = new WorkspaceEvents();
  events.note(note('n2', 3));
  assert.deepEqual(
    events.reconcile(snapshot(), 0).notes.map((item) => item.id),
    ['n2', 'n1'],
  );
});
test('a late snapshot never overwrites a newer note revision', () => {
  const events = new WorkspaceEvents();
  events.note(note('n1', 4));
  assert.equal(events.reconcile(snapshot(), 0).notes[0].revision, 4);
});
test('a newer snapshot supersedes an older buffered note', () => {
  const events = new WorkspaceEvents();
  events.note(note('n1', 1));
  const data = snapshot();
  data.notes = [note('n1', 9)];
  assert.equal(events.reconcile(data, events.cursor()).notes[0].revision, 9);
});
test('out-of-order note events are ignored', () => {
  const events = new WorkspaceEvents();
  events.note(note('n1', 4));
  assert.equal(events.note(note('n1', 2)), false);
  assert.equal(events.reconcile(snapshot(), 0).notes[0].revision, 4);
});
test('deleted notes cannot be resurrected by an old snapshot', () => {
  const events = new WorkspaceEvents();
  events.deleteNote('n1');
  assert.deepEqual(events.reconcile(snapshot(), 0).notes, []);
});
test('late events cannot resurrect deleted text', () => {
  const events = new WorkspaceEvents();
  events.note(note());
  events.deleteNote('n1');
  assert.equal(events.note(note('n1', 9)), false);
  assert.deepEqual(events.reconcile(snapshot(), 0).notes, []);
});
test('recording events are retained before bootstrap completes', () => {
  const events = new WorkspaceEvents();
  events.recordingState(recording(7));
  assert.equal(events.reconcile(snapshot(), 0).recording.revision, 7);
});
test('recording event order is monotonic', () => {
  const events = new WorkspaceEvents();
  events.recordingState(recording(7));
  assert.equal(events.recordingState(recording(2)), false);
});
test('newer recording snapshots are not replaced by older events', () => {
  const events = new WorkspaceEvents();
  events.recordingState(recording(2));
  const data = snapshot();
  data.recording = recording(9);
  assert.equal(events.reconcile(data, 0).recording.revision, 9);
});
test('settings events arriving during a snapshot request win', () => {
  const events = new WorkspaceEvents();
  const start = events.cursor();
  events.settingsState(settings('tr'));
  assert.equal(events.reconcile(snapshot(), start).settings.ui_locale, 'tr');
});
test('a fresh snapshot supersedes earlier settings events', () => {
  const events = new WorkspaceEvents();
  events.settingsState(settings('tr'));
  assert.equal(events.reconcile(snapshot(), events.cursor()).settings.ui_locale, 'en');
});
test('AI completion cannot be replaced by a stale busy snapshot', () => {
  const events = new WorkspaceEvents();
  const start = events.cursor();
  events.aiState(null);
  const data = snapshot();
  data.ai_note_id = 'n1';
  assert.equal(events.reconcile(data, start).ai_note_id, null);
});
test('AI admission cannot be replaced by a stale idle snapshot', () => {
  const events = new WorkspaceEvents();
  const start = events.cursor();
  events.aiState('n1');
  assert.equal(events.reconcile(snapshot(), start).ai_note_id, 'n1');
});
test('reconciliation does not mutate the supplied snapshot', () => {
  const events = new WorkspaceEvents();
  const data = snapshot();
  events.deleteNote('n1');
  events.settingsState(settings('de'));
  events.reconcile(data, 0);
  assert.equal(data.notes.length, 1);
  assert.equal(data.settings.ui_locale, 'en');
});

test('a fresh restore snapshot can reintroduce a previously deleted identity', () => {
  const events = new WorkspaceEvents();
  events.deleteNote('n1');
  const result = events.reconcile(snapshot(), events.cursor());
  assert.equal(result.notes.length, 1);
  assert.equal(events.note(note('n1', 2)), true);
});
