# Support

**Version 1.0.0 · Private desktop workspace**

Support brings local dictation, notes, reference documents, and reviewed text handoffs into one desktop application. It opens directly to your workspace. There is no Support account, login, registration, licensing service, application API server, or Node sidecar. Rust owns storage and workers; Vue provides the interface.

## Desktop experience

The overview shows your actual notes, word counts, review workload, delivery queue, and speech setup. Dictation has a persistent capture bar, an editable transcript, autosave, optional AI tools, and a focus mode. The library includes locale-aware search, pins, archives, and text import/export. Use **Ctrl/Cmd + K** to navigate or find a note, **Ctrl/Cmd + N** for a new note, and **Ctrl/Cmd + Shift + Space** to toggle dictation when the global shortcut is available.

Light, dark, and system appearance are supported. All seven interface dictionaries are bundled locally: English, German, Turkish, Spanish, French, Ukrainian, and Russian. Interface language and speech language are independent. Icons are local SVG paths and the interface uses system fonts; no CDN is required.

Opening Settings does not require a save before leaving. If you edit settings or a connection, navigation and Quit offer Cancel or Discard changes; cancel keeps the draft, and discard continues to the requested destination. Active save operations must finish first. Discarding a SIP draft cancels its check before leaving, and a failed cancellation keeps the draft available. Save acknowledges the saved values immediately, while subsequent edits show Unsaved changes again.

## First launch

Open **Settings** and import a trusted Whisper GGML `.bin` speech model. Choose the model, microphone, and speech language, then save. Model weights are not included or downloaded automatically. English-only models require English; unsupported language combinations fail explicitly. The language selector preserves 44 language identifiers and a separate multilingual mode, but an identifier is not a claim of verified recognition quality for every model.

You can write or import UTF-8 `.txt` and `.md` notes without a speech model. Dictation processes audio in bounded memory buffers and progressively commits text. Audio is not written to a recording file. Closing to the tray keeps native work running; explicitly quitting requires active operations to finish or be cancelled.

## Optional AI

Cloud text processing is disabled by default. Configure OpenAI, Anthropic, or OpenRouter in Settings with your own provider credential and an exact model identifier. Requests use the Rust `ai` crate, pinned to `0.11.1`. Summarize, improve, and translate each require explicit approval of the current provider, model, and source-note revision. AI results remain separate from original text and need human review. There is no automatic cloud fallback and no local text-generation model in this package.

Credentials use the operating system credential store. They are not stored in browser persistence, note exports, or portable backups. Support opens that store only when it needs it: a new workspace starts without it, the encryption key is created on your first save, and later starts read only that key to decrypt what you saved. If the store is locked, a save reports the error and your saved data stays closed; Support never falls back to unencrypted storage. Provider charges and remote retention policies remain separate from local Support behavior.

## Reviewed intakes and SMTP handoffs

Create an intake from a saved note, choose one or more request categories, supply exact source quotations and factual summaries, and complete the evidence review. These are **operator-created text intakes**, not automatically answered telephone calls. Category and summary fields are entered and reviewed by the operator.

In **Handoffs → Connections**, configure TLS or mandatory STARTTLS SMTP, save its credential separately, and configure departments with priorities, category matches, multiple To/CC recipients, and an optional review fallback. The connection test sends no email. The handoff approval dialog displays the exact departments, recipients, summaries, and source quotations before enqueueing.

Rust validates the approved report and configuration revisions. It commits outbox operations and the queued intake atomically, then sends from a native worker. Each recipient has its own durable operation and envelope. Submission succeeds only after the SMTP transport reports success for the message, not merely recipient acceptance. Network ambiguity becomes **Delivery unknown** rather than an automatic retry. Known transient SMTP rejection has bounded backoff; failed, held, or uncertain work stays visible. Explicit retries require acknowledgement of possible duplication. Changing an account or removing an authorized destination holds affected pending operations instead of silently rewriting them.

The three public intake states are `open`, `in_progress`, and `resolved`. Unreviewed evidence or an unresolved failed/uncertain handoff keeps an intake open. Resolved means reviewed intake and required SMTP submission completed; it does not mean a booking, payment, order, callback, or customer business issue was completed. SMTP submission is not proof of inbox delivery or reading.

## Knowledge and privacy

Knowledge import accepts bounded UTF-8 plain text and Markdown as text, without executing document content. Imports are private by default, content-hashed, and deduplicated by hash and language. Caller-safe scope requires explicit approval. Search filters the selected scope before indexing and uses a transient, memory-only SQLite FTS5 index. This is lexical reference search, not embedding-based RAG or automatic generation from documents.

Sensitive note bodies, titles, settings, intake text, knowledge text, and delivery payloads are AES-GCM-encrypted before SQLite writes. Record identifiers, timestamps, revision metadata, and model metadata are not all encrypted. This is payload encryption, not SQLCipher or whole-file encryption. A locked credential store fails closed; there is no plaintext fallback. Operating-system paging, hibernation, crash dumps, and external provider retention are outside an application-buffer guarantee. Use appropriate OS disk encryption and workstation controls.

Settings includes passphrase-protected `.support` backup export/restore with Argon2id and AES-GCM. Use at least twelve characters and keep the passphrase separately. Backups include notes, reference text, intakes, routing configuration, and delivery records, but not credentials, model weights, or application preferences. Restore is additive: existing identities are preserved, imported intakes require review, and non-submitted imported deliveries are held. Imported connections/routes are not automatically enabled. A new machine uses its own OS credential store. Plain `.txt` exports are deliberately unencrypted and require a separate warning/approval.

Deletion is explicit. An intake with an outstanding handoff cannot be deleted until the handoff is submitted or explicitly cancelled. Deleting a source note does not erase its snapshotted intake or previous exports/backups. Automated retention schedules are not implemented.

Current bounded capacities are 1,000 notes, 1,000 intakes, 1,000 delivery records, and 100 knowledge documents. Text imports are limited to 200,000 UTF-8 bytes each; AI input is limited to 48,000 bytes. Review history is bounded to 200 entries per intake. Dictation sessions are bounded to ten minutes. These are safety limits, not performance qualification results.

## Development

Use Node **24 or newer**, pnpm **12.29.0**, and Rust **1.100.1**. The Node version files pin **24.24.0**; `package.json` and the install check accept any Node 24 or newer. `make doctor` checks the supported Node range and exact pnpm/Rust versions. Node is a development tool, not a shipped sidecar. Install Node from [nodejs.org](https://nodejs.org/en/download), then install pnpm explicitly (Corepack is optional):

```sh
npm install --global pnpm@12.29.0
rustup toolchain install 1.100.1 --profile minimal --component rustfmt --component clippy
```

Put the selected Node executable first on `PATH`. Make commands use the pinned rustup toolchain even when a separately installed Homebrew Cargo comes first, and `make doctor` reports the active versions. Direct `cargo` commands still follow `PATH`. The application keeps its 1.0.0 version and `com.support.desktop` data identity.

Install the [Tauri native prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform:

- **macOS 13+**: Xcode command-line tools (`xcode-select --install`), CMake (`brew install cmake`), Clang/libclang from Xcode, and GNU Make (the system `make` works). Start from a logged-in desktop with the login keychain unlocked.
- **Ubuntu 24.04 / Debian**: GNU Make, build-essential, cmake, clang, libclang-dev, pkg-config, libwebkit2gtk-4.1-dev, libgtk-3-dev, librsvg2-dev, libayatana-appindicator3-dev, libasound2-dev, libdbus-1-dev, libssl-dev, and patchelf. Desktop execution needs X11/Wayland plus an unlocked Secret Service such as GNOME Keyring on the session D-Bus. A missing keychain blocks encrypted storage; there is no plaintext fallback.
- **Native Windows**: Visual Studio Build Tools with Desktop development with C++, a Windows SDK, Rust's MSVC toolchain, CMake, LLVM with libclang, WebView2, Git for Windows, and GNU Make on `PATH`. Set `LIBCLANG_PATH` to the LLVM `bin` directory containing `libclang.dll`. Start an **x64 Native Tools Command Prompt**, then launch Git Bash from that prompt so it inherits MSVC's environment. Run Make there with Git's `sh.exe`. WSL produces Linux binaries and does not qualify the Windows workflow. This shell/MSVC combination still needs qualification on a Windows workstation.

After prerequisites, the shortest startup is:

```sh
make doctor
make dev
```

`make dev` installs JavaScript dependencies with the frozen pnpm lock when needed, then runs `pnpm desktop:dev` → `tauri dev -- --locked`. Tauri starts `pnpm dev` itself at `http://localhost:1420`; the actual Rust application and native WebView open in the same session. Vue updates hot reload and Rust changes rebuild/restart. Ctrl+C stops the runner and its child processes. Port 1420 must be free; Support never kills its owner or changes ports automatically. Repeat launches reuse unchanged prepared dependencies without a registry install.

`make setup` performs a frozen JavaScript install and a locked Cargo fetch. Both real resolver lockfiles are included; normal commands never generate or update them. `make dependency-candidates` re-resolves both in a scratch copy and writes the results to the ignored `dependency-candidates/` folder for review, leaving the reviewed locks untouched. Upgrades follow `.claude/skills/dependency-and-runtime-standards/SKILL.md`: caret ranges in `package.json`, major or minor requirements in `Cargo.toml`, and the existing `=` and `~` constraints kept. Commit the reviewed source and locks together when placing this distribution under version control. pnpm settings live in `pnpm-workspace.yaml`, including strict engine checks and a dependency check before every script. No dependency needs a build script. The pnpm 12 lockfile includes both the package-manager environment and project dependencies. See the [pnpm configuration](https://pnpm.io/package_json) and [lockfile format](https://pnpm.io/lockfile) documentation. Current native frontend binaries arrive as platform-specific optional packages.

`make dev-web` (or `pnpm dev`) is a frontend-only preview and explicitly explains that native features require the desktop application. It has no fake backend or browser persistence. `pnpm dev` must remain frontend-only because Tauri calls it as its development hook.

For deterministic validation, install the browser test runner once:

```sh
pnpm exec playwright install chromium
# On Linux, install its system prerequisites too:
# pnpm exec playwright install --with-deps chromium
make verify
```

`make help` lists every target without requiring Node or installed dependencies. `make check` runs source contracts, real lock-manifest validation, Vue type-checking, and locked native compilation. `make lint` runs ESLint and Clippy with warnings as errors. `make format` / `make format-check` apply/check Prettier and rustfmt. `make test` runs domain/Make orchestration tests and native tests; `make test-ui` runs component tests plus Chromium interactions. `make verify` runs these gates in order and then the production build; missing browsers or failing gates are errors. Component/browser tests use explicit synthetic IPC adapters confined to tests. Native SMTP tests use a loopback-only synthetic peer and never contact a real mail server.

`make ci` runs `make verify` and then fails if any gate rewrote a manifest or lock. `make ci-linux` runs the same gate in an Ubuntu 24.04 container through Docker with the pinned Node, pnpm, Rust, and Playwright versions. It copies the source tree into the container and keeps the Cargo, pnpm, and build caches in named Docker volumes (`support-ci-*`). On Apple Silicon it runs natively as `linux/arm64`; `make ci-linux LINUX_PLATFORM=linux/amd64` emulates x86_64 and is much slower. Windows and Intel macOS still need a native workstation.

`make hooks` installs the Git hooks in `.pre-commit-config.yaml` and needs pre-commit, gitleaks, and trivy (`brew install pre-commit gitleaks trivy`). Before a commit, the hooks scan staged changes for secrets, apply Prettier and the pinned rustfmt, and run ESLint and the source contracts. Before a push, they run every `make ci` gate except the release build, then `make security`. The push hook checks the working tree rather than the pushed commits, and Playwright needs port 1420 free.

`make build` builds the production frontend and native executable without bundling or signing. `make package` creates platform bundles with locked resolution, without publishing. On macOS, expected outputs are `dist/`, `src-tauri/target/release/support`, and `src-tauri/target/release/bundle/` (application and DMG). Local bundles are not signed; signing and notarization happen only in the release workflow, and installation testing remains a separate gate. `make clean` removes only generated build/test directories, preserving locks, models, backups, and workspace data. Make serializes these tasks even with `-j`.

To select an isolated synthetic workspace for a debug smoke test, use the compile-time `isolated-workspace` feature:

```sh
pnpm tauri dev --features isolated-workspace -- --locked
```

This uses the OS temporary directory's `support-isolated-workspace` subdirectory and a separate OS keychain service. It is ignored in release builds. There is no runtime environment override. Use the same feature across restarts; never use production carrier credentials or business recipient addresses in smoke tests.

Security scans are separate from the deterministic gates, because their results depend on advisory databases that change daily:

```sh
make security   # gitleaks over every commit, Trivy for fixable HIGH/CRITICAL advisories, workflow lint
make audit      # make security, then Trivy, pnpm audit, and cargo audit at every severity
```

`make security` fails on any secret and on fixable HIGH or CRITICAL advisories in shipped dependencies; Trivy skips pnpm development dependencies. `make audit` also covers development tooling, unfixed advisories, and RustSec warnings, and fails when pnpm audit or cargo audit reports a vulnerability. Install the scanners with `brew install gitleaks trivy actionlint zizmor` and `cargo install cargo-audit --locked`; `make doctor` lists any that are missing.

`make audit-schedule` installs a launchd agent (`~/Library/LaunchAgents/com.support.desktop.audit.plist`) that runs `make audit` every Monday at 09:00 with the `PATH` of the shell that installed it, and appends the output to `~/Library/Logs/support-audit.log`. A missed run starts when the Mac wakes. `make audit-unschedule` removes it.

Only releases run on GitHub. The local gates above replace hosted CI, and `make check` rejects a workflow that runs on anything other than a `v*` tag push or a manual dispatch. Windows and Intel macOS builds have no local gate and need their own hardware.

## Releases

Pushing a `v*` tag runs `.github/workflows/release.yml`. The tag must match the `package.json` version and point to a commit on `main`. The workflow builds on `ubuntu-24.04`, `windows-2025`, `macos-26-intel`, and `macos-26` with the pinned Node, pnpm, and Rust versions and the reviewed locks, and without caches. It then drafts a GitHub release with the installers, any cosign bundles, and `SHA256SUMS`. A person reviews and publishes the draft, and the workflow refuses to change a published release. A manual dispatch from a `v*` tag repeats that release. From a branch it builds and signs without drafting, but only if the `release` environment admits that branch. Linux builds on Ubuntu 24.04 on purpose, so the packages also run on systems with an older glibc.

Signing secrets belong in the `release` environment (**Settings → Environments**). Restrict that environment to `v*` tags so that no branch can read them. Each platform signs natively when its full set of secrets is present, falls back to cosign when none of it is, and fails on a partial set:

| Platform | Secrets for native signing                                                                                                                                                                                                                                                    | Without them                         |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| macOS    | `APPLE_CERTIFICATE` (base64 `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, and for notarization either `APPLE_ID`, `APPLE_PASSWORD` (app-specific), `APPLE_TEAM_ID` or `APPLE_API_ISSUER`, `APPLE_API_KEY`, `APPLE_API_KEY_P8` (the text of the `.p8` file) | Ad-hoc signed, not notarized, cosign |
| Windows  | `WINDOWS_CERTIFICATE` (base64 `.pfx`) and `WINDOWS_CERTIFICATE_PASSWORD`. The variable `WINDOWS_TIMESTAMP_URL` overrides the DigiCert timestamp server                                                                                                                        | Not signed, cosign                   |
| Linux    | None                                                                                                                                                                                                                                                                          | Always cosign                        |

Cosign signs keylessly: a short-lived Sigstore certificate binds each file to this workflow and tag. The certificate, including the repository name, workflow path, and tag, is recorded in the public Rekor transparency log, even for a private repository. Verify a download with:

```sh
cosign verify-blob Support_1.0.0_amd64.deb --bundle Support_1.0.0_amd64.deb.sigstore.json \
  --certificate-identity https://github.com/devsolux/support/.github/workflows/release.yml@refs/tags/v1.0.0 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

A cosign signature shows where a file came from, but Gatekeeper and SmartScreen still warn about a bundle without platform signing. The Windows step imports a certificate exported with its private key. A certificate kept on a hardware token or in a cloud signing service needs a Tauri `signCommand` instead.

## Telephony implementation status

Settings now contains **Telephony → SIP trunks / Phone numbers / Diagnostics**. Rust owns candidates, connection checks, receipts, the encrypted settings record, keychain secret references, and the process-level signaling supervisor. Registration tests require explicit approval because they can change carrier delivery. Do not test a production account without planning that change. Disable a saved connection before checking account or listen-address edits; continuous in-place handover for edits is not yet implemented.

A candidate must pass native structural validation and a real signaling check before Save becomes available. REGISTER uses the published `rsipstack 0.8.13` implementation, checks the exact Contact and positive expiration, and retains the checked transport on successful save. Newly entered credentials remain in native memory during checks. A keychain/SQLite journal supports recovery of staged secrets; failed checks cannot persist a trunk. Receipts expire after 90 seconds and are invalidated by telephony revisions or cancellation. Save retry idempotency is bounded to the retained native receipt; restart invalidates receipts.

**`rsipstack 0.8` has no runtime backend without default features.** The manifest disables default features and enables `platform-tokio` (the UDP/TCP/TLS transports), `rustls`, and `srv_lookup`; WebSocket support is not compiled in. Normal native build/dev/package commands need no extra feature flags. Support accepts only UDP/TCP/TLS configuration and creates no WebSocket listener; a native regression test checks that WebSocket configuration is rejected. Startup installs `aws-lc-rs` as the process-wide rustls provider so connections that rsipstack redials itself can build a TLS client configuration, even if a dependency later enables a second provider. It offers hybrid post-quantum key exchange (`X25519MLKEM768`) first. SMTP uses the same provider through lettre's `rustls` and `aws-lc-rs` features, with the `webpki-roots` trust store.

Profiles identify Easybell SIP Trunk, sipgate trunking, Placetel SIP-Trunking, NFON Nconnect Voice, and Twilio Elastic SIP Trunking Origination. Officially reviewed signaling transports are enabled for the first three and Twilio; NFON remains unavailable pending exact product/network documentation. No profile is carrier-certified. Operator-provided registrar, port, advertised address and explicit trusted IPs are required. TLS registration uses configured CA certificates and validates the configured hostname. Direct-inbound diagnostics arm an isolated 90-second listener and require an INVITE to the designated E.164 number from a trusted source. They reject the call and do not save caller content. No automatic router, firewall or provisioning changes occur.

**Voice calls remain blocked.** There is no qualified RTP/RTCP/SRTP pipeline, local telephone return-audio/TTS, call STT/intake integration, or operational number activation yet. A signaling result is labelled Connection checked, never Ready for calls. Live carrier tests, seamless reconfiguration, full network-change supervision, trusted business called-number extraction, number ranges, and the complete inbound media workflow remain outstanding. The SIP library uses internal unbounded queues; hostile-load qualification and bounded transport ingress remain additional release gates.

Numbers use `phonenumber 0.3.10+9.0.33` (Apache-2.0, bundled libphonenumber metadata 9.0.33), with whole-input checks and explicit country codes for national input. Canonical E.164 strings and separate extensions preserve significant zeros. Metadata validity is not ownership or routing evidence. Numbers can be saved disabled only against a previously checked saved connection. Canonical-number uniqueness spans all trunks, including disabled assignments; no implicit failover is modeled. Routing-affecting edits clear route evidence. Telephony settings and credentials are not included in the existing portable backup format.

Number imports accept a JSON array of at most 100 rows / 256,000 UTF-8 bytes, with preview, all-or-nothing validation and bounded request-id retries. Each row uses this schema (create a distinct UUID per row):

```json
[
  {
    "id": "ba1b3501-4db0-4aad-b46e-1dcb615f6fe8",
    "input": "+1 (202) 555-0123",
    "region": "US",
    "extension": "001",
    "trunk_id": "UUID of a saved checked connection",
    "provider_id": "",
    "label": "Synthetic example",
    "timezone": "America/New_York",
    "speech_language": "en",
    "report_language": "de",
    "greeting": "Hello. Please describe your request.",
    "enabled": false
  }
]
```

All configuration is entered through the desktop. Vite has `envDir: false` and an empty `envPrefix`; `.env` and process-supplied `VITE_`, `SIP_`, and `SUPPORT_` values cannot supply application settings. Node/Rust pins, OS paths and build-tool variables remain development concerns.

`make test-sip` runs the native telephony tests; `make test` excludes that group, and `make verify` runs both without counting the same tests twice. The tests use local synthetic SIP peers and isolated encrypted in-memory storage; they require loopback networking, not carrier credentials. Frontend component tests use test-only IPC adapters.

## Product boundary

The package does not contain a completed automated inbound-call dialogue, a CRM adapter, embedding-based RAG, executable or fetched voice skills, model training, an updater service, or installer-signing credentials. No outgoing-call or autonomous business-transaction capability is exposed.

Production release remains blocked by the complete voice/media workflow, real carrier interoperability, cross-platform native smoke tests, security/load qualification, and signing and notarization credentials in the release environment. This is an implementation in progress, not a certified telephony release.
