# AGENTS.md

Working contract for coding agents in this repository. [README.md](README.md) is the product and setup reference. When the README and a manifest disagree on a version, the manifest wins.

Support is a private desktop workspace for dictation, notes, reference documents, and reviewed text handoffs. There is no account, application server, or Node sidecar. Rust owns storage and workers; Vue provides the interface inside a Tauri 2 WebView.

## Stack

| Layer    | Technology                                                                                           | Pinned in                                      |
| -------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Frontend | Vue 3 with `<script setup lang="ts">`, vue-i18n, Vite, TypeScript. No router and no store library    | `package.json`, `pnpm-lock.yaml`               |
| Desktop  | Tauri 2: single `main` window, tray, global shortcut, single instance, clipboard, native dialogs     | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` |
| Native   | Rust (edition 2024), SQLite through rusqlite, AES-GCM, OS keyring, whisper-rs, lettre, rsipstack, ai | `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` |
| Tooling  | Node 24 or newer, pnpm from `packageManager`, Rust from `rust-toolchain.toml`                        | `package.json`, `.nvmrc`, `.node-version`      |

## Commands

Use Make for full gates. It checks tool versions first and never updates locks.

| Command                                         | Purpose                                                                                                              |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `make doctor`                                   | Diagnose tools and native prerequisites (read only)                                                                  |
| `make setup`                                    | Frozen JavaScript install and locked Cargo fetch                                                                     |
| `make dev`                                      | Desktop app with hot reload; port 1420 must be free                                                                  |
| `make dev-web`                                  | Frontend preview only; native features are unavailable                                                               |
| `make check`                                    | Locks, source contracts, Vue types, `cargo check`                                                                    |
| `make lint`                                     | ESLint and Clippy; warnings are errors                                                                               |
| `make format` / `make format-check`             | Prettier and rustfmt                                                                                                 |
| `make test`                                     | Node domain tests and Rust tests, excluding `telephony::`                                                            |
| `make test-sip`                                 | Rust telephony tests against local synthetic peers                                                                   |
| `make test-ui`                                  | Vitest components and Playwright Chromium                                                                            |
| `make build`                                    | Production frontend and native executable, no bundles                                                                |
| `make package`                                  | Platform bundles, never published                                                                                    |
| `make verify`                                   | All gates in order, ending with the build                                                                            |
| `make ci`                                       | `make verify`, then fail if a gate rewrote a manifest or lock                                                        |
| `make ci-linux`                                 | `make ci` in a local Ubuntu 24.04 container; `LINUX_PLATFORM=linux/amd64` for x86_64                                 |
| `make hooks`                                    | Git hooks: secrets, format, and lint on commit; tests and Trivy on push                                              |
| `make dependency-candidates`                    | Re-resolve both locks in a scratch copy into `dependency-candidates/`                                                |
| `make security`                                 | Secrets in every commit, fixable HIGH/CRITICAL advisories, workflow lint                                             |
| `make audit`                                    | `make security`, then Trivy, pnpm, and cargo advisories at every severity                                            |
| `make audit-schedule` / `make audit-unschedule` | Add or remove a weekly `make audit` launchd job (macOS)                                                              |
| `make clean` / `make clean-all`                 | Generated build and test output; `clean-all` also removes `node_modules` and the `ci-linux` Docker image and volumes |

Faster checks while iterating:

```sh
pnpm check       # source contracts in scripts/check-project.mjs
pnpm typecheck
pnpm test:unit
pnpm exec vitest run tests/ui/workspace.test.ts
pnpm exec playwright test   # first run: pnpm exec playwright install chromium
cargo test --manifest-path src-tauri/Cargo.toml --workspace --locked <filter>
```

Make gates need the exact pinned `rustc` and `cargo`. If another Cargo comes first on `PATH`, such as Homebrew's, `scripts/tasks.mjs` uses the installed rustup toolchain for that run. Direct `cargo` commands still follow `PATH`. `pnpm dev` has to stay frontend-only because Tauri calls it as its development hook.

## Layout

```text
src/
  App.vue              Shell, page navigation, global dialogs, close and discard flow
  native.ts            Validated wrappers around Tauri invoke and listen
  composables/         useWorkspace (notes, settings, recording), useWorkbench (intakes, delivery, knowledge)
  domain/              Pure TypeScript: types, payload validation, editor, workbench, telephony, synchronization
  views/, components/  Screens and panels
  locales/             Seven dictionaries, also compiled into Rust by native_locale.rs
  style.css            Layered tokens and styles for the whole app
src-tauri/src/
  lib.rs               Runtime wiring, plugins, macOS menu, tray, quit routing, command registry
  core.rs              AppCore shared state and store access
  commands.rs          Notes, settings, models, provider keys, recording, AI
  workbench_commands.rs, workbench.rs, handoff.rs, knowledge.rs   Intakes, routing, SMTP outbox, knowledge
  telephony/, telephony_commands.rs                               SIP trunks, numbers, signaling checks
  recording.rs, audio.rs                                          Capture and transcription
  storage.rs, secrets.rs, backup.rs                               Encrypted SQLite payloads, credential store, backups
src-tauri/icons/
  source/              SVG masters. `pnpm icons` rebuilds every other file here (macOS only)
tests/
  *.test.mjs           Node tests for src/domain and scripts
  ui/                  Vitest component tests with a fake IPC layer
  browser/             Playwright tests with an explicit desktop adapter
  fixtures/            Shared synthetic data
scripts/               Task runner, source contracts, lock validation
```

Interface names differ from code names: **Intakes** are `ticket`, **Handoffs** are `delivery`, and **Dictation** is the `workspace` page rendered by `EditorView`.

## Rules that must hold

`scripts/check-project.mjs` enforces many of these and scans documentation as well as code, including this file and every skill. Fix the code rather than weakening a check.

**WebView boundary**

- The WebView makes no network requests: no `fetch`, `WebSocket`, or `XMLHttpRequest`. The CSP has no `https:` source.
- No `localStorage` or `sessionStorage`, and no `v-html`.
- Commands and events go through `src/native.ts`, so every payload is validated. The clipboard plugin's `writeText` in `App.vue` is the one direct Tauri call. Text rendered in the UI stays text.
- Capabilities stay at `core:default` and `clipboard-manager:allow-write-text`. Never add `http`, `shell`, `fs`, or `opener` permissions. File dialogs open from Rust, so the WebView never supplies an arbitrary path.
- There is one window, `main`, and every command calls `check_window` first.

**Configuration**

- Settings are entered in the desktop app. Do not read `.env`, `import.meta.env`, `process.env`, or `std::env::var` for application settings.
- `package.json` version, `tauri.conf.json` identifier `com.support.desktop`, and the product name are asserted. They also define the user's data location.

**Data and secrets**

- Sensitive text is AES-GCM-encrypted before it reaches SQLite. Credentials live only in the OS credential store. A locked store fails closed, with no plaintext fallback.
- The credential store stays closed until it is needed. An empty workspace starts without it, the data key is created on the first save, and a credential status comes from the sealed index, never from reading a secret.
- Audio stays in bounded memory. Audio files are rejected in the repository and never written at runtime.
- Keep the `tracing` `NoSubscriber` in `lib.rs`. SIP diagnostics can contain complete headers.
- Add no application server, Node sidecar, automatic cloud fallback, or telemetry.

**Dependencies**

- `pnpm-lock.yaml` and `src-tauri/Cargo.lock` are reviewed files. Normal commands never regenerate them. A dependency change is a deliberate, separate step that follows the `dependency-and-runtime-standards` skill: caret ranges in `package.json`, major or minor requirements in `Cargo.toml`, and the existing `=` and `~` constraints kept. `make dependency-candidates` re-resolves both locks in a scratch copy and writes them to the ignored `dependency-candidates/` folder; copying a candidate in is that step.

**Interface**

- Every label goes through `t('literalKey')`. All seven locales need the same keys and placeholders, with real translations.
- Fonts and icons are local. Nothing loads from a CDN.

**CI and releases**

- Every check, test, and scan runs locally. Do not add a workflow for CI, tests, linting, security scans, Dependabot, or anything scheduled. The local replacement is a Make target or a hook.
- GitHub Actions is reserved for releases. A workflow runs only on `push: tags: ['v*']` or `workflow_dispatch`, sets top-level `permissions: contents: read` with any write grant on the job, has a `concurrency` group, and pins every action to a full commit SHA. `make check` enforces this, and `make security` runs actionlint and zizmor on any workflow. The only workflow is `.github/workflows/release.yml`. It builds the four desktop targets, signs and notarizes with the platform secrets in the `release` environment, gives every file and `SHA256SUMS` a cosign signature in every run, and drafts a GitHub release for a person to publish. It must never publish, cache, or run tests. Runner labels are fixed versions, never `-latest`, and Linux jobs use `ubuntu-24.04`.
- Support has no updater, and none may be added: no plugin, update check, update key, or `latest.json`. On the Mac, SoluxHub installs `Support-<version>-macos-<arm64|x64>.app.tar.gz` from the GitHub release. It accepts the package only with its cosign bundle, the identifier `com.support.desktop`, and the version of the tag. Elsewhere people download the new version from the release page.

**Product boundary**

- Voice calls are blocked. A signaling result reads "Connection checked", never "Ready for calls".
- No outgoing calls and no autonomous business transactions.
- AI runs only after explicit approval of the provider, model, and source revision. Results stay separate from the original text.
- SMTP ambiguity becomes "Delivery unknown", never an automatic retry. Resolved never means a booking, payment, or inbox delivery happened.
- Tests use synthetic data and local peers. Never use real carrier credentials or business recipient addresses.

## Conventions

- Prettier uses single quotes and a width of 120. Rust uses rustfmt and Clippy with `-D warnings`. ESLint runs with `--max-warnings 0`, and browser globals are allowlisted in `eslint.config.mjs`.
- `src/domain` runs under Node's type stripping in `tests/*.test.mjs`. Keep it free of Vue, use erasable TypeScript only, and write `.ts` extensions on value imports.
- Native errors are `AppError { code, message }`. `code` is a stable identifier. `AppError::internal` and `AppError::storage` discard the underlying detail on purpose, so internals never reach the WebView.
- Comments state constraints that the code cannot show. Match the surrounding density.

## Testing

| Change                     | Add or update                                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `src/domain` logic         | `tests/*.test.mjs`                                                                                             |
| Component or view behavior | `tests/ui/*.test.ts`                                                                                           |
| End-to-end interaction     | `tests/browser/workspace.spec.ts` at the 800×620 minimum window                                                |
| Rust logic                 | Unit tests beside the module; `src-tauri/src/telephony/tests.rs` for telephony                                 |
| New command or event       | Payload check, fake IPC handlers, and fixtures in `tests/fixtures/workspace.ts` when the bootstrap shape moves |

The application has no mock backend. Test adapters stay in `tests/`.

## Finishing work

- Run the narrowest gates that cover the change, then `make verify` for anything that crosses the IPC boundary or changes shared behavior.
- There is no hosted CI, so a push proves nothing. Local gates are the evidence: `make ci`, `make ci-linux`, `make security`, and the pre-push hook. No gate builds Windows or Intel macOS.
- Say what was not exercised. `make dev-web` and the Playwright adapter never touch real native code, so native behavior needs `make dev` on the platform in question.
- The release workflow has not run against real signing credentials. Do not describe a build as release-ready. A cosign signature proves where a bundle came from; it does not satisfy Gatekeeper or SmartScreen.

## Git

This repository uses only the `main` branch. Work and commit directly on `main`, and do not create feature branches, worktrees, or pull requests. `make git-main` and `make github-push` target `main` by design.

Make one commit per logical change. Each commit does one thing and stands on its own, so unrelated work from the same session gets separate commits. Stage files by name rather than sweeping everything in.

`make hooks` installs the hooks in `.pre-commit-config.yaml`. Before a commit they scan staged changes with gitleaks, apply Prettier and the pinned rustfmt, and run ESLint and the source contracts. Before a push they run every `make ci` gate except the release build, then `make security`. The push hook checks the working tree, so commit or stash anything that is not being pushed, and keep port 1420 free for Playwright.

`make github-push` stages everything with `git add -A`, folds anything uncommitted into a single commit, and pushes. The pre-push hook is its only gate. Commit each logical change yourself first, run the checks, and keep `.gitignore` current. Secrets, signing material, speech models, `.support` backups, and audio never belong in the repository.

## Skills

Each skill has one copy, in `.agents/skills/<name>/SKILL.md`, where Codex finds it. Every entry in `.claude/skills/` is a relative symlink to that copy, so Claude Code loads the same file. Clients choose a skill by its description. An agent without skill support reads the `SKILL.md` whose description matches the task. When a task crosses areas, read every skill whose area it touches, not only the one a client chose.

A new skill goes in `.agents/skills/` with only the Agent Skills frontmatter fields, linked with `ln -s ../../.agents/skills/<name> .claude/skills/<name>`. Never copy a skill into `.claude/skills/`; `scripts/check-project.mjs` rejects copies and client-specific fields. A Windows checkout needs Git symlinks enabled, or Claude Code finds no skills.

`tauri-desktop`, `vue-frontend`, and `apple-design` adapt `engineering-desktop-app-engineer`, `engineering-frontend-developer`, and `design-apple` from the Agents catalog to this codebase. Catalog pages and Apple's guidelines are read on demand and not copied into this repository.
