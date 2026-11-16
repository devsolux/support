import { test, expect, type Page } from '@playwright/test';
import { workspace } from '../fixtures/workspace';
import { EMPTY_WORKBENCH } from '../../src/domain/workbench';
import en from '../../src/locales/en.json' with { type: 'json' };
import de from '../../src/locales/de.json' with { type: 'json' };
import tr from '../../src/locales/tr.json' with { type: 'json' };
import es from '../../src/locales/es.json' with { type: 'json' };
import fr from '../../src/locales/fr.json' with { type: 'json' };
import uk from '../../src/locales/uk.json' with { type: 'json' };
import ru from '../../src/locales/ru.json' with { type: 'json' };

// Explicit browser test adapter. This module is never imported by application code.
async function mockDesktop(page: Page, locale = 'en', theme = 'system', failSettingsSave = false) {
  const data = workspace();
  data.settings.speech_threshold = Math.fround(data.settings.speech_threshold);
  await page.addInitScript(
    ({ data, workbench, locale, theme, failSettingsSave }) => {
      data.settings.ui_locale = locale as typeof data.settings.ui_locale;
      data.settings.theme = theme as typeof data.settings.theme;
      const callbacks = new Map<number, (value: unknown) => void>();
      let next = 1;
      const calls: string[] = [];
      Object.assign(window, {
        __SUPPORT_TEST_CALLS__: calls,
        __TAURI_INTERNALS__: {
          transformCallback: (callback: (value: unknown) => void) => {
            const id = next++;
            callbacks.set(id, callback);
            return id;
          },
          unregisterCallback: (id: number) => callbacks.delete(id),
          invoke: async (command: string, args: Record<string, unknown>) => {
            calls.push(command);
            switch (command) {
              case 'plugin:event|listen':
                return next++;
              case 'plugin:event|unlisten':
                return null;
              case 'bootstrap':
                return structuredClone(data);
              case 'workbench_snapshot':
                return structuredClone(workbench);
              case 'telephony_profiles':
                return [
                  {
                    id: 'easybell-sip-trunk',
                    product: 'Synthetic SIP profile',
                    version: 1,
                    mode: 'registration',
                    transports: ['udp'],
                    source: 'https://example.invalid/',
                    check_available: true,
                  },
                ];
              case 'telephony_snapshot':
                return { revision: 0, trunks: [], numbers: [], checks: [] };
              case 'audio_devices':
                return [];
              case 'save_settings':
                if (failSettingsSave) throw { code: 'storage', message: 'Synthetic save failure' };
                data.settings = args.settings as typeof data.settings;
                data.settings.speech_threshold = Math.fround(data.settings.speech_threshold);
                return structuredClone(data.settings);
              case 'save_integrations':
                workbench.integrations = args.settings as typeof workbench.integrations;
                workbench.integrations.revision++;
                workbench.revision++;
                return structuredClone(workbench.integrations);
              case 'finish_close':
                return null;
              case 'save_note': {
                const edit = args.edit as { id: string; text: string; title: string; expected_revision: number };
                const note = data.notes.find((note) => note.id === edit.id)!;
                if (note.revision !== edit.expected_revision) throw { code: 'conflict', message: 'Synthetic conflict' };
                Object.assign(note, { text: edit.text, title: edit.title, revision: note.revision + 1 });
                return structuredClone(note);
              }
              case 'create_note': {
                const note = { ...data.notes[0]!, id: crypto.randomUUID(), title: '', text: '', revision: 0 };
                data.notes.push(note);
                return structuredClone(note);
              }
              case 'delete_note':
                data.notes = data.notes.filter((note) => note.id !== args.id);
                return null;
              case 'plugin:clipboard-manager|write_text':
                return null;
              default:
                throw new Error(`Unexpected browser test command: ${command}`);
            }
          },
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      });
    },
    { data, workbench: EMPTY_WORKBENCH, locale, theme, failSettingsSave },
  );
}

test('browser-only mode explains the missing native runtime', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(en.browserHint)).toBeVisible();
  await expect(page.locator('.new-note-button')).toBeDisabled();
});

const navButton = (page: Page, label: string) =>
  page.locator('.sidebar').getByRole('button', { name: label, exact: true });
const settingsButton = (page: Page, label: string) =>
  page.locator('.settings-actions').getByRole('button', { name: label, exact: true });
const commands = (page: Page) =>
  page.evaluate(() => (window as Window & { __SUPPORT_TEST_CALLS__: string[] }).__SUPPORT_TEST_CALLS__);

test('untouched Settings can navigate to every main page without saving', async ({ page }) => {
  await mockDesktop(page);
  await page.goto('/');
  for (const destination of [
    en.overview,
    en.dictation,
    en.library,
    en.intakes,
    en.knowledge,
    en.handoffs,
    en.systemHealth,
  ]) {
    await navButton(page, en.settings).click();
    await expect(settingsButton(page, en.save)).toBeDisabled();
    await navButton(page, destination).click();
    await expect(navButton(page, destination)).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.error-banner')).toHaveCount(0);
  }
  expect(await commands(page)).not.toContain('save_settings');
});

test('returning the native speech threshold to its original value permits navigation', async ({ page }) => {
  await mockDesktop(page);
  await page.goto('/');
  await navButton(page, en.settings).click();
  const slider = page.getByRole('slider');
  await slider.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await expect(settingsButton(page, en.save)).toBeDisabled();
  await navButton(page, en.library).click();
  await expect(navButton(page, en.library)).toHaveAttribute('aria-current', 'page');
});

test('canceling navigation retains Settings edits and discarding continues to the requested page', async ({ page }) => {
  await mockDesktop(page);
  await page.goto('/');
  await navButton(page, en.settings).click();
  await page.getByRole('combobox', { name: en.theme, exact: true }).selectOption('light');
  await navButton(page, en.library).click();
  const dialog = page.getByRole('dialog', { name: en.unsavedChanges });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: en.cancel, exact: true }).click();
  await expect(page.getByRole('combobox', { name: en.theme, exact: true })).toHaveValue('light');
  await navButton(page, en.library).click();
  await dialog.getByRole('button', { name: en.discard, exact: true }).click();
  await expect(navButton(page, en.library)).toHaveAttribute('aria-current', 'page');
  await navButton(page, en.settings).click();
  await expect(page.getByRole('combobox', { name: en.theme, exact: true })).toHaveValue('system');
  await expect(settingsButton(page, en.save)).toBeDisabled();
  expect(await commands(page)).not.toContain('save_settings');
});

test('saved Settings stay clean and subsequent edits replace the saved notice', async ({ page }) => {
  await mockDesktop(page);
  await page.goto('/');
  await navButton(page, en.settings).click();
  await page.getByRole('combobox', { name: en.theme, exact: true }).selectOption('light');
  await settingsButton(page, en.save).click();
  await expect(settingsButton(page, en.save)).toBeDisabled();
  await expect(page.locator('.settings-actions')).toContainText(en.settingsSaved);
  await page.getByRole('combobox', { name: en.theme, exact: true }).selectOption('dark');
  await expect(page.locator('.settings-actions')).toContainText(en.unsaved);
  await expect(page.locator('.settings-actions')).not.toContainText(en.settingsSaved);
  await settingsButton(page, en.discard).click();
  await expect(page.getByRole('combobox', { name: en.theme, exact: true })).toHaveValue('light');
  await navButton(page, en.overview).click();
  await expect(navButton(page, en.overview)).toHaveAttribute('aria-current', 'page');
});

test('failed Settings saves retain edits and allow an explicit discard before leaving', async ({ page }) => {
  await mockDesktop(page, 'en', 'system', true);
  await page.goto('/');
  await navButton(page, en.settings).click();
  await page.getByRole('combobox', { name: en.theme, exact: true }).selectOption('light');
  await settingsButton(page, en.save).click();
  await expect(page.locator('.error-banner')).toBeVisible();
  await expect(page.getByRole('combobox', { name: en.theme, exact: true })).toHaveValue('light');
  await expect(settingsButton(page, en.save)).toBeEnabled();
  await navButton(page, en.library).click();
  await page.getByRole('dialog').getByRole('button', { name: en.discard, exact: true }).click();
  await expect(navButton(page, en.library)).toHaveAttribute('aria-current', 'page');
});

test('SIP drafts can be canceled or explicitly discarded when leaving Settings', async ({ page }) => {
  await mockDesktop(page);
  await page.goto('/');
  await navButton(page, en.settings).click();
  await page.getByRole('button', { name: en.addTrunk, exact: true }).click();
  await page.getByLabel(en.connectionName, { exact: true }).fill('Unsaved synthetic connection');
  await navButton(page, en.library).click();
  await page.keyboard.press('Escape');
  await expect(page.getByLabel(en.connectionName, { exact: true })).toHaveValue('Unsaved synthetic connection');
  await navButton(page, en.library).click();
  await page.getByRole('dialog').getByRole('button', { name: en.discard, exact: true }).click();
  await expect(navButton(page, en.library)).toHaveAttribute('aria-current', 'page');
  await navButton(page, en.settings).click();
  await expect(page.getByLabel(en.connectionName, { exact: true })).toHaveCount(0);
  expect(await commands(page)).not.toContain('telephony_commit');
});

test('connection drafts are protected when switching tabs or navigating away', async ({ page }) => {
  await mockDesktop(page);
  await page.goto('/');
  await navButton(page, en.handoffs).click();
  await page.locator('.page-tabs').getByRole('button', { name: en.connections, exact: true }).click();
  await page.getByLabel(en.smtpHost, { exact: true }).fill('smtp.example.test');
  const outbox = page.locator('.page-tabs').getByRole('button', { name: new RegExp(en.outbox) });
  await outbox.click();
  await page.keyboard.press('Escape');
  await expect(page.getByLabel(en.smtpHost, { exact: true })).toHaveValue('smtp.example.test');
  await page.locator('.connections-form').getByRole('button', { name: en.save, exact: true }).click();
  await outbox.click();
  await expect(outbox).toHaveAttribute('aria-current', 'page');
  await page.locator('.page-tabs').getByRole('button', { name: en.connections, exact: true }).click();
  await page.getByLabel(en.smtpHost, { exact: true }).fill('unsaved.example.test');
  await navButton(page, en.library).click();
  await page.getByRole('dialog').getByRole('button', { name: en.discard, exact: true }).click();
  await expect(navButton(page, en.library)).toHaveAttribute('aria-current', 'page');
});

test('keyboard navigation and Quit use the same Settings discard confirmation', async ({ page }) => {
  await mockDesktop(page);
  await page.goto('/');
  await navButton(page, en.settings).click();
  await page.getByRole('combobox', { name: en.theme, exact: true }).selectOption('light');
  await page.keyboard.press('Control+n');
  await expect(page.getByRole('dialog', { name: en.unsavedChanges })).toBeVisible();
  await page.keyboard.press('Escape');
  expect(await commands(page)).not.toContain('create_note');
  await page.locator('.quit-button').click();
  await page.getByRole('dialog').getByRole('button', { name: en.discard, exact: true }).click();
  await expect.poll(() => commands(page)).toContain('finish_close');
  expect(await commands(page)).not.toContain('save_settings');
});

test('editing, autosave, navigation, palette Escape and modal focus work in the compiled UI', async ({ page }) => {
  await mockDesktop(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await page.locator('.command-trigger').click();
  await page.getByRole('combobox', { name: en.commandPalette }).fill('Synthetic note');
  await page.keyboard.press('Enter');
  const editor = page.getByRole('textbox', { name: en.transcript, exact: true });
  await editor.fill('مرحبا — synthetic RTL source');
  await expect(page.locator('.editor-status')).toContainText(en.saved);
  await expect(editor).toHaveAttribute('dir', 'auto');
  await page.locator('.command-trigger').click();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect(page.locator('.command-trigger')).toBeFocused();
  const remove = page.locator('.document-toolbar').getByRole('button', { name: en.delete, exact: true });
  await remove.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  await expect(editor).toHaveValue('مرحبا — synthetic RTL source');
  expect(errors).toEqual([]);
});

for (const [locale, messages] of Object.entries({ en, de, tr, es, fr, uk, ru })) {
  for (const theme of ['dark', 'light'] as const) {
    test(`${locale}/${theme}: pages and SIP forms fit the minimum viewport with offline assets`, async ({ page }) => {
      await mockDesktop(page, locale, theme);
      await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const external: string[] = [];
      page.on('request', (request) => {
        if (!request.url().startsWith('http://localhost:1420/')) external.push(request.url());
      });
      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      for (const label of [
        messages.overview,
        messages.library,
        messages.intakes,
        messages.knowledge,
        messages.handoffs,
        messages.systemHealth,
        messages.settings,
      ]) {
        await page.locator('.sidebar').getByRole('button', { name: label, exact: true }).click();
        await expect(page.locator('main h1')).toBeVisible();
        expect(await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
          true,
        );
      }
      const telephony = page.locator('.telephony-panel');
      await telephony.getByRole('button', { name: messages.addTrunk, exact: true }).click();
      await expect(
        page.locator('.settings-actions').getByRole('button', { name: messages.discard, exact: true }),
      ).toBeDisabled();
      await expect(telephony.getByLabel(messages.password, { exact: true })).toHaveAttribute('type', 'password');
      await expect(telephony.getByRole('button', { name: messages.saveConnection, exact: true })).toBeDisabled();
      for (const viewport of [
        { width: 800, height: 620 },
        { width: 1360, height: 900 },
      ]) {
        await page.setViewportSize(viewport);
        expect(await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
          true,
        );
      }
      await telephony.getByRole('button', { name: messages.discard, exact: true }).click();
      await telephony.getByRole('button', { name: messages.phoneNumbers, exact: true }).click();
      await expect(telephony.getByRole('button', { name: messages.addPhoneNumber, exact: true })).toBeDisabled();
      await telephony.getByRole('button', { name: messages.telephonyDiagnostics, exact: true }).click();
      await expect(telephony.getByText(messages.diagnosticsHint, { exact: true })).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(external).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}

test('system theme follows the OS and a saved light preference overrides it', async ({ page }) => {
  await mockDesktop(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.locator('.sidebar').getByRole('button', { name: en.settings, exact: true }).click();
  await page.getByRole('combobox', { name: en.theme, exact: true }).selectOption('light');
  await page.locator('.settings-actions').getByRole('button', { name: en.save, exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.getByRole('combobox', { name: en.speechLanguage, exact: true })).toHaveValue('tr');
  await page.setViewportSize({ width: 1360, height: 900 });
  expect(await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});
