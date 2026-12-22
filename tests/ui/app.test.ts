import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import App from '../../src/App.vue';
import en from '../../src/locales/en.json';
import { EMPTY_WORKBENCH } from '../../src/domain/workbench';
import { settings, workspace } from '../fixtures/workspace';

type Handler = (event: { payload: unknown }) => void;
const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), handlers: new Map<string, unknown>() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc.invoke, isTauri: () => true }));
vi.mock('@tauri-apps/api/event', () => ({ listen: ipc.listen }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));
let replies: Record<string, () => unknown> = {};
let wrapper: { unmount: () => void } | undefined;
const speechModel = { id: 'synthetic-model', name: 'Synthetic', size_bytes: 1, multilingual: true };
const send = (event: string, payload: unknown) => (ipc.handlers.get(event) as Handler)({ payload });
beforeEach(() => {
  replies = {
    bootstrap: () => ({
      ...workspace(),
      models: [speechModel],
      settings: { ...settings(), model_id: speechModel.id },
    }),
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
