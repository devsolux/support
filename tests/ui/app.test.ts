import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import App from '../../src/App.vue';
import en from '../../src/locales/en.json';
import { EMPTY_WORKBENCH } from '../../src/domain/workbench';
import { about, note, settings, workspace } from '../fixtures/workspace';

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
    about: () => about(),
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
test('the recorder shows its state and level, and Cancel discards the audio', async () => {
  const app = await openApp();
  const bar = app.find('.capture-bar');
  expect(bar.text()).toContain(en.idle);
  expect(bar.find('.record-button').classes()).toContain('primary');
  const recording = { ...workspace().recording, revision: 1, phase: 'recording', session_id: 'synthetic-session' };
  send('support:recording', { ...recording, level: 0.5, elapsed_ms: 65_000 });
  await flushPromises();
  const meter = bar.find('[role="meter"]');
  expect(meter.attributes('aria-valuenow')).toBe('50');
  expect(bar.find('.elapsed').text()).toBe('01:05');
  // The newest level is at the end of the waveform, and the bars before it are still silent.
  const bars = meter.findAll('span').map((item) => (item.element as HTMLElement).style.height);
  expect(bars.at(-1)).toBe('55%');
  expect(bars.at(0)).toBe('10%');
  replies.stop_recording = () => null;
  await bar.find(`button[aria-label="${en.cancelCapture}"]`).trigger('click');
  await flushPromises();
  expect(calls('stop_recording')[0]?.[1]).toEqual({ abort: true });
});
test('without a speech model only Dictation offers the recorder, and it leads to the setup', async () => {
  replies.bootstrap = () => workspace();
  replies.audio_devices = () => [];
  replies.telephony_profiles = () => [];
  replies.telephony_snapshot = () => ({ revision: 0, trunks: [], numbers: [], checks: [] });
  const app = await openApp();
  expect(app.find('.capture-bar').exists()).toBe(false);
  await app.findAll('.sidebar nav button')[1]!.trigger('click');
  await flushPromises();
  expect(app.find('.capture-bar').text()).toContain(en.modelNotConfigured);
  await app.find('.record-button').trigger('click');
  await flushPromises();
  expect(app.find('.settings-panes [aria-current]').text()).toBe(en.dictation);
  expect(calls('start_recording')).toHaveLength(0);
});
test('the menu bar runs the commands of the page, and an open dialog comes first', async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  replies.create_note = () => note('from-menu');
  const app = await openApp();
  send('support:menu', 'search');
  await flushPromises();
  expect(app.find('.command-dialog').exists()).toBe(true);
  // The page looks for an open dialog in the document.
  document.body.append(app.element);
  send('support:menu', 'new-note');
  await flushPromises();
  expect(calls('create_note')).toHaveLength(0);
  app.find('.command-dialog').trigger('cancel');
  await flushPromises();
  send('support:menu', 'new-note');
  await flushPromises();
  expect(calls('create_note')).toHaveLength(1);
  send('support:menu', 'erase-everything');
  await flushPromises();
  expect(app.find('.error-banner').exists()).toBe(true);
});
test('About opens once from the menu, even while the workspace is locked, and shows the notes as text', async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  replies.bootstrap = rejectWith('vault_locked');
  replies.about = () => {
    const value = about();
    value.notes!.blocks.push(
      { type: 'paragraph', content: [{ type: 'text', text: '<img src=x onerror=alert(1)>' }, { type: 'break' }] },
      { type: 'quote', blocks: [{ type: 'code', text: 'first\n  second' }] },
      { type: 'rule' },
    );
    return value;
  };
  const app = await openApp();
  document.body.append(app.element.parentElement ?? app.element);
  send('support:menu', 'about');
  await flushPromises();
  send('support:menu', 'about');
  await flushPromises();
  expect(app.findAll('dialog')).toHaveLength(1);
  const dialog = app.find('.about-dialog');
  expect(dialog.find('h2').text()).toBe('About Support');
  expect(dialog.text().match(/1\.0\.0/g)).toHaveLength(1);
  expect(dialog.find('time').text()).toBe('January 1, 2026');
  expect(dialog.find('.release-notes h4').text()).toBe('Added');
  expect(dialog.find('.release-notes li').text()).toBe('A synthetic change.');
  expect(dialog.find('.release-notes img').exists()).toBe(false);
  expect(dialog.find('.release-notes').text()).toContain('<img src=x onerror=alert(1)>');
  expect(dialog.find('.release-notes blockquote pre').text()).toBe('first\n  second');
  // The notes are asked for once, and nothing else is.
  expect(calls('about')).toHaveLength(1);
  await dialog.trigger('cancel');
  await flushPromises();
  expect(app.find('dialog').exists()).toBe(false);
  send('support:menu', 'about');
  await flushPromises();
  expect(app.findAll('.about-dialog')).toHaveLength(1);
});
test('notes with a part that the page does not know are rejected', async () => {
  replies.about = () => ({ ...about(), notes: { ...about().notes, blocks: [{ type: 'html', text: '<b>x</b>' }] } });
  const app = await openApp();
  expect(app.find('.error-banner').text()).toContain('invalid_payload');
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
  ['backup_limit', en.errorCapacity],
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
const press = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  document.dispatchEvent(event);
  return event;
};
test('on a Mac Control+N and Control+K belong to the text field, and Command+K opens the search', async () => {
  vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  replies.create_note = () => note('created');
  const app = await openApp();
  expect(press({ key: 'n', code: 'KeyN', ctrlKey: true }).defaultPrevented).toBe(false);
  expect(press({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(false);
  await flushPromises();
  expect(calls('create_note')).toHaveLength(0);
  expect(app.find('.command-dialog').exists()).toBe(false);
  press({ key: 'k', code: 'KeyK', metaKey: true });
  await flushPromises();
  expect(app.find('.command-dialog').exists()).toBe(true);
});
test('Ctrl and the comma key open Settings on a Russian layout', async () => {
  replies.audio_devices = () => [];
  replies.telephony_profiles = () => [];
  replies.telephony_snapshot = () => ({ revision: 0, trunks: [], numbers: [], checks: [] });
  const app = await openApp();
  // The same key types ö on a Turkish keyboard, which is no shortcut.
  press({ key: 'ö', code: 'Comma', ctrlKey: true });
  await flushPromises();
  expect(app.find('.settings-view').exists()).toBe(false);
  press({ key: 'б', code: 'Comma', ctrlKey: true });
  await flushPromises();
  expect(app.find('.settings-view').exists()).toBe(true);
});
test('a running AI request leaves the other notes usable', async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  const value = settings();
  value.ai = { ...value.ai, enabled: true, openai_model: 'synthetic-model' };
  replies.bootstrap = () => ({
    ...workspace(),
    settings: value,
    credentials: { ...workspace().credentials, openai: 'saved' },
  });
  replies.process_note = () => {
    send('support:ai-state', 'synthetic-note');
    return new Promise(() => {});
  };
  const app = await openApp();
  await app.findAll('.sidebar nav button')[1]!.trigger('click');
  await flushPromises();
  await app.find('.assistant-actions button').trigger('click');
  await flushPromises();
  await app.find('.dialog-actions .primary').trigger('click');
  await flushPromises();
  expect(app.find('.ai-pending').exists()).toBe(true);
  expect(app.find('.new-note-button').attributes('disabled')).toBeUndefined();
});
