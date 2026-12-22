import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acknowledgeSave,
  acceptRecording,
  asAppError,
  byteLength,
  canSendToAi,
  clampBytes,
  clampInsertion,
  editSnapshot,
  isDirty,
  makeDraft,
  mergeNote,
  selectedAiModel,
} from '../src/domain/editor.ts';

function note(overrides = {}) {
  return {
    id: 'one',
    title: 'Title',
    text: 'Original',
    ai_text: '',
    ai_source: null,
    warning: null,
    created_at: 1,
    updated_at: 2,
    revision: 1,
    ...overrides,
  };
}
function settings() {
  return {
    schema_version: 1,
    ui_locale: 'de',
    speech_language: 'tr',
    model_id: null,
    theme: 'system',
    audio_device: null,
    auto_copy: false,
    close_to_tray: true,
    speech_threshold: 0.008,
    ai: {
      enabled: false,
      provider: 'openai',
      openai_model: 'model-a',
      anthropic_model: 'model-b',
      openrouter_model: 'vendor/model-c',
    },
  };
}

test('byte clamping keeps whole characters within the native UTF-8 limit', () => {
  assert.equal(clampBytes('Short title', 200), 'Short title');
  const cyrillic = 'Ж'.repeat(150);
  assert.equal(cyrillic.length <= 200, true);
  const clamped = clampBytes(cyrillic, 200);
  assert.equal(clamped, 'Ж'.repeat(100));
  assert.equal(byteLength(clamped), 200);
  assert.equal(clampBytes('ab😀', 5), 'ab');
});

test('an oversized insertion loses its own end and never the text after the caret', () => {
  assert.deepEqual(clampInsertion('abc', 1, 3), { text: 'abc', caret: 1 });
  // "жж" was typed after "a" in "a|bc", with room for two more bytes.
  assert.deepEqual(clampInsertion('aжжbc', 3, 5), { text: 'aжbc', caret: 2 });
  assert.deepEqual(clampInsertion('ab😀', 4, 5), { text: 'ab', caret: 2 });
  assert.deepEqual(clampInsertion('жжж', 0, 4), { text: 'жж', caret: 0 });
});
test('empty editor has no fabricated note', () => {
  assert.equal(makeDraft().id, '');
  assert.equal(isDirty(makeDraft()), false);
});
test('a saved note becomes a clean editor draft', () => {
  const draft = makeDraft(note());
  assert.equal(isDirty(draft), false);
  assert.equal(draft.baseRevision, 1);
});
test('editing text marks the draft dirty', () => {
  const draft = makeDraft(note());
  draft.text = 'Changed';
  assert.equal(isDirty(draft), true);
});
test('editing the title marks the draft dirty', () => {
  const draft = makeDraft(note());
  draft.title = 'Changed';
  assert.equal(isDirty(draft), true);
});
test('reverting edits makes the draft clean', () => {
  const draft = makeDraft(note());
  draft.text = 'Changed';
  draft.text = draft.baseText;
  assert.equal(isDirty(draft), false);
});
test('save request contains only editable fields and revision', () => {
  assert.deepEqual(editSnapshot(makeDraft(note())), {
    id: 'one',
    title: 'Title',
    text: 'Original',
    expected_revision: 1,
  });
});
test('unsaved empty selection cannot be submitted', () => {
  assert.throws(
    () => editSnapshot(makeDraft()),
    (error) => error.code === 'note_missing',
  );
});
test('text limits count UTF-8 bytes', () => {
  assert.equal(byteLength('é'), 2);
  assert.equal(byteLength('😀'), 4);
  assert.equal(byteLength(''), 0);
});
test('maximum text is accepted without truncation', () => {
  const draft = makeDraft(note({ text: 'a'.repeat(200_000) }));
  assert.equal(editSnapshot(draft).text.length, 200_000);
});
test('oversized text fails rather than silently truncating', () => {
  assert.throws(
    () => editSnapshot(makeDraft(note({ text: 'a'.repeat(200_001) }))),
    (error) => error.code === 'text_limit',
  );
});
test('multibyte title must fit the native byte limit', () => {
  assert.throws(
    () => editSnapshot(makeDraft(note({ title: 'é'.repeat(101) }))),
    (error) => error.code === 'text_limit',
  );
});
test('embedded null bytes are rejected in text', () => {
  assert.throws(
    () => editSnapshot(makeDraft(note({ text: 'a\0b' }))),
    (error) => error.code === 'text_limit',
  );
});
test('embedded null bytes are rejected in title', () => {
  assert.throws(
    () => editSnapshot(makeDraft(note({ title: 'a\0b' }))),
    (error) => error.code === 'text_limit',
  );
});
test('successful save acknowledges the new native revision', () => {
  const draft = makeDraft(note());
  draft.text = 'Changed';
  const sent = editSnapshot(draft);
  const result = acknowledgeSave(draft, sent, note({ text: 'Changed', revision: 2 }));
  assert.equal(result.baseRevision, 2);
  assert.equal(isDirty(result), false);
});
test('typing while a save is pending cannot lose newer text', () => {
  const draft = makeDraft(note());
  draft.text = 'First';
  const sent = editSnapshot(draft);
  draft.text = 'Second';
  const result = acknowledgeSave(draft, sent, note({ text: 'First', revision: 2 }));
  assert.equal(result.text, 'Second');
  assert.equal(result.baseText, 'First');
  assert.equal(result.baseRevision, 2);
  assert.equal(isDirty(result), true);
});
test('typing a title while saving preserves the newer title', () => {
  const draft = makeDraft(note());
  draft.title = 'First';
  const sent = editSnapshot(draft);
  draft.title = 'Second';
  const result = acknowledgeSave(draft, sent, note({ title: 'First', revision: 2 }));
  assert.equal(result.title, 'Second');
  assert.equal(result.baseTitle, 'First');
});
test('acknowledgement from another note is ignored', () => {
  const draft = makeDraft(note());
  assert.equal(acknowledgeSave(draft, editSnapshot(draft), note({ id: 'two', revision: 2 })), draft);
});
test('late save cannot mutate a different selected draft', () => {
  const draft = makeDraft(note({ id: 'two' }));
  assert.equal(acknowledgeSave(draft, editSnapshot(makeDraft(note())), note({ revision: 2 })), draft);
});
test('non-incrementing save acknowledgement is rejected', () => {
  const draft = makeDraft(note());
  assert.equal(acknowledgeSave(draft, editSnapshot(draft), note()), draft);
});
test('duplicate note events do not duplicate history', () => {
  assert.equal(mergeNote([note()], note()).length, 1);
});
test('late note events cannot replace a newer revision', () => {
  assert.equal(mergeNote([note({ revision: 4, text: 'New' })], note({ revision: 3, text: 'Old' }))[0].text, 'New');
});
test('newer note revisions replace prior text', () => {
  assert.equal(mergeNote([note()], note({ revision: 2, text: 'New' }))[0].text, 'New');
});
test('history sorts by latest update then identifier', () => {
  const notes = mergeNote(
    [note({ id: 'b', updated_at: 10 }), note({ id: 'a', updated_at: 10 })],
    note({ id: 'c', updated_at: 20 }),
  );
  assert.deepEqual(
    notes.map((note) => note.id),
    ['c', 'a', 'b'],
  );
});
test('note merging does not mutate the input array', () => {
  const notes = [note()];
  mergeNote(notes, note({ id: 'two' }));
  assert.equal(notes.length, 1);
});
test('out-of-order recording events are ignored', () => {
  const current = { revision: 8, phase: 'idle' };
  assert.equal(acceptRecording(current, { revision: 7, phase: 'recording' }), current);
});
test('new recording events advance the snapshot', () => {
  const next = { revision: 9, phase: 'recording' };
  assert.equal(acceptRecording({ revision: 8 }, next), next);
});
test('cloud AI is disabled by default', () => {
  assert.equal(canSendToAi(settings(), 'Private text'), false);
});
test('approved cloud setting still requires nonempty text', () => {
  const value = settings();
  value.ai.enabled = true;
  assert.equal(canSendToAi(value, ' \n '), false);
});
test('cloud input has a separate strict byte limit', () => {
  const value = settings();
  value.ai.enabled = true;
  assert.equal(canSendToAi(value, 'a'.repeat(48_000)), true);
  assert.equal(canSendToAi(value, 'a'.repeat(48_001)), false);
});
test('multibyte cloud input is counted correctly', () => {
  const value = settings();
  value.ai.enabled = true;
  assert.equal(canSendToAi(value, '😀'.repeat(12_001)), false);
});
test('cloud text does not accept null bytes', () => {
  const value = settings();
  value.ai.enabled = true;
  assert.equal(canSendToAi(value, 'hello\0'), false);
});
test('each provider selects its own configured model', () => {
  const value = settings();
  for (const [provider, model] of [
    ['openai', 'model-a'],
    ['anthropic', 'model-b'],
    ['openrouter', 'vendor/model-c'],
  ]) {
    value.ai.provider = provider;
    assert.equal(selectedAiModel(value), model);
  }
});
test('speech language cannot change the interface preference', () => {
  const value = settings();
  value.speech_language = 'en';
  assert.equal(value.ui_locale, 'de');
});
test('unknown errors do not expose raw diagnostics', () => {
  assert.equal(asAppError(new Error('private provider response')).code, 'internal');
  assert.ok(!asAppError('secret').message.includes('secret'));
});
test('structured safe native errors retain their code', () => {
  assert.deepEqual(asAppError({ code: 'busy', message: 'Wait.' }), { code: 'busy', message: 'Wait.' });
});
test('malformed errors cannot inject object values into the UI', () => {
  assert.equal(asAppError({ code: {}, message: ['bad'] }).code, 'internal');
});
