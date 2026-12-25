# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- SoluxHub installs and updates Support on macOS, Windows, and Linux. Support has no updater of its own. Without SoluxHub, download the new version from the release page.
- Support is available for Windows and Linux on ARM.
- The interface uses the preferred language of the operating system and falls back to English. A language chosen in Settings wins, applies at once, and stays after a restart. Automatic returns to the system language. A language saved by an earlier version, also English, counts as chosen.
- Arabic, with a complete right-to-left interface.
- The menu bar and the microphone request on macOS are translated.
- The macOS menu bar has Settings (⌘,), New note (⌘N), Import text, and Search (⌘K). Ctrl/Cmd + , opens Settings on every system.

### Changed

- Release files have new names, such as `Support-<version>-macos-aarch64.dmg` and `Support-<version>-windows-x64.exe`, and every file and `SHA256SUMS` has a Sigstore bundle.
- Linux has one format, the AppImage. It contains the libraries it needs and works without libfuse2. The `.deb` and `.rpm` packages are gone.
- Windows has one installer. It needs no administrator rights and installs for the current user. The `.msi` is gone: if you installed it, uninstall that version first. Your notes and settings stay.
- The Mac app is signed with a Developer ID and notarized when the credentials are set, with an Apple ID or an App Store Connect API key. Without a certificate it is signed without a name.
- A new look for the whole interface, in light and dark: a floating sidebar with the search, quieter surfaces, and one accent color that marks only the main action, a recording, and the selection.
- The recorder floats above every page and shows a live waveform and the elapsed time. Without a speech model, only Overview and Dictation offer the setup.
- Settings has five parts: General, Dictation, AI, Telephony, and Backup. Save and Discard stay at the top, and unsaved edits stay when you open another part.
- Overview shows notes, open reviews, and pending handoffs as links. The word count is gone.
- `support --version` prints the version.
- The copyright notice reads `Copyright (c) DevSolux (www.devsolux.com)` in the license, the installers, and the macOS About panel.
- Installers include the full MIT License text as `LICENSE` in the application's resource folder.
- Updated to Tauri 2.13.1, vue-i18n 11.5.3, and current releases of the other dependencies. These include upstream fixes for tray and window-focus deadlocks and a security fix in the translation fallback chain.

### Fixed

- A filter or a search without a match in Intakes no longer says that there are no intakes.
- In a very narrow or enlarged window, screen readers still get the names of the navigation buttons.
- German, Turkish, and Spanish address you informally everywhere. Some telephony messages were formal.
- Numbers, sizes, plurals, and dates follow the interface language. Form messages no longer appear in the language of the system.
- A damaged language setting no longer keeps the workspace from opening.
- Published builds no longer contain speech recognition code for only the processor of the build machine, which could crash on an older computer.
- On Linux, the window belongs to the entry of Support in the application menu.
- Discarding a recording no longer shows a failure message.
- A recording that never starts leaves no blank note behind, and does not mark an existing note as missing speech.
- A full workspace, an unsupported document, a failed export, a failed SMTP test, an unsupported microphone format, and a failed transcription each explain what to do next instead of showing a general message.
- Notes imported from files with Windows line endings accept quotations that span several lines.
- A title generated from the first line of a note no longer cuts an emoji in half.
- Text fields stop at the limit the application accepts. Cyrillic, Turkish, and accented text could pass the field and then be rejected on save.
- Library search finds Japanese and Korean words inside a sentence, not only words set apart by spaces.
- A phone greeting can contain line breaks.
- Changing the SMTP account deletes the password of the previous account from the credential store.

## [1.0.0] - 2026-12-11

Initial release.

### Added

- On-device dictation with an imported Whisper GGML model, a persistent capture bar, autosave, a focus mode, 44 speech-language identifiers, and a multilingual mode. Audio stays in bounded memory and is never written to a file.
- Notes with locale-aware search, pins, archives, and UTF-8 `.txt` and `.md` import and export.
- A knowledge library for plain text and Markdown reference documents, private by default and deduplicated by content hash, with lexical search over a memory-only SQLite FTS5 index.
- Intakes created from saved notes, with request categories, exact source quotations, factual summaries, and an evidence review.
- SMTP handoffs to departments over TLS or STARTTLS after explicit approval, sent from a durable native outbox. An ambiguous result becomes **Delivery unknown** instead of an automatic retry.
- Optional AI summarize, improve, and translate through OpenAI, Anthropic, or OpenRouter with your own credential. Each run needs approval of the provider, model, and source revision, and results stay separate from the original text.
- SIP trunk and phone number settings with signaling checks and direct-inbound diagnostics. Voice calls are blocked.
- AES-GCM encryption of sensitive text before it reaches SQLite, credentials kept only in the operating system credential store, and passphrase-protected `.support` backups using Argon2id.
- Light, dark, and system appearance, and seven interface languages: English, German, Turkish, Spanish, French, Ukrainian, and Russian.
- Local quality gates (`make verify`, `make ci`, `make ci-linux`), pre-commit and pre-push Git hooks, secret and advisory scans, and a weekly audit job on macOS.
- A release workflow that builds macOS, Windows, and Linux installers, signs them natively or with cosign, and drafts a GitHub release for review.

[Unreleased]: https://github.com/devsolux/support/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/devsolux/support/releases/tag/v1.0.0
