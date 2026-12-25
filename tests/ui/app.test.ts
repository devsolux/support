import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import App from '../../src/App.vue';
import en from '../../src/locales/en.json';
import { EMPTY_WORKBENCH } from '../../src/domain/workbench';
import { note, settings, workspace } from '../fixtures/workspace';

type Handler = (event: { payload: unknown }) => void;
const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), handlers: new Map<string, unknown>() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc.invoke, isTauri: () => true }));
vi.mock('@tauri-apps/api/event', () => ({ listen: ipc.listen }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));
let replies: Record<string, () => unknown> = {};
let wrapper: { unmount: () => void } | undefined;
const speechModel = { id: 'synthetic-model', name: 'Synthetic', size_bytes: 1, multilingual: true };
const send = (event: string, payload: unknown) => (ipc.handlers.get(event) as Handler)({ payload });
const calls = (name: string) => ipc.invoke.mock.calls.filter(([command]) => command === name);
beforeEach(() => {
  replies = {
    bootstrap: () => ({
      ...workspace(),
      models: [speechModel],
      settings: { ...settings(), model_id: speechModel.id },
    }),
    system_language: () => 'en',
    workbench_snapshot: () => structuredClone(EMPTY_WORKBENCH),
  };
  ipc.handlers.clear();
  ipc.listen.mockReset().mockImplementation(async (event: string, handler: unknown) => {
    ipc.handlers.set(event, handler);
    return () => {};
  });
  ipc.invoke.mockReset().mockImplementation(async (command: string) => {
    const reply = replies[command];
    if (!reply) throw new Error(`Unexpected test command ${command}`);
    return reply();
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  wrapper?.unmount();
  vi.unstubAllGlobals();
});
async function openApp() {
  const app = mount(App, {
    global: { plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })] },
  });
  wrapper = app;
  await flushPromises();
  return app;
}
function rejectWith(code: string) {
  return () => {
    throw { code, message: 'Synthetic failure' };
  };
}

test('dictation from Overview leaves note creation and cleanup to the native recorder', async () => {
  const app = await openApp();
  replies.start_recording = rejectWith('busy');
  await app.find('.record-button').trigger('click');
  await flushPromises();
  expect(calls('start_recording')).toEqual([['start_recording', { noteId: null }]]);
  expect(calls('create_note')).toHaveLength(0);
});
test('a native note created for dictation is opened when recording starts', async () => {
  const app = await openApp();
  const created = { ...note('dictated'), title: '', text: '', revision: 1 };
  const recording = {
    ...workspace().recording,
    revision: 1,
    phase: 'starting',
    session_id: 'synthetic-session',
    note_id: created.id,
  };
  replies.start_recording = () => {
    send('support:recording', recording);
    send('support:note', created);
    return recording;
  };
  await app.find('.record-button').trigger('click');
  await flushPromises();
  expect((app.find('#note-text').element as HTMLTextAreaElement).value).toBe('');
  expect(app.find('.error-banner').exists()).toBe(false);
});
test('discarding pending audio is not reported as a failure, and a lost microphone is', async () => {
  const app = await openApp();
  const stopped = (revision: number, code: string) => ({
    ...workspace().recording,
    revision,
    error: { code, message: 'Synthetic result' },
  });
  send('support:recording', stopped(1, 'recording_cancelled'));
  await flushPromises();
  expect(app.find('.error-banner').exists()).toBe(false);
  send('support:recording', stopped(2, 'microphone'));
  await flushPromises();
  expect(app.find('.error-banner p').text()).toBe(en.errorMicrophone);
});
test.each([
  ['history_full', en.errorCapacity],
  ['workspace_limit', en.errorCapacity],
  ['invalid_document', en.errorDocument],
  ['export_failed', en.errorExport],
  ['smtp_test_failed', en.errorRouting],
  ['smtp_tls', en.errorRouting],
  ['audio_format', en.errorMicrophone],
  ['transcription_failed', en.errorModel],
])('native code %s explains what to do next', async (code, message) => {
  const app = await openApp();
  replies.create_note = rejectWith(code);
  await app.find('.new-note-button').trigger('click');
  await flushPromises();
  expect(app.find('.error-banner p').text()).toBe(message);
});
