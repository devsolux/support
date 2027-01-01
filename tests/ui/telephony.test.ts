import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import TelephonyPanel from '../../src/components/TelephonyPanel.vue';
import { blankTrunk, type TelephonySnapshot } from '../../src/domain/telephony';
import en from '../../src/locales/en.json';
const ipc = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc.invoke, isTauri: () => true }));
let wrapper: VueWrapper;
let state: TelephonySnapshot;
beforeEach(() => {
  vi.useFakeTimers();
  state = { revision: 0, trunks: [], numbers: [], checks: [] };
  ipc.invoke.mockReset().mockImplementation(async (name: string, args: Record<string, unknown>) => {
    if (name === 'telephony_profiles')
      return [
        {
          id: 'easybell-sip-trunk',
          product: 'Easybell SIP Trunk',
          version: 1,
          mode: 'registration',
          transports: ['udp'],
          source: 'https://www.easybell.de/',
          check_available: true,
        },
      ];
    if (name === 'telephony_snapshot') return structuredClone(state);
    if (name === 'telephony_cancel') {
      state.checks = [];
      return null;
    }
    if (name === 'telephony_check') {
      const req = args.request as { request_id: string; config: { id: string } };
      state.checks = [
        {
          request_id: req.request_id,
          trunk_id: req.config.id,
          phase: 'checking',
          code: null,
          duration_ms: 0,
          receipt: null,
        },
      ];
      return structuredClone(state.checks[0]);
    }
    throw new Error(`Unexpected IPC ${name}`);
  });
});
afterEach(() => {
  wrapper?.unmount();
  vi.useRealTimers();
});
async function open() {
  wrapper = mount(TelephonyPanel, {
    global: { plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })] },
  });
  await flushPromises();
}
function button(text: string) {
  return wrapper.findAll('button').find((b) => b.text() === text)!;
}
function input(label: string) {
  return wrapper
    .findAll('label')
    .find((l) => l.text().startsWith(label))!
    .find('input');
}
async function edit() {
  await button('Add connection').trigger('click');
  await input('Connection name').setValue('Synthetic');
  await input('Registrar host').setValue('127.0.0.1');
  await input('SIP identity').setValue('test');
  await input('Authentication username').setValue('test');
  await input('Password').setValue('synthetic-password');
  await input('Advertised address').setValue('127.0.0.1:5060');
  await wrapper.find('textarea').setValue('127.0.0.1');
}
test('save remains disabled until the exact check succeeds and edits invalidate proof', async () => {
  await open();
  await edit();
  expect(button('Save connection').attributes('disabled')).toBeDefined();
  await wrapper.find('form').trigger('submit');
  await flushPromises();
  expect(button('Save connection').attributes('disabled')).toBeDefined();
  expect((input('Password').element as HTMLInputElement).value).toBe('');
  state.checks[0] = { ...state.checks[0]!, phase: 'checked', receipt: 'native-opaque-receipt', duration_ms: 12 };
  await vi.advanceTimersByTimeAsync(1000);
  await flushPromises();
  expect(button('Save connection').attributes('disabled')).toBeUndefined();
  await input('Connection name').setValue('Changed after check');
  await flushPromises();
  expect(button('Save connection').attributes('disabled')).toBeDefined();
  expect(ipc.invoke).toHaveBeenCalledWith('telephony_cancel', expect.any(Object));
  expect(ipc.invoke.mock.calls.some(([name]) => name === 'telephony_commit')).toBe(false);
});
test('failed and late cancelled checks cannot enable save', async () => {
  await open();
  await edit();
  await wrapper.find('form').trigger('submit');
  await flushPromises();
  const id = state.checks[0]!.request_id;
  await button('Cancel').trigger('click');
  await flushPromises();
  state.checks = [
    { request_id: id, trunk_id: 'irrelevant', phase: 'checked', code: null, duration_ms: 20, receipt: 'late-receipt' },
  ];
  await vi.advanceTimersByTimeAsync(1000);
  await flushPromises();
  expect(button('Save connection').attributes('disabled')).toBeDefined();
});
test('native normalization is shown before saving a disabled number', async () => {
  const config = blankTrunk();
  config.name = 'Checked connection';
  state.trunks.push({
    config,
    checked_at: 1,
    credential_present: true,
    signaling: false,
    media: false,
    admission: false,
    blockers: ['sip_voice_unavailable'],
  });
  ipc.invoke.mockImplementation(async (name) => {
    if (name === 'telephony_profiles') return [];
    if (name === 'telephony_snapshot') return structuredClone(state);
    if (name === 'phone_normalize') return '+4930123456';
    throw new Error(`Unexpected IPC ${name}`);
  });
  await open();
  await button('Phone numbers').trigger('click');
  await button('Add phone number').trigger('click');
  expect(button('Save').attributes('disabled')).toBeDefined();
  await input('Public phone number').setValue('030 123456');
  await input('Parsing region').setValue('DE');
  expect(button('Validate number').attributes('type')).toBe('button');
  await button('Validate number').trigger('click');
  await flushPromises();
  expect(ipc.invoke).toHaveBeenCalledWith('phone_normalize', { input: '030 123456', region: 'DE' });
  expect(wrapper.text()).toContain('+4930123456');
  expect(button('Save').attributes('disabled')).toBeUndefined();
  await input('Label').setValue('Synthetic office');
  expect(button('Save').attributes('disabled')).toBeUndefined();
  await input('Public phone number').setValue('030 654321');
  expect(button('Save').attributes('disabled')).toBeDefined();
});

test('discarding a running SIP check waits for cancellation and preserves the draft when cancellation fails', async () => {
  await open();
  await edit();
  await wrapper.find('form').trigger('submit');
  await flushPromises();
  ipc.invoke.mockRejectedValueOnce({ code: 'sip_internal' });
  await button('Discard changes').trigger('click');
  await flushPromises();
  expect(input('Connection name').element).toHaveProperty('value', 'Synthetic');
  expect(wrapper.emitted('dirty')?.at(-1)).toEqual([true]);
  await button('Discard changes').trigger('click');
  await flushPromises();
  expect(wrapper.find('form').exists()).toBe(false);
  expect(wrapper.emitted('dirty')?.at(-1)).toEqual([false]);
});

test('an import preview for old text cannot approve a newer import draft', async () => {
  await open();
  await button('Phone numbers').trigger('click');
  const text = wrapper.find('textarea');
  await text.setValue('[{"old":"synthetic"}]');
  let finish!: (value: unknown) => void;
  ipc.invoke.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await button('Preview').trigger('click');
  expect(text.attributes('disabled')).toBeDefined();
  // Deliver an input event queued before the field became disabled.
  (text.element as HTMLTextAreaElement).value = '[{"new":"synthetic"}]';
  text.element.dispatchEvent(new Event('input', { bubbles: true }));
  await flushPromises();
  finish({ revision: 0, rows: [] });
  await flushPromises();
  expect(button('Save').attributes('disabled')).toBeDefined();
});
test('a checked connection keeps its result when the form is submitted again', async () => {
  await open();
  await edit();
  await wrapper.find('form').trigger('submit');
  await flushPromises();
  state.checks[0] = { ...state.checks[0]!, phase: 'checked', receipt: 'native-opaque-receipt', duration_ms: 12 };
  await vi.advanceTimersByTimeAsync(1000);
  await flushPromises();
  ipc.invoke.mockClear();
  expect(button('Validate & check').attributes('disabled')).toBeDefined();
  await wrapper.find('form').trigger('submit');
  await flushPromises();
  expect(ipc.invoke.mock.calls.some(([name]) => name === 'telephony_check')).toBe(false);
  expect(button('Save connection').attributes('disabled')).toBeUndefined();
});
test('an address that cannot be read is explained', async () => {
  await open();
  await edit();
  ipc.invoke.mockRejectedValueOnce('invalid args `request` for command `telephony_check`: invalid socket address');
  await wrapper.find('form').trigger('submit');
  await flushPromises();
  expect(wrapper.text()).toContain(en.sip_invalid_config);
});
