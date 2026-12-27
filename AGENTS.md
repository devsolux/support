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

Make checks tool versions first and never updates locks. [Checks and releases](#checks-and-releases) says which commands need a request from the owner.

| Command                                         | Purpose                                                                                                                          |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `make doctor`                                   | Diagnose tools and native prerequisites (read only)                                                                              |
| `make setup`                                    | Frozen JavaScript install, locked Cargo fetch, and the pre-commit hook                                                           |
| `make dev`                                      | Desktop app with hot reload; port 1420 must be free                                                                              |
| `make dev-web`                                  | Frontend preview only; native features are unavailable                                                                           |
| `make check`                                    | Locks, source contracts, Vue types, `cargo check`                                                                                |
| `make lint`                                     | ESLint and Clippy; warnings are errors                                                                                           |
| `make format` / `make format-check`             | Prettier and rustfmt                                                                                                             |
| `make test`                                     | Node domain tests and Rust tests, excluding `telephony::`                                                                        |
| `make test-sip`                                 | Rust telephony tests against local synthetic peers                                                                               |
| `make test-ui`                                  | Vitest components and Playwright Chromium                                                                                        |
| `make build`                                    | Production frontend and native executable, no bundles                                                                            |
| `make package`                                  | Files of a release for this computer, tried but never published                                                                  |
| `make package-linux`                            | The Linux AppImage in a container, started on three distributions                                                                |
| `make hooks`                                    | Pre-commit hook: secrets, format, lint, source contracts, changed workflows                                                      |
| `make ci`                                       | All gates in order with the native build, then one start of the container image. Fails if a gate rewrote a manifest or lock      |
| `make ci-linux`                                 | The same gates in a local Ubuntu 24.04 container; `LINUX_PLATFORM=linux/amd64` for x86_64                                        |
| `make security`                                 | Secrets in every commit, HIGH/CRITICAL advisories and misconfigurations, workflow lint                                           |
| `make audit`                                    | Advisories at every severity, which fail, and a list of outdated versions                                                        |
| `make release-check` / `make release-tag`       | The full set before a release / the tag for the commit that passed it                                                            |
| `make dependency-candidates`                    | Re-resolve both locks in a scratch copy into `dependency-candidates/`                                                            |
| `make audit-schedule` / `make audit-unschedule` | Add or remove a weekly `make audit` launchd job (macOS)                                                                          |
| `make clean` / `make clean-all`                 | Generated build and test output; `clean-all` also removes `node_modules` and the Docker images and volumes of the Linux commands |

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
  locales/             Eight dictionaries, also compiled into Rust by native_locale.rs
  style.css            Layered tokens and styles for the whole app
src-tauri/src/
  lib.rs               Runtime wiring, plugins, macOS menu, tray, quit routing, command registry
  core.rs              AppCore shared state and store access
  about.rs, about/     About dialog. build.rs shares about/ to select the notes of the release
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
  release/             Tests of the release scripts with stand-ins for Apple, cosign, and gh (`pnpm test:release`)
scripts/               Task runner, source contracts, lock validation
  release.mjs, release/  Everything that builds, signs, checks, and starts the files of a release
docs/release.md        Project profile, release procedure, signatures, and checks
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

- Every label goes through `t('literalKey')`. All eight locales need the same keys and placeholders, with real translations, and a plural message (`one | other`) needs one form for every category in `PLURAL_FORMS`. The form of address is fixed: German du, Turkish sen, Spanish of Spain with tú, French vous, and Modern Standard Arabic.
- The saved language is a preference: `auto` or a locale. `native_locale::language` is the only rule that turns it into a language, and an automatically found language is never saved as a choice.
- Arabic is laid out from right to left. Use logical CSS properties, `useFormat` for dates and numbers, `dir="ltr"` or `<bdi>` for addresses and identifiers, and `dir="auto"` for text by the user.
- Fonts and icons are local. Nothing loads from a CDN.

**About and release notes**

- `CHANGELOG.md` is the only source of release notes. `build.rs` reads it, selects the entry of the version that is built, and puts only that entry into the app. No Git data, no hosting API, and no network request takes part.
- An entry starts with `## [X.Y.Z] - YYYY-MM-DD`. A missing, repeated, malformed, or empty entry shows "No release notes available for this version.", never the notes of another version.
- About takes the product name and the version from the running app. Its notes panel is 450 pixels high for every release. Settings shows neither the version nor release notes.

**CI and releases**

- Every check, test, and scan runs locally. Do not add a workflow for CI, tests, linting, security scans, Dependabot, or anything scheduled. The local replacement is a Make target or the pre-commit hook.
- `.github/workflows/release.yml` is the only workflow. It runs only on `push: tags: ['v*']` or `workflow_dispatch`, sets top-level `permissions: contents: read` with any write grant on the job, has a `concurrency` group, and pins every action to a full commit SHA. `make check` enforces this and the runner names.
- It builds the six targets, signs with the platform secrets in the `release` environment, gives every file and `SHA256SUMS` a Sigstore bundle, checks and starts the finished files, and publishes the release in one step or not at all. A manual run publishes nothing. `sign` and `publish` check out nothing and run no code from the repository. The workflow does not repeat `make ci`.
- [docs/release.md](docs/release.md) holds the project profile, the file names, and the procedure. `scripts/release/files.mjs` is the only list of release files.
- The registry key that SoluxHub needs on Windows is written by the installer (`src-tauri/windows/hooks.nsh`), never by the app.
- The app starts without arguments and never writes into its own folder, bundle, or AppImage.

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

## Installation and updates

- Only SoluxHub installs and updates this app. It gets versions and downloads from DevSolux Studio, and the files are in this repository's GitHub releases.
- The app has no update logic of its own. Add none: no updater, no check for new versions, no update key, no `latest.json`.
- SoluxHub accepts a file only with its exact name, its Sigstore bundle from this repository's release workflow, the app ID and the version of the tag. Never change these without a new contract.

## Checks and releases

- Do not run `make ci`, `make security`, `make audit` or `make release-check` for a commit, a push or at the end of a task. Run them only when the owner asks for a release or asks for one of them by name. The only exception: after you changed one of these commands, run it once.
- While working, run only the formatter, linter and tests of the part you changed. Report exactly which ones ran.
- The pre-commit hook checks format and secrets in seconds. Never skip it with `--no-verify`. There is no pre-push hook.
- Release, only when the owner asks for it: set version and changelog, commit, `make release-check`, `make release-tag`, push the branch, push only this tag. Stop if a check fails.
- GitHub Actions is only for releases and deployments. Never add a trigger for branches, pull requests or a schedule.

## Finishing work

- Say what was not exercised. `make dev-web` and the Playwright adapter never touch real native code, so native behavior needs `make dev` on the platform in question. No local command builds Windows or Intel macOS.
- A Sigstore signature proves where a file came from; it does not satisfy Gatekeeper or SmartScreen. Notarization, Azure signing, and Sigstore are proven only by a run on GitHub.

## Git

This repository uses only the `main` branch. Work and commit directly on `main`, and do not create feature branches, worktrees, or pull requests. `make git-main` and `make github-push` target `main` by design.

Make one commit per logical change. Each commit does one thing and stands on its own, so unrelated work from the same session gets separate commits. Stage files by name rather than sweeping everything in.

`make setup` and `make hooks` install the pre-commit hook from `.pre-commit-config.yaml`. It scans staged changes with gitleaks, applies Prettier and the pinned rustfmt, runs ESLint and the source contracts, and lints a changed workflow. A push starts nothing.

`make github-push` stages everything with `git add -A`, folds anything uncommitted into a single commit, and pushes. Commit each logical change yourself first and keep `.gitignore` current. Secrets, signing material, speech models, `.support` backups, and audio never belong in the repository.

## Skills

Each skill has one copy, in `.agents/skills/<name>/SKILL.md`, where Codex finds it. Every entry in `.claude/skills/` is a relative symlink to that copy, so Claude Code loads the same file. Clients choose a skill by its description. An agent without skill support reads the `SKILL.md` whose description matches the task. When a task crosses areas, read every skill whose area it touches, not only the one a client chose.

A new skill goes in `.agents/skills/` with only the Agent Skills frontmatter fields, linked with `ln -s ../../.agents/skills/<name> .claude/skills/<name>`. Never copy a skill into `.claude/skills/`; `scripts/check-project.mjs` rejects copies and client-specific fields. A Windows checkout needs Git symlinks enabled, or Claude Code finds no skills.

`tauri-desktop`, `vue-frontend`, and `apple-design` adapt `engineering-desktop-app-engineer`, `engineering-frontend-developer`, and `design-apple` from the Agents catalog to this codebase. Catalog pages and Apple's guidelines are read on demand and not copied into this repository.
