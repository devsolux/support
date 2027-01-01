import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { effectScope, nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { useWorkspace } from '../../src/composables/useWorkspace';
import TicketsView from '../../src/views/TicketsView.vue';
import SettingsPanel from '../../src/components/SettingsPanel.vue';
import ConnectionsPanel from '../../src/components/ConnectionsPanel.vue';
import BackupPanel from '../../src/components/BackupPanel.vue';
import ConfirmDialog from '../../src/components/ConfirmDialog.vue';
import EditorView from '../../src/views/EditorView.vue';
import { makeDraft } from '../../src/domain/editor';
import en from '../../src/locales/en.json';
import { EMPTY_WORKBENCH } from '../../src/domain/workbench';
import { note, settings, workspace } from '../fixtures/workspace';

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), cleanup: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc.invoke, isTauri: () => true }));
vi.mock('@tauri-apps/api/event', () => ({ listen: ipc.listen }));
const scopes: ReturnType<typeof effectScope>[] = [];
const wrappers: { unmount: () => void }[] = [];
const i18n = () => createI18n({ legacy: false, locale: 'en', messages: { en } });
beforeEach(() => {
  ipc.invoke.mockReset();
  ipc.cleanup.mockReset();
  ipc.listen.mockReset().mockResolvedValue(ipc.cleanup);
  ipc.invoke.mockImplementation(async (command) => {
    if (command === 'bootstrap') return workspace();
    if (command === 'system_language') return 'en';
    if (command === 'telephony_profiles') return [];
    if (command === 'telephony_snapshot') return { revision: 0, trunks: [], numbers: [], checks: [] };
    if (command === 'audio_devices') return [];
    throw new Error(`Unexpected test command ${command}`);
  });
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(() => {
  scopes.splice(0).forEach((scope) => scope.stop());
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
});
async function openWorkspace() {
  const scope = effectScope();
  scopes.push(scope);
  const state = scope.run(() => useWorkspace())!;
  await state.initialize();
  expect(state.ready.value).toBe(true);
  return state;
}
test('a locked credential store on the first save reports it and keeps the workspace open', async () => {
  const state = await openWorkspace();
  ipc.invoke.mockImplementationOnce(async () => {
    throw { code: 'vault_locked', message: 'Synthetic locked store' };
  });
  await state.perform(() => state.newNote());
  expect(state.error.value?.code).toBe('vault_locked');
  expect(state.ready.value).toBe(true);
});
test('typing during a save preserves and persists the newer draft before switching notes', async () => {
  const state = await openWorkspace();
  state.data.value!.notes.push(note('second'));
  let finish: (value: unknown) => void = () => {};
  ipc.invoke.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  ipc.invoke.mockImplementationOnce(async (_command, { edit }) => ({ ...note(), text: edit.text, revision: 2 }));
  state.draft.value.text = 'First edit';
  const saving = state.flush();
  state.draft.value.text = 'Newer edit';
  const switching = state.selectNote('second');
  finish({ ...note(), text: 'First edit', revision: 1 });
  await Promise.all([saving, switching]);
  expect(state.data.value!.notes.find((item) => item.id === 'synthetic-note')!.text).toBe('Newer edit');
  expect(state.draft.value.id).toBe('second');
});
test('a failed save preserves the draft and prevents note switching', async () => {
  const state = await openWorkspace();
  state.data.value!.notes.push(note('second'));
  state.draft.value.text = 'Unsaved source';
  ipc.invoke.mockRejectedValueOnce({ code: 'conflict', message: 'Changed elsewhere' });
  await expect(state.selectNote('second')).rejects.toMatchObject({ code: 'conflict' });
  expect(state.draft.value.text).toBe('Unsaved source');
  expect(state.draft.value.id).toBe('synthetic-note');
});
test('a non-advancing acknowledgement stops instead of repeatedly saving', async () => {
  const state = await openWorkspace();
  state.draft.value.text = 'Unsaved source';
  ipc.invoke.mockResolvedValueOnce(note());
  await expect(state.flush()).rejects.toMatchObject({ code: 'conflict' });
  expect(state.dirty.value).toBe(true);
  expect(ipc.invoke.mock.calls.filter(([command]) => command === 'save_note')).toHaveLength(1);
});
test('malformed bootstrap is rejected before it can replace usable state', async () => {
  const state = await openWorkspace();
  ipc.invoke.mockResolvedValueOnce({ ...workspace(), notes: [{ ...note(), text: {} }] });
  await expect(state.refresh()).rejects.toMatchObject({ code: 'invalid_payload' });
  expect(state.draft.value.text).toBe('Please send a quote.');
});
test('disposing during asynchronous listener registration cleans up the late listener', async () => {
  let finish: (value: () => void) => void = () => {};
  ipc.listen.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const scope = effectScope();
  const state = scope.run(() => useWorkspace())!;
  const initial = state.initialize();
  scope.stop();
  finish(ipc.cleanup);
  await initial;
  expect(ipc.cleanup).toHaveBeenCalledOnce();
  expect(ipc.invoke).not.toHaveBeenCalled();
});
test('intake source chooser renders real note titles and submits the reviewed source revision', async () => {
  const wrapper = mount(TicketsView, {
    props: { workbench: structuredClone(EMPTY_WORKBENCH), notes: [note()], sourceId: 'synthetic-note' },
    global: { plugins: [i18n()] },
  });
  wrappers.push(wrapper);
  await nextTick();
  expect(wrapper.find('option[value="synthetic-note"]').text()).toBe('Synthetic note');
  const fields = wrapper.findAll('textarea');
  await fields[0]!.setValue('Please send a quote.');
  await fields[1]!.setValue('Quotation requested.');
  ipc.invoke.mockRejectedValueOnce({ code: 'conflict', message: 'Source changed' });
  await wrapper.find('.dialog-actions .primary').trigger('click');
  await flushPromises();
  expect(ipc.invoke).toHaveBeenCalledWith('create_ticket', {
    input: {
      note_id: 'synthetic-note',
      note_revision: 0,
      requests: [{ category: 'other', statement: 'Please send a quote.', summary: 'Quotation requested.' }],
      report_language: 'en',
    },
  });
  expect(wrapper.find('dialog').exists()).toBe(true);
  expect(wrapper.emitted('error')).toHaveLength(1);
});
test('a new revision of the source note keeps what was typed into an intake', async () => {
  const wrapper = mount(TicketsView, {
    props: { workbench: structuredClone(EMPTY_WORKBENCH), notes: [note()], sourceId: 'synthetic-note' },
    global: { plugins: [i18n()] },
  });
  wrappers.push(wrapper);
  await nextTick();
  const fields = wrapper.findAll('textarea');
  await fields[0]!.setValue('Please send a quote.');
  await fields[1]!.setValue('Quotation requested.');
  await wrapper.setProps({ notes: [{ ...note(), ai_text: 'Synthetic result', revision: 1 }] });
  ipc.invoke.mockRejectedValueOnce({ code: 'busy', message: 'Synthetic' });
  await wrapper.find('.dialog-actions .primary').trigger('click');
  await flushPromises();
  expect(ipc.invoke).toHaveBeenCalledWith('create_ticket', {
    input: {
      note_id: 'synthetic-note',
      note_revision: 1,
      requests: [{ category: 'other', statement: 'Please send a quote.', summary: 'Quotation requested.' }],
      report_language: 'en',
    },
  });
});
test('saving interface preferences preserves the independent speech language', async () => {
  const data = workspace();
  const wrapper = mount(SettingsPanel, {
    props: {
      settings: settings(),
      models: [],
      credentials: data.credentials,
      supported: data.supported_speech_languages,
      speechBusy: false,
      aiBusy: false,
      shortcutAvailable: true,
    },
    global: { plugins: [i18n()] },
  });
  wrappers.push(wrapper);
  await flushPromises();
  ipc.invoke.mockResolvedValueOnce({ ...settings(), ui_locale: 'de' });
  await wrapper.find('select').setValue('de');
  await flushPromises();
  expect(ipc.invoke).toHaveBeenCalledWith('save_settings', { settings: { ...settings(), ui_locale: 'de' } });
  expect(wrapper.emitted('saved')?.[0]?.[0]).toMatchObject({ ui_locale: 'de', speech_language: 'tr' });
});

async function openSettings(value = settings()) {
  const data = workspace();
  const wrapper = mount(SettingsPanel, {
    props: {
      settings: value,
      models: [],
      credentials: data.credentials,
      supported: data.supported_speech_languages,
      speechBusy: false,
      aiBusy: false,
      shortcutAvailable: true,
    },
    global: { plugins: [i18n()] },
  });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

test('equivalent native float values do not leave Settings dirty after reverting the slider', async () => {
  const wrapper = await openSettings({ ...settings(), speech_threshold: Math.fround(0.008) });
  await wrapper.find('input[type="range"]').setValue('0.009');
  await wrapper.find('input[type="range"]').setValue('0.008');
  expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
  expect(wrapper.find('.settings-actions .primary').attributes('disabled')).toBeDefined();
});

test('a settings event with reordered keys does not mark the saved form dirty', async () => {
  const wrapper = await openSettings();
  const value = settings();
  await wrapper.setProps({ settings: { ...value, ai: Object.fromEntries(Object.entries(value.ai).reverse()) } });
  expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
  expect(wrapper.find('.settings-actions .primary').attributes('disabled')).toBeDefined();
});

test('background settings refreshes preserve edits and discard adopts the latest saved values', async () => {
  const wrapper = await openSettings();
  await wrapper.findAll('select')[1]!.setValue('light');
  await wrapper.setProps({ settings: { ...settings(), ui_locale: 'tr', theme: 'dark' } });
  expect(wrapper.find('select').element).toHaveProperty('value', 'tr');
  expect(wrapper.findAll('select')[1]!.element).toHaveProperty('value', 'light');
  await wrapper.find('.settings-actions button').trigger('click');
  expect(wrapper.find('select').element).toHaveProperty('value', 'tr');
  expect(wrapper.findAll('select')[1]!.element).toHaveProperty('value', 'dark');
  expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
});

test('native close requests use the supplied unsaved-changes confirmation handler', async () => {
  const handler = vi.fn().mockResolvedValue(undefined);
  const scope = effectScope();
  scopes.push(scope);
  const state = scope.run(() => useWorkspace(handler))!;
  await state.initialize();
  const listener = ipc.listen.mock.calls.find(([name]) => name === 'support:close-requested')![1];
  listener({ payload: true });
  await flushPromises();
  expect(handler).toHaveBeenCalledWith(true);
  expect(ipc.invoke.mock.calls.map(([name]) => name)).not.toContain('finish_close');
});

test('a saved settings acknowledgement clears dirty state before a parent refresh, and later edits clear the notice', async () => {
  const wrapper = await openSettings();
  await wrapper.findAll('select')[1]!.setValue('dark');
  ipc.invoke.mockResolvedValueOnce({ ...settings(), theme: 'dark' });
  await wrapper.find('form').trigger('submit');
  await flushPromises();
  expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
  expect(wrapper.find('.settings-actions').text()).toContain(en.settingsSaved);
  await wrapper.findAll('select')[1]!.setValue('light');
  expect(wrapper.find('.settings-actions').text()).toContain(en.unsaved);
  expect(wrapper.find('.settings-actions').text()).not.toContain(en.settingsSaved);
});

test('connection saves become clean immediately and discard restores the acknowledged revision', async () => {
  const value = structuredClone(EMPTY_WORKBENCH.integrations);
  const wrapper = mount(ConnectionsPanel, {
    props: { settings: value, credential: 'missing' },
    global: { plugins: [i18n()] },
  });
  wrappers.push(wrapper);
  await wrapper.find('input[placeholder="smtp.example.com"]').setValue('smtp.example.test');
  const saved = { ...value, revision: value.revision + 1, smtp: { ...value.smtp, host: 'smtp.example.test' } };
  ipc.invoke.mockResolvedValueOnce(saved);
  await wrapper.find('form').trigger('submit');
  await flushPromises();
  expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
  await wrapper.find('input[placeholder="smtp.example.com"]').setValue('unsaved.example.test');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === en.discard)!
    .trigger('click');
  expect((wrapper.find('input[placeholder="smtp.example.com"]').element as HTMLInputElement).value).toBe(
    'smtp.example.test',
  );
});
test('a connection without an SMTP port is stopped by the form', async () => {
  const wrapper = mount(ConnectionsPanel, {
    props: { settings: structuredClone(EMPTY_WORKBENCH.integrations), credential: 'missing' },
    global: { plugins: [i18n()] },
  });
  wrappers.push(wrapper);
  const port = wrapper.find('input[max="65535"]');
  expect((port.element as HTMLInputElement).checkValidity()).toBe(true);
  await port.setValue('');
  expect((port.element as HTMLInputElement).checkValidity()).toBe(false);
});
test('review reasons and department names stay within the native byte limits', async () => {
  const bytes = (field: { element: Element }) =>
    new TextEncoder().encode((field.element as HTMLTextAreaElement).value).length;
  const connections = mount(ConnectionsPanel, {
    props: { settings: structuredClone(EMPTY_WORKBENCH.integrations), credential: 'missing' },
    global: { plugins: [i18n()] },
  });
  wrappers.push(connections);
  await connections
    .findAll('button')
    .find((button) => button.text() === en.addDepartment)!
    .trigger('click');
  const name = connections.find('.department-form input[maxlength="120"]');
  await name.setValue('Ж'.repeat(120));
  expect(bytes(name)).toBe(120);

  const ticket = {
    id: 'synthetic-ticket',
    note_id: 'synthetic-note',
    note_revision: 0,
    title: 'Synthetic intake',
    transcript: 'Quote',
    requests: [{ category: 'other' as const, statement: 'Quote', summary: 'Summary' }],
    report_language: 'en' as const,
    created_at: 1,
    updated_at: 1,
    revision: 0,
    reviewed: false,
    review_reasons: [],
    history: [],
    queued: false,
    status: 'open' as const,
  };
  const intakes = mount(TicketsView, {
    props: { workbench: { ...structuredClone(EMPTY_WORKBENCH), tickets: [ticket] }, notes: [], sourceId: null },
    global: { plugins: [i18n()] },
  });
  wrappers.push(intakes);
  await intakes.find('.ticket-list-item').trigger('click');
  await intakes
    .findAll('button')
    .find((button) => button.text() === en.reviewEvidence)!
    .trigger('click');
  await intakes.find('dialog textarea').setValue('Ж'.repeat(1500));
  await intakes.find('dialog input[type="checkbox"]').setValue(true);
  ipc.invoke.mockResolvedValueOnce(null);
  await intakes.find('.dialog-actions .primary').trigger('click');
  await flushPromises();
  expect(ipc.invoke).toHaveBeenCalledWith('review_ticket', expect.objectContaining({ reason: 'Ж'.repeat(1000) }));
});
const eventHandler = (name: string) => ipc.listen.mock.calls.find(([event]) => event === name)![1];
test('text typed while a new note is being created stays in the previous note', async () => {
  const state = await openWorkspace();
  let finish: (value: unknown) => void = () => {};
  ipc.invoke.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  const creating = state.newNote();
  await flushPromises();
  state.draft.value.text = 'Typed at the last moment';
  ipc.invoke.mockImplementationOnce(async (_command, { edit }) => ({ ...note(), text: edit.text, revision: 1 }));
  finish({ ...note('created'), title: '', text: '' });
  await creating;
  expect(state.draft.value.id).toBe('created');
  expect(state.data.value!.notes.find((item) => item.id === 'synthetic-note')!.text).toBe('Typed at the last moment');
});
test('an edit that is undone while its save is under way stays undone', async () => {
  const state = await openWorkspace();
  const original = state.draft.value.text;
  const saved = { ...note(), text: `${original}x`, revision: 1 };
  let finish: (value: unknown) => void = () => {};
  ipc.invoke.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
  ipc.invoke.mockImplementationOnce(async (_command, { edit }) => ({ ...note(), text: edit.text, revision: 2 }));
  state.draft.value.text = saved.text;
  const saving = state.flush();
  state.draft.value.text = original;
  // Rust sends the event before it answers the command.
  eventHandler('support:note')({ payload: saved });
  finish(saved);
  await saving;
  expect(state.draft.value.text).toBe(original);
  expect(state.data.value!.notes[0]!.text).toBe(original);
});
test('a refresh during a recording keeps the note that is open', async () => {
  const state = await openWorkspace();
  const recording = {
    ...workspace().recording,
    revision: 1,
    phase: 'recording',
    session_id: 'session',
    note_id: 'dictated',
  };
  eventHandler('support:recording')({ payload: recording });
  eventHandler('support:note')({ payload: note('dictated', 1) });
  await flushPromises();
  expect(state.draft.value.id).toBe('dictated');
  await state.selectNote('synthetic-note');
  ipc.invoke.mockResolvedValueOnce({ ...workspace(), notes: [note(), note('dictated', 1)], recording });
  await state.refresh();
  await flushPromises();
  expect(state.draft.value.id).toBe('synthetic-note');
});
test('typing into a full title never removes its end', async () => {
  const full = `${'ж'.repeat(99)}я`;
  const wrapper = mount(EditorView, {
    props: {
      workspace: workspace(),
      draft: { ...makeDraft(note()), title: full },
      selected: note(),
      busy: false,
      saving: false,
      dirty: false,
      pending: false,
      aiAvailable: false,
      copied: null,
    },
    global: { plugins: [i18n()] },
  });
  wrappers.push(wrapper);
  const field = wrapper.find('.title-input');
  const input = field.element as HTMLInputElement;
  input.value = `Ж${full}`;
  input.setSelectionRange(1, 1);
  await field.trigger('input');
  expect(wrapper.emitted('title')?.at(-1)).toEqual([full]);
});
test('a busy confirmation stays open when the WebView closes it on a second Escape', async () => {
  const wrapper = mount(ConfirmDialog, {
    props: { title: 'Synthetic', confirmLabel: 'Synthetic', busy: true },
    attachTo: document.body,
    global: { plugins: [i18n()] },
  });
  wrappers.push(wrapper);
  const dialog = wrapper.element as HTMLDialogElement;
  dialog.close();
  await wrapper.trigger('close');
  expect(dialog.open).toBe(true);
  expect(wrapper.emitted('cancel')).toBeUndefined();
});
test('a canceled backup does not repeat the notice of an earlier one', async () => {
  const wrapper = mount(BackupPanel, { global: { plugins: [i18n()] } });
  wrappers.push(wrapper);
  for (const created of [true, false]) {
    await wrapper.find('.backup-option button').trigger('click');
    for (const field of wrapper.findAll('dialog input')) await field.setValue('synthetic-passphrase');
    ipc.invoke.mockResolvedValueOnce(created);
    await wrapper.find('.dialog-actions .primary').trigger('click');
    await flushPromises();
    expect(wrapper.find('.success-notice').exists()).toBe(created);
  }
});
test('an SMTP account whose password is missing cannot be tested', async () => {
  const smtp = {
    ...EMPTY_WORKBENCH.integrations.smtp,
    enabled: true,
    host: 'smtp.example.test',
    from: 'desk@example.test',
  };
  for (const [username, credential, disabled] of [
    ['desk', 'missing', true],
    ['desk', 'saved', false],
    ['', 'missing', false],
  ] as const) {
    const wrapper = mount(ConnectionsPanel, {
      props: { settings: { ...EMPTY_WORKBENCH.integrations, smtp: { ...smtp, username } }, credential },
      global: { plugins: [i18n()] },
    });
    wrappers.push(wrapper);
    const test = wrapper.findAll('button').find((button) => button.text() === en.testConnection)!;
    expect(test.attributes('disabled') !== undefined).toBe(disabled);
  }
});
