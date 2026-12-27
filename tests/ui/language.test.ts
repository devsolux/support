import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import App from '../../src/App.vue';
import { createInterfaceI18n, messages } from '../../src/locales';
import type { Settings } from '../../src/domain/types';
import { EMPTY_WORKBENCH } from '../../src/domain/workbench';
import { about, workspace } from '../fixtures/workspace';

type Handler = (event: { payload: unknown }) => void;
const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), handlers: new Map<string, unknown>() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc.invoke, isTauri: () => true }));
vi.mock('@tauri-apps/api/event', () => ({ listen: ipc.listen }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));

// What stays on the computer when the app is closed.
let saved: Settings;
let system: string;
let failSave: boolean;
let saves: Settings[];
let app: VueWrapper | undefined;
const { en, de, tr, es, fr, ar } = messages;
const root = () => document.documentElement;
const send = (event: string, payload: unknown) => (ipc.handlers.get(event) as Handler)({ payload });
beforeEach(() => {
  saved = { ...workspace().settings, ui_locale: 'auto' };
  system = 'en';
  failSave = false;
  saves = [];
  ipc.handlers.clear();
  ipc.listen.mockReset().mockImplementation(async (event: string, handler: unknown) => {
    ipc.handlers.set(event, handler);
    return () => {};
  });
  ipc.invoke.mockReset().mockImplementation(async (command: string, args: { settings: Settings }) => {
    if (command === 'about') return about();
    if (command === 'system_language') return system;
    if (command === 'bootstrap') return { ...workspace(), settings: structuredClone(saved) };
    if (command === 'workbench_snapshot') return structuredClone(EMPTY_WORKBENCH);
    if (command === 'telephony_profiles' || command === 'audio_devices') return [];
    if (command === 'telephony_snapshot') return { revision: 0, trunks: [], numbers: [], checks: [] };
    if (command === 'save_settings') {
      if (failSave) throw { code: 'storage', message: 'Synthetic save failure' };
      saves.push(args.settings);
      saved = structuredClone(args.settings);
      return structuredClone(saved);
    }
    throw new Error(`Unexpected test command ${command}`);
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.unstubAllGlobals();
});
async function start(dictionaries?: Record<string, Record<string, string>>) {
  app?.unmount();
  app = mount(App, { attachTo: document.body, global: { plugins: [createInterfaceI18n(dictionaries)] } });
  await flushPromises();
  return app;
}
async function openSettings(wrapper: VueWrapper) {
  await wrapper.find('.secondary-nav button:last-child').trigger('click');
  await flushPromises();
  return wrapper.find<HTMLSelectElement>('select');
}
function expectLanguage(language: string, dictionary: Record<string, string>) {
  expect(root().lang).toBe(language);
  expect(root().dir).toBe(language === 'ar' ? 'rtl' : 'ltr');
  expect(app!.find('.sidebar').text()).toContain(dictionary.overview);
}

test('no text appears before the saved language is known', async () => {
  saved.ui_locale = 'fr';
  let open = () => {};
  const waiting = new Promise<void>((resolve) => (open = resolve));
  const reply = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation(async (command, args) => {
    if (command === 'bootstrap') await waiting;
    return reply(command, args);
  });
  await start();
  expect(app!.text()).toBe('Support');
  open();
  await flushPromises();
  expectLanguage('fr', fr);
});
test('Automatic shows the system language and is never saved as a choice', async () => {
  system = 'de';
  const wrapper = await start();
  expectLanguage('de', de);
  const select = await openSettings(wrapper);
  expect(select.element.value).toBe('auto');
  expect(select.find('option').text()).toBe(de.automatic);
  expect(wrapper.find('#language-help').text()).toContain('Aktive Sprache: Deutsch');
  expect(saves).toEqual([]);
});
test('explicit English stays English on a German system after a restart', async () => {
  system = 'de';
  const select = await openSettings(await start());
  await select.setValue('en');
  await flushPromises();
  expectLanguage('en', en);
  await start();
  expectLanguage('en', en);
  expect(saved.ui_locale).toBe('en');
});
test('a choice survives restarts and system changes until Automatic follows the system again', async () => {
  await (await openSettings(await start())).setValue('fr');
  await flushPromises();
  system = 'tr';
  const wrapper = await start();
  expectLanguage('fr', fr);
  send('support:system-language', 'tr');
  await flushPromises();
  expectLanguage('fr', fr);
  const select = await openSettings(wrapper);
  await select.setValue('auto');
  await flushPromises();
  expectLanguage('tr', tr);
  expect(wrapper.find('#language-help').text()).toContain('Etkin dil: Türkçe');
  await start();
  expectLanguage('tr', tr);
  expect(saved.ui_locale).toBe('auto');
});
test('Automatic follows a change of the system language while the app runs', async () => {
  await start();
  send('support:system-language', 'ar');
  await flushPromises();
  expectLanguage('ar', ar);
  system = 'es';
  window.dispatchEvent(new Event('languagechange'));
  await flushPromises();
  expectLanguage('es', es);
  expect(saves).toEqual([]);
});
test('a workspace that cannot open explains itself in the system language', async () => {
  system = 'ar';
  const reply = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation(async (command, args) => {
    if (command === 'bootstrap') throw { code: 'vault_locked', message: 'Synthetic locked store' };
    return reply(command, args);
  });
  await start();
  expect(root().dir).toBe('rtl');
  expect(app!.find('.error-banner').text()).toContain(ar.errorVault);
});
test('a new language applies at once and keeps other unsaved settings', async () => {
  const wrapper = await start();
  const select = await openSettings(wrapper);
  const theme = wrapper.findAll<HTMLSelectElement>('select')[1]!;
  await theme.setValue('dark');
  select.element.focus();
  await select.setValue('ar');
  await flushPromises();
  expectLanguage('ar', ar);
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ ui_locale: 'ar', theme: 'system' });
  expect(theme.element.value).toBe('dark');
  expect(document.activeElement).toBe(select.element);
  expect(wrapper.find('.settings-actions').text()).toContain(ar.unsaved);
});
test('a failed save keeps the previous language, reports the error, and leaves the app usable', async () => {
  const wrapper = await start();
  const select = await openSettings(wrapper);
  failSave = true;
  await select.setValue('de');
  await flushPromises();
  expectLanguage('en', en);
  expect(select.element.value).toBe('auto');
  expect(wrapper.find('.error-banner').exists()).toBe(true);
  expect(wrapper.find('.settings-actions').text()).not.toContain(en.settingsSaved);
  failSave = false;
  await select.setValue('de');
  await flushPromises();
  expectLanguage('de', de);
});
test('the newest of two quick choices is the one that is saved', async () => {
  const select = await openSettings(await start());
  void select.setValue('de');
  await select.setValue('fr');
  await flushPromises();
  expectLanguage('fr', fr);
  expect(saved.ui_locale).toBe('fr');
  expect(select.element.value).toBe('fr');
});
test('a missing Arabic message appears in English without changing language, direction, or preference', async () => {
  saved.ui_locale = 'ar';
  const incomplete: Record<string, string> = { ...ar };
  delete incomplete.library;
  await start({ ...messages, ar: incomplete });
  expectLanguage('ar', ar);
  const navigation = app!.findAll('.sidebar nav button').map((button) => button.text());
  expect(navigation).toContain(en.library);
  expect(navigation).toContain(ar.knowledge);
  expect(navigation).not.toContain(ar.library);
  expect(saves).toEqual([]);
});
test('the selector offers Automatic and every native name in its own language and direction', async () => {
  saved.ui_locale = 'ar';
  const select = await openSettings(await start());
  const options = select
    .findAll('option')
    .map((option) => [option.element.value, option.text(), option.attributes('dir')]);
  expect(options).toEqual([
    ['auto', 'تلقائي', undefined],
    ['en', 'English', 'ltr'],
    ['de', 'Deutsch', 'ltr'],
    ['tr', 'Türkçe', 'ltr'],
    ['es', 'Español (España)', 'ltr'],
    ['fr', 'Français', 'ltr'],
    ['ar', 'العربية', 'rtl'],
    ['uk', 'Українська', 'ltr'],
    ['ru', 'Русский', 'ltr'],
  ]);
});
test('form messages are written in the interface language', async () => {
  saved.ui_locale = 'tr';
  await start();
  const form = document.createElement('form');
  form.innerHTML = '<input required /><button type="submit"></button>';
  document.body.append(form);
  const field = form.querySelector('input')!;
  expect(form.checkValidity()).toBe(false);
  expect(field.validationMessage).toBe(tr.fieldRequired);
  field.value = 'x';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  expect(field.validationMessage).toBe('');
  form.remove();
});
