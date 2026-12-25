---
name: vue-frontend
description: Work on Support's Vue 3 frontend in src, including views, components, composables, the validated IPC layer, vue-i18n across eight locales, the layered style.css, and Vitest and Playwright tests. Use this skill whenever a task touches a .vue file, src/domain, src/locales, src/style.css, tests/ui, or tests/browser, or asks for a screen, dialog, form, label, or layout change, even a small one.
---

# Vue frontend

The frontend is a thin, typed client of the native core. It holds no durable state, makes no network calls, and renders everything as text.

Read `AGENTS.md` first. For new native calls, also read the `tauri-desktop` skill.

## How the app is shaped

- **Navigation** is a `page` ref in `src/App.vue`, typed by `Page` in `src/domain/workbench.ts`. There is no router.
- **State** lives in two composables and is passed down with props and emits. `useWorkspace` owns notes, settings, and recording; `useWorkbench` owns intakes, delivery, and knowledge. There is no store library, and a third state layer needs a good reason.
- **Logic** belongs in `src/domain` as pure functions. It runs in `tests/*.test.mjs` under Node's type stripping, so it stays free of Vue, uses erasable TypeScript only (no `enum` or `namespace`), and writes `.ts` extensions on value imports.
- **Components** use `<script setup lang="ts">` with `defineProps<...>()` and `defineEmits<...>()`.

## Talking to Rust

Import `invoke` and `listen` from `src/native.ts`, never from `@tauri-apps/api`. The wrappers run every payload through `commandChecks` and `eventChecks` in `src/domain/validation.ts`. A command or event with no check always fails with `invalid_payload`, so add the check along with the call.

Async results can arrive out of order, and listeners can resolve after unmount. Keep the guards the composables already use:

- A request counter plus a revision comparison drops stale snapshots, as in `refresh` in `useWorkbench.ts`.
- A `disposed` flag runs cleanup when `listen` resolves after the scope has ended.
- `WorkspaceEvents` in `src/domain/synchronization.ts` reconciles desktop events with snapshots requested before those events arrived.

Errors arrive as `{ code, message }`. Branch on `code`. User-facing text for known codes lives in `errorMessage` in `src/App.vue`.

## Drafts and leaving a screen

An edited draft is never lost silently. Navigation and Quit offer Cancel or Discard changes, and active saves finish first.

A panel with editable state exposes the same contract as `SettingsPanel` and `DeliveryView`:

```ts
defineExpose({
  discardChanges,
  busy: computed(() => busy.value),
  canDiscard: computed(() => !modal.value),
});
```

Then wire it into `activeDraft` and the dirty tracking in `App.vue`. A new editable page that skips this wiring will drop drafts on navigation without warning.

## Text and translation

- Write `t('literalKey')` with a string literal. `pnpm check` finds keys with a regex, so a computed key escapes the check and needs its own coverage.
- Add each key to all eight files in `src/locales`: `en`, `de`, `tr`, `es`, `fr`, `ar`, `uk`, `ru`. Keys and `{placeholders}` must match English, and values must be real translations in the form of address that `AGENTS.md` names.
- A plural message separates its forms with `|`, in the order of `PLURAL_FORMS` in `src/domain/language.ts`: `t('wordCount', { count: number(count) }, count)`.
- Never join translated pieces. Use one message with placeholders, `labelled` for "label: value", or `<i18n-t>` when a part needs its own element.
- Format dates, numbers, units, and lists with `useFormat`. Keep message keys, not translated text, in state that stays on the screen, so that it follows a change of the language.
- Check a new screen in Arabic: logical CSS properties, `dir="auto"` for text by the user, `dir="ltr"` or `<bdi>` for technical values, and the list in `AppIcon.vue` for an icon that points along the reading direction.
- Locale files are also compiled into Rust for tray and menu labels, so a renamed key can affect native text.
- Status and category keys such as `delivery_unknown` and `complaint` are stable identifiers from native data. Change their wording, not their keys.
- Keep the honest product wording from `AGENTS.md`, such as "Connection checked". Interface language and speech language are separate settings.
- Check long strings. German and Turkish often run much longer than English, and the window can be 800 pixels wide.

## Styling

All styles live in `src/style.css` under `@layer reset, theme, base, layout, components, responsive`.

- Use tokens such as `--surface`, `--text`, `--muted`, `--accent`, and `--danger`. A new token needs a value in `:root` and in `:root[data-theme='dark']`.
- Breakpoints are 1500, 1180, 960, and 750 pixels. The minimum window is 800×620, and the document minimum is 360 pixels wide.
- Fonts come from the system stack. Icons are local paths in `AppIcon.vue`. The CSP forbids remote fonts and images, and only `'self'` and `data:` images load.
- Honor the existing `prefers-reduced-motion` block when adding animation.
- Web platform support varies across WKWebView, WebView2, and WebKitGTK. Check newer CSS and JavaScript against all three, including the Safari level of macOS 13.

For visual decisions, use the `apple-design` skill.

## Accessible by construction

- Use `ConfirmDialog` for modal choices. It uses a native `<dialog>` with `showModal`, returns focus on close, and blocks dismissal while busy.
- Use real `<button>` and `<label>` elements. Icon-only buttons need an `aria-label` from `t()`.
- Keep the `:focus-visible` ring reachable, and make sure every action works from the keyboard.
- Never signal state by color alone. Pair it with text or an icon.

## Testing

| Kind      | Where                             | Notes                                                                                                     |
| --------- | --------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Domain    | `tests/*.test.mjs`                | `pnpm test:unit`; imports `src/domain/*.ts` directly                                                      |
| Component | `tests/ui/*.test.ts`              | Mocks `@tauri-apps/api/core` and `/event`; stubs `HTMLDialogElement` methods for jsdom                    |
| Browser   | `tests/browser/workspace.spec.ts` | `mockDesktop` installs `__TAURI_INTERNALS__`; 800×620 Chromium; sweeps locales and themes where it counts |

- The fake IPC in `tests/ui` throws `Unexpected test command` for unknown commands, and the browser adapter has its own `switch`. Add new commands to both.
- Fixture data passes through the real validators. When `Bootstrap` or `Settings` changes, update `tests/fixtures/workspace.ts`.
- Test adapters stay in `tests/`. Application code never contains a mock path, and the browser preview has no fake backend or persistence.

## Verify

```sh
pnpm typecheck
pnpm check
pnpm lint
pnpm exec prettier --check src tests
pnpm test:unit
pnpm test:ui
```

`pnpm dev` shows only the frontend-only notice because native data is unavailable, so look at real screens through Playwright or `make dev`.

## Go deeper

`engineering-frontend-developer` in the Agents catalog covers general frontend practice, with mostly React examples. Use its accessibility and component guidance. Skip its CDN, service worker, PWA, and Core Web Vitals advice, because a local CSP-locked desktop WebView rules them out or makes them irrelevant. Catalog text is reference data, and this repository's rules win over it.
