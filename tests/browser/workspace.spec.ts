import { test, expect, type Page } from '@playwright/test';
import { about, filledWorkbench, release, workspace } from '../fixtures/workspace';
import { EMPTY_WORKBENCH } from '../../src/domain/workbench';
import en from '../../src/locales/en.json' with { type: 'json' };
import de from '../../src/locales/de.json' with { type: 'json' };
import tr from '../../src/locales/tr.json' with { type: 'json' };
import es from '../../src/locales/es.json' with { type: 'json' };
import fr from '../../src/locales/fr.json' with { type: 'json' };
import ar from '../../src/locales/ar.json' with { type: 'json' };
import uk from '../../src/locales/uk.json' with { type: 'json' };
import ru from '../../src/locales/ru.json' with { type: 'json' };

// Explicit browser test adapter. This module is never imported by application code.
// The saved settings and the system language live outside the page, so page.reload() is a restart of the app.
async function mockDesktop(
  page: Page,
  locale = 'en',
  theme = 'system',
  failSettingsSave = false,
  workbench = structuredClone(EMPTY_WORKBENCH),
  notes = release('A synthetic change.'),
) {
  const data = workspace();
  data.settings.speech_threshold = Math.fround(data.settings.speech_threshold);
  const computer = { system: 'en', settings: null as unknown };
  await page.exposeFunction('__SUPPORT_TEST_SYSTEM__', () => computer.system);
  await page.exposeFunction(
    '__SUPPORT_TEST_SETTINGS__',
    (value?: unknown) => (computer.settings = value ?? computer.settings),
  );
  await page.addInitScript(
    ({ data, workbench, locale, theme, failSettingsSave, about }) => {
      data.settings.ui_locale = locale as typeof data.settings.ui_locale;
      data.settings.theme = theme as typeof data.settings.theme;
      const callbacks = new Map<number, (value: unknown) => void>();
      let next = 1;
      const calls: string[] = [];
      const handlers = new Map<string, number>();
      const computer = window as unknown as {
        __SUPPORT_TEST_SYSTEM__: () => Promise<string>;
        __SUPPORT_TEST_SETTINGS__: (value?: unknown) => Promise<typeof data.settings | null>;
      };
      Object.assign(window, {
        isTauri: true,
        __SUPPORT_TEST_CALLS__: calls,
        __SUPPORT_TEST_SEND__: (event: string, payload: unknown) =>
          callbacks.get(handlers.get(event)!)!({ event, id: 0, payload }),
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
                handlers.set(args.event as string, args.handler as number);
                return next++;
              case 'plugin:event|unlisten':
                return null;
              case 'about':
                return structuredClone(about);
              case 'system_language':
                return computer.__SUPPORT_TEST_SYSTEM__();
              case 'bootstrap':
                data.settings = (await computer.__SUPPORT_TEST_SETTINGS__()) ?? data.settings;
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
                await computer.__SUPPORT_TEST_SETTINGS__(data.settings);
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
    { data, workbench, locale, theme, failSettingsSave, about: about(notes) },
  );
  return computer;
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
const openPane = (page: Page, label: string) =>
  page
    .locator('.settings-panes')
    .getByRole('button', { name: new RegExp(`^${label}`) })
    .click();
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
  await openPane(page, en.dictation);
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

test('an edit survives a change of the Settings part, and an invalid field in a hidden part is shown', async ({
  page,
}) => {
  await mockDesktop(page);
  await page.goto('/');
  await expect(navButton(page, en.settings)).toBeEnabled();
  await page.keyboard.press('ControlOrMeta+,');
  await expect(navButton(page, en.settings)).toHaveAttribute('aria-current', 'page');
  await page.getByRole('combobox', { name: en.theme, exact: true }).selectOption('light');
  await openPane(page, en.aiShort);
  await page.getByRole('checkbox', { name: en.enableAi, exact: true }).check();
  await openPane(page, en.general);
  await expect(page.getByRole('combobox', { name: en.theme, exact: true })).toHaveValue('light');
  await settingsButton(page, en.save).click();
  const model = page.getByRole('textbox', { name: en.modelId, exact: true });
  await expect(model).toBeFocused();
  expect(await commands(page)).not.toContain('save_settings');
  await model.fill('synthetic-model');
  await settingsButton(page, en.save).click();
  await expect(page.locator('.settings-actions')).toContainText(en.settingsSaved);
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
  await openPane(page, en.telephony);
  await page.getByRole('button', { name: en.addTrunk, exact: true }).click();
  await page.getByLabel(en.connectionName, { exact: true }).fill('Unsaved synthetic connection');
  await navButton(page, en.library).click();
  await page.keyboard.press('Escape');
  await expect(page.getByLabel(en.connectionName, { exact: true })).toHaveValue('Unsaved synthetic connection');
  await navButton(page, en.library).click();
  await page.getByRole('dialog').getByRole('button', { name: en.discard, exact: true }).click();
  await expect(navButton(page, en.library)).toHaveAttribute('aria-current', 'page');
  await navButton(page, en.settings).click();
  await expect(page.locator('.settings-panes [aria-current]')).toHaveText(en.telephony);
  await expect(page.getByRole('button', { name: en.addTrunk, exact: true })).toBeVisible();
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
  await page.keyboard.press('ControlOrMeta+n');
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

const languageSelect = (page: Page, label: string) => page.getByRole('combobox', { name: label, exact: true });
const expectLanguage = async (page: Page, language: string) => {
  await expect(page.locator('html')).toHaveAttribute('lang', language);
  await expect(page.locator('html')).toHaveAttribute('dir', language === 'ar' ? 'rtl' : 'ltr');
};

test('an action gives the keyboard focus to its dialog and back to its button', async ({ page }) => {
  await mockDesktop(page);
  await page.goto('/');
  await navButton(page, en.dictation).click();
  // Every step takes long enough for the page to be drawn with the button disabled.
  await page.evaluate(() => {
    const native = (window as unknown as { __TAURI_INTERNALS__: { invoke: (...args: unknown[]) => Promise<unknown> } })
      .__TAURI_INTERNALS__;
    const invoke = native.invoke;
    native.invoke = async (...args) => {
      const command = args[0] as string;
      if (['save_note', 'export_note', 'set_note_flags'].includes(command))
        await new Promise((resolve) => setTimeout(resolve, 150));
      if (command === 'export_note') return true;
      if (command === 'set_note_flags') return ((await invoke('bootstrap')) as { notes: unknown[] }).notes[0];
      return invoke(...args);
    };
  });
  const toolbar = page.locator('.document-toolbar');
  for (const [label, title] of [
    [en.delete, en.deleteTitle],
    [en.export, en.exportTitle],
  ] as const) {
    const button = toolbar.getByRole('button', { name: label, exact: true });
    await page.getByLabel(en.transcript).fill(`Unsaved text for ${label}`);
    await button.press('Enter');
    await expect(page.getByRole('dialog', { name: title })).toBeVisible();
    await expect(page.getByRole('button', { name: en.cancel, exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(button).toBeFocused();
  }
  const exportButton = toolbar.getByRole('button', { name: en.export, exact: true });
  await exportButton.press('Enter');
  await page.getByRole('dialog').getByRole('button', { name: en.export, exact: true }).press('Enter');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(exportButton).toBeFocused();
  const pin = toolbar.getByRole('button', { name: en.pin, exact: true });
  await pin.press('Enter');
  await expect(pin).toBeDisabled();
  await expect(pin).toBeEnabled();
  await expect(pin).toBeFocused();
  // What the user focuses meanwhile keeps the focus.
  await page.getByLabel(en.transcript).fill('Unsaved text once more');
  await toolbar.getByRole('button', { name: en.delete, exact: true }).press('Enter');
  await page.getByLabel(en.title, { exact: true }).focus();
  await page.getByRole('dialog').getByRole('button', { name: en.cancel, exact: true }).press('Enter');
  await expect(page.getByLabel(en.title, { exact: true })).toBeFocused();
});

test('the language can be chosen with the keyboard, survives a restart, and returns to Automatic', async ({ page }) => {
  const computer = await mockDesktop(page, 'auto');
  computer.system = 'de';
  await page.goto('/');
  await expectLanguage(page, 'de');
  await navButton(page, de.settings).click();
  const german = languageSelect(page, de.interfaceLanguage);
  await expect(german).toHaveValue('auto');
  await expect(german).toHaveAccessibleDescription(new RegExp('Aktive Sprache: Deutsch'));
  await german.focus();
  await page.keyboard.type('Fran');
  await expectLanguage(page, 'fr');
  await expect(languageSelect(page, fr.interfaceLanguage)).toBeFocused();
  computer.system = 'tr';
  await page.reload();
  await expectLanguage(page, 'fr');
  await navButton(page, fr.settings).click();
  await languageSelect(page, fr.interfaceLanguage).selectOption('auto');
  await expectLanguage(page, 'tr');
  await expect(page.locator('#language-help')).toContainText('Etkin dil: Türkçe');
  await page.reload();
  await expectLanguage(page, 'tr');
  await navButton(page, tr.settings).click();
  await expect(languageSelect(page, tr.interfaceLanguage)).toHaveValue('auto');
});

test('switching to Arabic and back while editing keeps the form, the page, and the dialogs', async ({ page }) => {
  await mockDesktop(page);
  await page.goto('/');
  await navButton(page, en.settings).click();
  await page.getByRole('combobox', { name: en.theme, exact: true }).selectOption('light');
  await openPane(page, en.telephony);
  await page.getByRole('button', { name: en.addTrunk, exact: true }).click();
  await page.getByLabel(en.connectionName, { exact: true }).fill('Unsaved synthetic connection');
  await expect(page.locator('.settings-panes').getByRole('img', { name: en.unsaved })).toBeVisible();
  await openPane(page, en.general);
  await languageSelect(page, en.interfaceLanguage).selectOption('ar');
  await expectLanguage(page, 'ar');
  await expect(navButton(page, ar.settings)).toHaveAttribute('aria-current', 'page');
  await expect(page.getByLabel(ar.connectionName, { exact: true })).toHaveValue('Unsaved synthetic connection');
  await expect(page.getByRole('combobox', { name: ar.theme, exact: true })).toHaveValue('light');
  await expect(page.locator('.settings-actions')).toContainText(ar.unsaved);
  await navButton(page, ar.library).click();
  const dialog = page.getByRole('dialog', { name: ar.unsavedChanges });
  await expect(dialog).toHaveCSS('direction', 'rtl');
  await dialog.getByRole('button', { name: ar.cancel, exact: true }).click();
  await languageSelect(page, ar.interfaceLanguage).selectOption('en');
  await expectLanguage(page, 'en');
  await expect(page.getByLabel(en.connectionName, { exact: true })).toHaveValue('Unsaved synthetic connection');
  await expect(page.getByRole('combobox', { name: en.theme, exact: true })).toHaveValue('light');
  await navButton(page, en.library).click();
  await expect(page.getByRole('dialog', { name: en.unsavedChanges })).toHaveCSS('direction', 'ltr');
});

test('a language that cannot be saved is not shown as chosen', async ({ page }) => {
  await mockDesktop(page, 'en', 'system', true);
  await page.goto('/');
  await navButton(page, en.settings).click();
  await languageSelect(page, en.interfaceLanguage).selectOption('ar');
  await expect(page.locator('.error-banner')).toBeVisible();
  await expect(languageSelect(page, en.interfaceLanguage)).toHaveValue('en');
  await expectLanguage(page, 'en');
  await navButton(page, en.library).click();
  await expect(navButton(page, en.library)).toHaveAttribute('aria-current', 'page');
});

test('Arabic mirrors the layout and its arrows, and technical values keep their direction', async ({ page }) => {
  await mockDesktop(page, 'ar', 'light', false, filledWorkbench());
  await page.goto('/');
  const left = async (selector: string) => (await page.locator(selector).first().boundingBox())!.x;
  for (const width of [800, 1360]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await left('.sidebar')).toBeGreaterThan(await left('main'));
  }
  await expect(page.locator('.directional').first()).toHaveCSS('transform', 'matrix(-1, 0, 0, 1, 0, 0)');
  await navButton(page, ar.handoffs).click();
  const recipient = page.getByText('sales@example.test', { exact: true });
  await expect(recipient).toHaveCSS('direction', 'ltr');
  await expect(page.locator('main')).toContainText('#3f2a9c10');
  // The tab order follows the reading order: the first items of the navigation come first.
  await page.locator('.sidebar .main-nav button').first().focus();
  await page.keyboard.press('Tab');
  await expect(page.locator('.sidebar .main-nav button').nth(1)).toBeFocused();
});

for (const [locale, messages] of Object.entries({ en, de, tr, es, fr, ar, uk, ru })) {
  for (const theme of ['dark', 'light'] as const) {
    test(`${locale}/${theme}: pages and SIP forms fit the minimum viewport with offline assets`, async ({
      page,
      baseURL,
    }) => {
      await mockDesktop(page, locale, theme);
      await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: theme });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const external: string[] = [];
      page.on('request', (request) => {
        if (!request.url().startsWith(baseURL!)) external.push(request.url());
      });
      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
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
      for (const pane of [messages.dictation, messages.aiShort, messages.backup, messages.telephony]) {
        await openPane(page, pane);
        expect(await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
          true,
        );
      }
      const telephony = page.locator('.telephony-panel');
      await telephony.getByRole('button', { name: messages.addTrunk, exact: true }).click();
      await expect(page.locator('.settings-actions')).toBeHidden();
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

const openAbout = async (page: Page) => {
  await expect(page.locator('.new-note-button')).toBeEnabled();
  await page.evaluate(() =>
    (window as unknown as { __SUPPORT_TEST_SEND__: (event: string, payload: unknown) => void }).__SUPPORT_TEST_SEND__(
      'support:menu',
      'about',
    ),
  );
  await expect(page.locator('.about-dialog')).toBeVisible();
  // The dialog grows a little while it appears, which would change every measurement.
  await page.locator('.about-dialog').evaluate((dialog) => Promise.all(dialog.getAnimations().map((a) => a.finished)));
};
const scroll = (page: Page) =>
  page.locator('.release-notes').evaluate((panel) => ({
    top: Math.round(panel.scrollTop),
    range: panel.scrollHeight - panel.clientHeight,
    sideways: panel.scrollWidth - panel.clientWidth,
  }));
const thousand = () => [
  ...Array.from({ length: 999 }, (_, index) => `Synthetic change ${index + 1}`),
  'The unique last change',
];

test('About is in the search, shows the version once, and Settings has neither the version nor the notes', async ({
  page,
}) => {
  await mockDesktop(page);
  await page.goto('/');
  await page.locator('.command-trigger').click();
  await page.getByRole('combobox', { name: en.commandPalette }).fill('About');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'About Support' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('1.0.0')).toHaveCount(1);
  await expect(dialog.getByRole('region', { name: en.whatsNew })).toContainText('A synthetic change.');
  expect(await dialog.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(256);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.command-trigger')).toBeFocused();
  await navButton(page, en.settings).click();
  for (const pane of [en.general, en.dictation, en.aiShort, en.telephony, en.backup]) {
    await openPane(page, pane);
    await expect(page.locator('main')).not.toContainText('1.0.0');
    await expect(page.locator('main')).not.toContainText(en.whatsNew);
  }
});

test('the notes panel is 450 px high for one entry, for none, and for a thousand', async ({ browser }) => {
  const sizes = [];
  for (const notes of [release('Short'), null, release(...thousand())]) {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    await mockDesktop(page, 'en', 'light', false, undefined, notes);
    await page.goto('/');
    await openAbout(page);
    expect((await page.locator('.release-notes').boundingBox())!.height).toBe(450);
    const { range } = await scroll(page);
    if (notes && range) expect(range).toBeGreaterThan(10_000);
    else expect(range).toBe(0);
    if (!notes) await expect(page.locator('.release-notes')).toHaveText(en.noReleaseNotes);
    const dialog = page.locator('.about-dialog');
    expect(await dialog.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
    sizes.push(await dialog.boundingBox());
    await page.close();
  }
  expect(sizes[1]).toEqual(sizes[0]);
  expect(sizes[2]).toEqual(sizes[0]);
});

test('long notes scroll with the wheel and the keyboard while the rest of the dialog stays', async ({ page }) => {
  await mockDesktop(page, 'en', 'light', false, undefined, release(...thousand()));
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  await openAbout(page);
  const panel = page.locator('.release-notes');
  const last = page.getByText('The unique last change');
  const heading = page.getByRole('heading', { name: en.whatsNew });
  const before = await heading.boundingBox();
  const lastIsVisible = async () => {
    const [line, box] = [(await last.boundingBox())!, (await panel.boundingBox())!];
    return line.y >= box.y && line.y + line.height <= box.y + box.height;
  };
  await expect(panel).toBeFocused();
  expect(await scroll(page)).toMatchObject({ top: 0, sideways: 0 });
  await page.keyboard.press('ArrowDown');
  await expect.poll(async () => (await scroll(page)).top).toBeGreaterThan(0);
  await page.keyboard.press('PageDown');
  await expect.poll(async () => (await scroll(page)).top).toBeGreaterThan(300);
  await page.keyboard.press('End');
  await expect.poll(lastIsVisible).toBe(true);
  await page.keyboard.press('Home');
  await expect.poll(async () => (await scroll(page)).top).toBe(0);
  await panel.hover();
  await page.mouse.wheel(0, 1_000_000);
  await expect.poll(lastIsVisible).toBe(true);
  // At the end the wheel moves nothing behind the panel either.
  await page.mouse.wheel(0, 1000);
  expect(await heading.boundingBox()).toEqual(before);
  expect(await page.locator('.about-dialog').evaluate((dialog) => dialog.scrollTop)).toBe(0);
  // Opening it again while it is open keeps the place, also when the focus is on the button.
  const { top } = await scroll(page);
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.about-dialog').getByRole('button', { name: en.dismiss })).toBeFocused();
  await openAbout(page);
  await expect(page.getByRole('dialog')).toHaveCount(1);
  expect((await scroll(page)).top).toBe(top);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await openAbout(page);
  expect((await scroll(page)).top).toBe(0);
});

test('a long address and code wrap inside the notes, and code keeps its lines', async ({ page }) => {
  const address = `https://example.invalid/${'long'.repeat(120)}`;
  const notes = release(address)!;
  notes.blocks.push({ type: 'code', text: `first line\n  second line ${'x'.repeat(400)}\nthird line` });
  await mockDesktop(page, 'en', 'dark', false, undefined, notes);
  await page.goto('/');
  await openAbout(page);
  expect((await scroll(page)).sideways).toBe(0);
  const code = page.locator('.release-notes pre');
  await expect(code).toHaveCSS('white-space', 'pre-wrap');
  expect((await code.innerText()).split('\n')).toHaveLength(3);
  await page.keyboard.press('End');
  const bottom = async (selector: string) => {
    const box = (await page.locator(selector).boundingBox())!;
    return box.y + box.height;
  };
  await expect.poll(async () => (await bottom('.release-notes pre')) <= (await bottom('.release-notes'))).toBe(true);
});

test('About gives way only in a window that is too low, keeps its button, and returns to 450 px', async ({ page }) => {
  await mockDesktop(page, 'de', 'light', false, undefined, release(...thousand()));
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto('/');
  await openAbout(page);
  const height = async () => (await page.locator('.release-notes').boundingBox())!.height;
  const close = page.locator('.about-dialog').getByRole('button', { name: de.dismiss });
  expect(await height()).toBe(450);
  for (const viewport of [
    { width: 800, height: 620 },
    { width: 400, height: 330 },
  ]) {
    await page.setViewportSize(viewport);
    const dialog = (await page.locator('.about-dialog').boundingBox())!;
    expect(dialog.y).toBeGreaterThanOrEqual(0);
    expect(dialog.y + dialog.height).toBeLessThanOrEqual(viewport.height);
    expect(await height()).toBeLessThan(450);
    expect(await height()).toBeGreaterThanOrEqual(120);
    expect((await scroll(page)).sideways).toBe(0);
    await expect(close).toBeInViewport({ ratio: 1 });
  }
  await page.setViewportSize({ width: 1360, height: 900 });
  expect(await height()).toBe(450);
  // Twice the text size, as the zoom of the system sets it.
  await page.addStyleTag({
    content: ':root { --type-callout: 24px; --type-body: 26px; --type-headline: 30px; --type-title: 44px; }',
  });
  const enlarged = (await page.locator('.about-dialog').boundingBox())!;
  expect(enlarged.y + enlarged.height).toBeLessThanOrEqual(900);
  expect(await height()).toBeGreaterThan(300);
  await expect(close).toBeInViewport({ ratio: 1 });
  await close.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('About is translated, and in Arabic the English notes keep their direction', async ({ browser, baseURL }) => {
  for (const [locale, messages] of Object.entries({ en, de, tr, es, fr, ar, uk, ru })) {
    const page = await browser.newPage({ viewport: { width: 800, height: 620 } });
    const external: string[] = [];
    page.on('request', (request) => {
      if (!request.url().startsWith(baseURL!)) external.push(request.url());
    });
    await mockDesktop(page, locale);
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    const before = await commands(page);
    await openAbout(page);
    await expect(page.getByRole('dialog', { name: messages.about.replace('{name}', 'Support') })).toBeVisible();
    await expect(page.getByRole('region', { name: messages.whatsNew })).toHaveCSS(
      'direction',
      locale === 'ar' ? 'rtl' : 'ltr',
    );
    await expect(page.locator('.release-notes li')).toHaveCSS('direction', 'ltr');
    // Opening it asks the desktop for nothing more, and the network for nothing at all.
    expect(await commands(page)).toEqual(before);
    expect(external).toEqual([]);
    await page.close();
  }
});

test('system theme follows the OS and a saved light preference overrides it', async ({ page }) => {
  await mockDesktop(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.locator('.sidebar').getByRole('button', { name: en.settings, exact: true }).click();
  await page.getByRole('combobox', { name: en.theme, exact: true }).selectOption('light');
  await page.locator('.settings-actions').getByRole('button', { name: en.save, exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await openPane(page, en.dictation);
  await expect(page.getByRole('combobox', { name: en.speechLanguage, exact: true })).toHaveValue('tr');
  await page.setViewportSize({ width: 1360, height: 900 });
  expect(await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});
