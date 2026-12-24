# Support

**Private desktop workspace for dictation, notes, reference documents, and reviewed text handoffs.**

Version 1.0.0 · macOS, Windows, and Linux · Tauri 2, Rust, and Vue 3

Support runs entirely on your computer. There is no Support account, sign-in, licensing service, application server, or Node sidecar. Rust owns storage and background work, and Vue renders the interface in the system WebView.

> [!NOTE]
> Dictation, notes, reference search, intakes, and SMTP handoffs are implemented and covered by automated tests. Telephony is limited to SIP signaling checks, and voice calls are blocked. Release builds are not yet signed with platform certificates, and cross-platform native smoke tests and security and load qualification are still outstanding. See [Limitations](#limitations).

## Contents

- [Features](#features)
- [Privacy and security](#privacy-and-security)
- [Installation](#installation)
- [First launch](#first-launch)
- [Building from source](#building-from-source)
- [Quality gates](#quality-gates)
- [Releases](#releases)
- [Telephony](#telephony)
- [Limitations](#limitations)
- [License](#license)

## Features

### Dictation

- On-device speech recognition with a Whisper GGML `.bin` model that you import. Model weights are never bundled or downloaded automatically.
- A persistent capture bar, an editable transcript, autosave, and a focus mode.
- 44 speech-language identifiers and a separate multilingual mode. English-only models require English, and unsupported combinations fail explicitly. An identifier is not a claim of verified recognition quality for every model.
- Audio stays in bounded memory buffers and is never written to a file. Text is committed progressively.

### Notes and library

- Locale-aware search, pins, archives, and UTF-8 `.txt` and `.md` import and export.
- Notes work without a speech model.

### Knowledge

- Imports bounded UTF-8 plain text and Markdown as text, without executing document content.
- Imports are private by default, content-hashed, and deduplicated by hash and language. Caller-safe scope requires explicit approval.
- Search filters the selected scope first, then queries a transient, memory-only SQLite FTS5 index. This is lexical reference search, not embedding-based retrieval or automatic generation from documents.

### Intakes and SMTP handoffs

- Intakes are created by an operator from a saved note, with request categories, exact source quotations, factual summaries, and an evidence review. They are not automatically answered telephone calls.
- **Handoffs → Connections** configures SMTP over TLS or mandatory STARTTLS, with its credential saved separately, and departments with priorities, category matches, To and CC recipients, and an optional review fallback. The connection test sends no email.
- Before anything is queued, the approval dialog shows the exact departments, recipients, summaries, and source quotations.
- Rust validates the approved report and configuration revisions, commits the outbox operations and the queued intake atomically, and sends from a native worker with one durable operation per recipient. A submission counts only after the SMTP transport reports success for the message, not merely recipient acceptance.
- Network ambiguity becomes **Delivery unknown**, never an automatic retry. Known transient rejections have bounded backoff, and an explicit retry requires acknowledging possible duplication. Changing an account or removing an authorized destination holds the affected operations instead of rewriting them.
- An intake is `open`, `in_progress`, or `resolved`. Unreviewed evidence or an unresolved failed or uncertain handoff keeps it open. Resolved means the intake was reviewed and its SMTP submission completed. It does not mean that a booking, payment, order, callback, or customer issue was completed, and SMTP submission is not proof of delivery or reading.

### Optional AI

- Cloud text processing is off by default. Configure OpenAI, Anthropic, or OpenRouter with your own credential and an exact model identifier. Requests use the Rust `ai` crate, pinned to 0.11.1.
- Summarize, improve, and translate each require explicit approval of the current provider, model, and source-note revision. Results stay separate from the original text and need human review.
- There is no automatic cloud fallback and no local text-generation model. Provider charges and retention policies are separate from Support.

### Interface

- Light, dark, and system appearance.
- Seven bundled interface languages: English, German, Turkish, Spanish, French, Ukrainian, and Russian. Interface language and speech language are independent.
- Local SVG icons and system fonts. Nothing loads from a CDN.
- Leaving edited settings or a connection, or quitting, offers **Cancel** or **Discard changes**. Active saves finish first, and discarding a SIP draft cancels its check before leaving.

| Shortcut                     | Action                                                         |
| ---------------------------- | -------------------------------------------------------------- |
| **Ctrl/Cmd + K**             | Navigate or find a note                                        |
| **Ctrl/Cmd + N**             | Create a note                                                  |
| **Ctrl/Cmd + Shift + Space** | Start or stop dictation, when the global shortcut is available |

## Privacy and security

- **Encryption.** Note bodies and titles, settings, intake text, knowledge text, and delivery payloads are encrypted with AES-GCM before they reach SQLite. Record identifiers, timestamps, revision metadata, and model metadata are not all encrypted. This is payload encryption, not SQLCipher or whole-file encryption.
- **Credentials.** Provider, SMTP, and SIP credentials live only in the operating system credential store, never in browser storage, exports, or backups. Support opens the store only when it needs it: a new workspace starts without it, the data key is created on the first save, and later starts read only that key. A locked store fails closed, with no plaintext fallback.
- **Backups.** Passphrase-protected `.support` backups use Argon2id and AES-GCM. Use at least twelve characters and keep the passphrase separately. Backups contain notes, reference text, intakes, routing configuration, and delivery records, but not credentials, model weights, application preferences, or telephony settings. Restore is additive: existing identities are kept, imported intakes need review, non-submitted deliveries are held, and imported connections and routes stay disabled. A new machine uses its own credential store. Plain `.txt` exports are unencrypted and need a separate approval.
- **Deletion.** Deletion is always explicit. An intake with an outstanding handoff cannot be deleted until the handoff is submitted or cancelled. Deleting a note does not erase its intakes or earlier exports and backups. There are no automatic retention schedules.
- **Configuration.** Every setting is entered in the desktop app. Vite has `envDir: false` and an empty `envPrefix`, so `.env` files and `VITE_`, `SIP_`, or `SUPPORT_` variables cannot supply application settings.
- **Beyond the application.** Operating system paging, hibernation, crash dumps, and provider retention are outside what an application buffer can guarantee. Use full-disk encryption and standard workstation controls.

Support enforces these safety limits. They are not performance qualification results.

| Resource                         | Limit                        |
| -------------------------------- | ---------------------------- |
| Notes, intakes, delivery records | 1,000 each                   |
| Knowledge documents              | 100                          |
| Text import                      | 200,000 UTF-8 bytes per file |
| AI input                         | 48,000 bytes                 |
| Review history                   | 200 entries per intake       |
| Dictation session                | 10 minutes                   |

## Installation

On a Mac with Apple silicon, install Support with SoluxHub, the DevSolux launcher, which also installs its updates. Support has no updater of its own. On every other system, or without SoluxHub, download the installer from the [GitHub release](https://github.com/devsolux/support/releases), and do the same for a new version.

| Platform                                   | Installers                  | Requirements                                                                                      |
| ------------------------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------- |
| macOS 13 or later, Apple silicon and Intel | `.dmg`                      | An unlocked login keychain                                                                        |
| Windows 10 or 11, x64                      | `.msi`, setup `.exe`        | WebView2, which the installer adds if it is missing                                               |
| Linux x86_64                               | `.deb`, `.rpm`, `.AppImage` | glibc 2.39 or newer (Ubuntu 24.04 or later), and an unlocked Secret Service such as GNOME Keyring |

Each release also has `Support-<version>-macos-arm64.app.tar.gz` and `Support-<version>-macos-x64.app.tar.gz`, the packages that SoluxHub installs, a `SHA256SUMS` file, and a Sigstore bundle for every file.

Until platform signing is configured for a release:

- macOS builds are ad-hoc signed and not notarized. After copying Support to Applications, clear the quarantine flag with `xattr -d com.apple.quarantine /Applications/Support.app`.
- Windows SmartScreen warns about the unsigned installer.
- Check every download against `SHA256SUMS` and its cosign bundle, as described in [Verifying a download](#verifying-a-download).

## First launch

1. Open **Settings** and import a trusted Whisper GGML `.bin` speech model.
2. Choose the model, microphone, and speech language, then save.
3. Start dictation from the capture bar or with **Ctrl/Cmd + Shift + Space**.

Closing the window keeps Support in the tray with its native work running. Quitting waits for active operations to finish or be cancelled.

## Building from source

### Requirements

| Tool     | Version                                                     | Install                                                                                     |
| -------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Node     | 24 or newer; `.node-version` and `.nvmrc` pin 24.24.0       | [nodejs.org](https://nodejs.org/en/download)                                                |
| pnpm     | 12.30.1, from `packageManager`                              | `npm install --global pnpm@12.30.1` (Corepack is optional)                                  |
| Rust     | 1.100.1 with rustfmt and Clippy, from `rust-toolchain.toml` | `rustup toolchain install 1.100.1 --profile minimal --component rustfmt --component clippy` |
| GNU Make | Any recent version                                          | Included with the platform tools below                                                      |

Node is a development tool only; Support ships no Node runtime. Put the selected Node first on `PATH`. Make commands use the pinned rustup toolchain even when another Cargo, such as Homebrew's, comes first, while direct `cargo` commands follow `PATH`. `make doctor` reports the active versions.

Install the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform:

- **macOS 13 or later.** Xcode command-line tools (`xcode-select --install`), CMake (`brew install cmake`), and Clang with libclang from Xcode. Work from a logged-in desktop session with the login keychain unlocked.
- **Ubuntu 24.04 or Debian.** `build-essential`, `cmake`, `clang`, `libclang-dev`, `pkg-config`, `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `librsvg2-dev`, `libayatana-appindicator3-dev`, `libasound2-dev`, `libdbus-1-dev`, `libssl-dev`, and `patchelf`. Running the app needs X11 or Wayland and an unlocked Secret Service on the session D-Bus.
- **Windows.** Visual Studio Build Tools with Desktop development with C++, a Windows SDK, Rust's MSVC toolchain, CMake, LLVM with libclang, WebView2, Git for Windows, and GNU Make on `PATH`. Set `LIBCLANG_PATH` to the LLVM `bin` directory that contains `libclang.dll`. Open an **x64 Native Tools Command Prompt**, start Git Bash from it so that it inherits the MSVC environment, and run Make there with Git's `sh.exe`. WSL produces Linux binaries and does not cover Windows. This setup still needs qualification on a Windows workstation.

### Quick start

```sh
make doctor
make dev
```

`make dev` installs JavaScript dependencies from the frozen pnpm lock when needed and runs `tauri dev -- --locked`. Tauri starts the Vite server at `http://localhost:1420` and opens the native application. Vue changes reload in place, and Rust changes rebuild and restart the app. **Ctrl+C** stops the runner and its child processes. Port 1420 must be free: Support never stops another process or changes ports on its own.

`make dev-web` (or `pnpm dev`) previews the frontend alone and explains that native features need the desktop app. It has no mock backend and no browser persistence. `pnpm dev` stays frontend-only because Tauri calls it as its development hook.

For a smoke test against an isolated synthetic workspace, build with the `isolated-workspace` feature:

```sh
pnpm tauri dev --features isolated-workspace -- --locked
```

It uses the `support-isolated-workspace` folder in the system temporary directory and a separate keychain service, and it is ignored in release builds. Keep the feature across restarts, and never use production carrier credentials or business recipient addresses in smoke tests.

### Make targets

`make help` lists every target without needing Node or installed dependencies. Make runs these tasks one at a time, even with `-j`.

| Target                              | Purpose                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ |
| `make doctor`                       | Diagnose tools and native prerequisites (read only)                                              |
| `make setup`                        | Frozen JavaScript install and locked Cargo fetch                                                 |
| `make dev` / `make dev-web`         | Desktop app with hot reload / frontend preview only                                              |
| `make check`                        | Source contracts, lock and manifest validation, Vue types, and locked native compilation         |
| `make lint`                         | ESLint and Clippy, with warnings as errors                                                       |
| `make format` / `make format-check` | Apply or check Prettier and rustfmt                                                              |
| `make test`                         | Domain and task-runner tests, and native tests other than telephony                              |
| `make test-sip`                     | Native telephony tests against local synthetic SIP peers                                         |
| `make test-ui`                      | Vitest component tests and Playwright Chromium interactions                                      |
| `make build`                        | Production frontend and native executable, without bundling or signing                           |
| `make package`                      | Platform bundles with locked resolution, never published                                         |
| `make verify` / `make ci`           | Every gate in order, ending with the build; `ci` also fails if a gate rewrote a manifest or lock |
| `make ci-linux`                     | `make ci` in an Ubuntu 24.04 container                                                           |
| `make hooks`                        | Install the pre-commit and pre-push Git hooks                                                    |
| `make security` / `make audit`      | Secret and advisory scans; see [Security scans](#security-scans)                                 |
| `make dependency-candidates`        | Re-resolve both locks in a scratch copy for review                                               |
| `make clean`                        | Remove generated build and test output; locks, models, backups, and app data stay                |
| `make clean-all`                    | `make clean`, plus `node_modules` and the `make ci-linux` Docker image and volumes               |

On macOS, `make build` writes `dist/` and `src-tauri/target/release/support`, and `make package` adds the application and DMG under `src-tauri/target/release/bundle/`. Local bundles are unsigned; signing and notarization happen only in the release workflow.

`make clean-all` leaves shared caches in place: the pnpm store, the Cargo registry, rustup toolchains, and Playwright browsers. It also keeps the Git hooks and the weekly audit job, which `make audit-unschedule` removes.

### Dependencies

`pnpm-lock.yaml` and `src-tauri/Cargo.lock` are reviewed files, and normal commands never regenerate them. `make dependency-candidates` re-resolves both in a scratch copy and writes the results to the ignored `dependency-candidates/` folder, leaving the reviewed locks untouched. Upgrades follow [`.agents/skills/dependency-and-runtime-standards/SKILL.md`](.agents/skills/dependency-and-runtime-standards/SKILL.md): caret ranges in `package.json`, major or minor requirements in `Cargo.toml`, and the existing `=` and `~` constraints kept.

pnpm settings live in `pnpm-workspace.yaml`, including strict engine checks and a dependency check before every script. No dependency needs a build script. The pnpm 12 lockfile records both the package-manager environment and the project dependencies, and native frontend binaries arrive as platform-specific optional packages. See the pnpm [configuration](https://pnpm.io/package_json) and [lockfile format](https://pnpm.io/lockfile) documentation.

Contributor and coding-agent rules live in [AGENTS.md](AGENTS.md).

## Quality gates

Every check runs locally; GitHub runs only releases. Install the browser for Playwright once, then run the full gate:

```sh
pnpm exec playwright install chromium   # on Linux: pnpm exec playwright install --with-deps chromium
make verify
```

- `make verify` runs formatting, checks, lint, all tests, and the production build in order. A missing browser or a failing gate is an error.
- `make ci` runs `make verify`, then fails if any gate rewrote a manifest or lock.
- `make ci-linux` runs `make ci` in an Ubuntu 24.04 Docker container with the pinned Node, pnpm, Rust, and Playwright versions. It works on a copy of the source tree and keeps the Cargo, pnpm, and build caches in `support-ci-*` volumes. On Apple silicon it runs natively as `linux/arm64`; `make ci-linux LINUX_PLATFORM=linux/amd64` emulates x86_64 and is much slower.
- `make hooks` installs the Git hooks from `.pre-commit-config.yaml` and needs pre-commit, gitleaks, and trivy (`brew install pre-commit gitleaks trivy`). Before a commit they scan staged changes for secrets, apply Prettier and rustfmt, and run ESLint and the source contracts. Before a push they run every `make ci` gate except the release build, then `make security`. The push hook checks the working tree, and Playwright needs port 1420 free.

Component and browser tests use synthetic IPC adapters that exist only in `tests/`. SMTP tests use a loopback-only synthetic peer, and SIP tests use local synthetic peers with isolated in-memory storage, so no test contacts a real mail server or carrier. Windows and Intel Macs have no local gate and need their own hardware.

### Security scans

Scan results depend on advisory databases that change daily, so they run separately from the deterministic gates:

```sh
make security   # gitleaks over every commit, Trivy for fixable HIGH and CRITICAL advisories, workflow lint
make audit      # make security, then Trivy, pnpm audit, and cargo audit at every severity
```

`make security` fails on any secret and on fixable HIGH or CRITICAL advisories in shipped dependencies; Trivy skips pnpm development dependencies. `make audit` also covers development tooling, unfixed advisories, and RustSec warnings. Install the scanners with `brew install gitleaks trivy actionlint zizmor` and `cargo install cargo-audit --locked`; `make doctor` lists any that are missing.

`make audit-schedule` installs a launchd agent (`~/Library/LaunchAgents/com.support.desktop.audit.plist`) that runs `make audit` every Monday at 09:00 with the `PATH` of the installing shell and appends the output to `~/Library/Logs/support-audit.log`. A missed run starts when the Mac wakes. `make audit-unschedule` removes it.

## Releases

Pushing a `v*` tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml). The tag must match the `package.json` version and point to a commit on `main`. The workflow builds on `ubuntu-24.04`, `windows-2025`, `macos-26-intel`, and `macos-26` with the pinned Node, pnpm, and Rust versions and the reviewed locks, without caches. It then drafts a GitHub release with the installers, the macOS packages for SoluxHub, `SHA256SUMS`, and a Sigstore bundle for every file. An incomplete set never becomes a draft. A person reviews and publishes the draft, and the workflow never changes a published release. A manual dispatch from a `v*` tag repeats that release; from a branch it builds and signs without drafting, if the `release` environment admits that branch. Linux builds on Ubuntu 24.04 on purpose, which keeps the glibc requirement low.

Cosign signs every file in every run and needs no secret. The signatures of Apple and Windows come on top. Their secrets belong in the `release` environment (**Settings → Environments**), restricted to `v*` tags so that no branch can read them. The first job chooses the signing, and half a set of secrets stops the run there:

| Platform | Secrets                                                                                                                                                   | Signature besides cosign                                          |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| macOS    | `APPLE_CERTIFICATE` (Developer ID Application, base64 `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_PASSWORD` (app-specific), `APPLE_TEAM_ID` | Developer ID with the hardened runtime, notarized, ticket stapled |
| macOS    | Only `APPLE_CERTIFICATE` and `APPLE_CERTIFICATE_PASSWORD`                                                                                                 | Developer ID with the hardened runtime, not notarized             |
| macOS    | No certificate, with or without the Apple ID                                                                                                              | Signed without a name (ad hoc), not notarized                     |
| Windows  | `WINDOWS_CERTIFICATE` (base64 `.pfx`) and `WINDOWS_CERTIFICATE_PASSWORD`. The variable `WINDOWS_TIMESTAMP_URL` overrides the DigiCert timestamp server    | Authenticode                                                      |
| Windows  | None                                                                                                                                                      | None                                                              |
| Linux    | None                                                                                                                                                      | None                                                              |

The signing identity comes from the certificate, which must belong to the team `BJN7MCFNM8`. A certificate that does not import or that names another team fails the run instead of falling back.

The Windows step imports a certificate exported with its private key. A certificate held on a hardware token or in a cloud signing service needs a Tauri `signCommand` instead.

### Verifying a download

Cosign signs keylessly: a short-lived Sigstore certificate binds each file to this workflow and tag, and the certificate, including the repository, workflow path, and tag, is recorded in Sigstore's public Rekor transparency log.

```sh
cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json \
  --certificate-identity https://github.com/devsolux/support/.github/workflows/release.yml@refs/tags/v<version> \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum --check --ignore-missing SHA256SUMS
```

Every other file has its own bundle, `<file>.sigstore.json`, and verifies the same way. Release 1.0.0 has a bundle for each installer but none for its `SHA256SUMS`.

A cosign signature proves where a file came from, but Gatekeeper and SmartScreen still warn about a bundle without platform signing.

## Telephony

**Settings → Telephony** has three sections: **SIP trunks**, **Phone numbers**, and **Diagnostics**. Rust owns the candidates, connection checks, receipts, the encrypted settings record, credential-store references, and the process-level signaling supervisor.

> [!IMPORTANT]
> Voice calls are blocked. There is no qualified RTP, RTCP, or SRTP pipeline, no telephone return audio or text-to-speech, no call transcription or intake integration, and no operational number activation. A successful check reads **Connection checked**, never Ready for calls.

### Connections

- A candidate must pass native structural validation and a real signaling check before **Save** is available. REGISTER uses the published `rsipstack` 0.8.13 implementation, checks the exact Contact and a positive expiry, and keeps the checked transport on a successful save.
- Registration tests require explicit approval because they can change where a carrier delivers calls. Plan that change before testing a production account. Disable a saved connection before checking edits to its account or listen address; in-place handover is not implemented.
- New credentials stay in native memory during checks. A keychain and SQLite journal recovers staged secrets, and a failed check cannot save a trunk. Receipts expire after 90 seconds and are invalidated by telephony revisions, cancellation, or a restart.
- Profiles identify Easybell SIP Trunk, sipgate trunking, Placetel SIP-Trunking, NFON Nconnect Voice, and Twilio Elastic SIP Trunking Origination. Reviewed signaling transports are enabled for Easybell, sipgate, Placetel, and Twilio; NFON stays unavailable until exact product and network documentation exists. No profile is carrier-certified. The operator supplies the registrar, port, advertised address, and trusted IPs. TLS registration uses the configured CA certificates and validates the configured host name.
- Direct-inbound diagnostics arm an isolated 90-second listener and accept only an INVITE to the designated E.164 number from a trusted source. They reject the call and save no caller content. Support never changes routers, firewalls, or carrier provisioning.
- `rsipstack` 0.8 has no runtime backend without its default features. The manifest disables them and enables `platform-tokio` for the UDP, TCP, and TLS transports, `rustls`, and `srv_lookup`; WebSocket support is not compiled in, and a regression test rejects WebSocket configuration. Startup installs `aws-lc-rs` as the process-wide rustls provider, so the TLS connections that rsipstack redials can build a client configuration even if a dependency later enables a second provider. It offers hybrid post-quantum key exchange (`X25519MLKEM768`) first. SMTP uses the same provider through lettre's `rustls` and `aws-lc-rs` features, with the `webpki-roots` trust store.

Still outstanding: live carrier tests, seamless reconfiguration, full network-change supervision, trusted extraction of the called business number, number ranges, and the complete inbound media workflow. The SIP library uses unbounded internal queues, so hostile-load qualification and bounded transport ingress remain release gates.

### Phone numbers

Numbers use `phonenumber` 0.3.10+9.0.33 (Apache-2.0, with libphonenumber metadata 9.0.33). Input is checked as a whole, and national input needs an explicit country. Canonical E.164 strings and separate extensions preserve significant zeros. Metadata validity is not evidence of ownership or routing.

Numbers are saved disabled, and only against a previously checked connection. Canonical numbers are unique across all trunks, including disabled assignments, and no implicit failover is modelled. Edits that affect routing clear the route evidence. Telephony settings and credentials are not part of the portable backup format.

Imports accept a JSON array of at most 100 rows and 256,000 UTF-8 bytes, with a preview, all-or-nothing validation, and bounded request-id retries. Give every row its own UUID:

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
    "timezone": "Europe/Berlin",
    "speech_language": "en",
    "report_language": "de",
    "greeting": "Hello. Please describe your request.",
    "enabled": false
  }
]
```

`make test-sip` runs the native telephony tests. `make test` excludes them, and `make verify` runs both without counting a test twice. They need loopback networking, not carrier credentials.

## Limitations

Support 1.0.0 does not include an automated inbound-call dialogue, a CRM adapter, embedding-based retrieval, executable or downloaded voice skills, model training, or installer-signing credentials. It offers no outgoing calls and takes no autonomous business actions.

A production release is still blocked by the complete voice and media workflow, real carrier interoperability, cross-platform native smoke tests, security and load qualification, and signing and notarization credentials in the release environment. Treat this version as an implementation in progress, not a certified telephony product.

## License

Support and its documentation are released under the [MIT License](LICENSE).

Copyright (c) DevSolux (www.devsolux.com)

Installers place the same `LICENSE` file in the application's resource folder, such as `Support.app/Contents/Resources` on macOS. Dependencies and imported speech models keep their own licenses.
