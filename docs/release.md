# Releases

A release starts from a pushed tag such as `v1.2.3`. GitHub builds it for six targets, signs it, checks it, and publishes it in one step, or publishes nothing. Support has no update logic of its own: only SoluxHub, the DevSolux launcher, installs and updates it. The files can also be downloaded by hand.

## How a release reaches a person

1. This repository builds, signs, and publishes the files as a GitHub release. GitHub is the only place that stores them.
2. DevSolux Studio (`https://devsolux.com`) reads the list of releases. It tells SoluxHub which version exists and redirects a download to the file on GitHub.
3. SoluxHub asks only Studio. It downloads the package, checks its Sigstore bundle, asks the person, and installs or updates Support.

The proof is the Sigstore bundle, not the server: a wrong link in Studio can never install a foreign app. SoluxHub is not available to the public yet, so texts for people name the download by hand first.

## Project profile

| Value                      | Support                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App name in file names     | `Support`                                                                                                                                               |
| Repository, default branch | `devsolux/support`, `main`                                                                                                                              |
| Version                    | `package.json`. `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, and `src-tauri/Cargo.lock` repeat it                                               |
| Apps in the repository     | One                                                                                                                                                     |
| App ID on every system     | `com.support.desktop`                                                                                                                                   |
| macOS                      | `Support.app`, macOS 13.0 or later. Not a menu bar app: it has a window and a tray icon                                                                 |
| Windows                    | NSIS installer made by Tauri, for the current user, into `%LOCALAPPDATA%\Support`. Main program: `support.exe`                                          |
| Linux                      | AppImage, glibc 2.39 or later                                                                                                                           |
| Programs inside            | One, `support`. Closing the window keeps it running in the tray. **Quit** in the tray or the menu ends it, and SoluxHub waits for that before an update |
| Targets                    | All six: `linux-x86_64`, `linux-aarch64`, `macos-aarch64`, `macos-x86_64`, `windows-x64`, `windows-arm64`                                               |
| Additional files           | None                                                                                                                                                    |
| Signing secrets            | GitHub environment `release`                                                                                                                            |
| Registries and servers     | None                                                                                                                                                    |
| Checks                     | [Local checks](#local-checks)                                                                                                                           |

`scripts/release/project.mjs` holds the same values for the scripts. The app name, the app ID, the name of the `.app`, and the repository never change: SoluxHub and every installed copy depend on them.

## Files of a release

| File                                                                     | For                    |
| ------------------------------------------------------------------------ | ---------------------- |
| `Support-<version>-linux-x86_64.AppImage`, `-linux-aarch64.AppImage`     | SoluxHub and download  |
| `Support-<version>-macos-aarch64.app.tar.gz`, `-macos-x86_64.app.tar.gz` | SoluxHub               |
| `Support-<version>-macos-aarch64.dmg`, `-macos-x86_64.dmg`               | Download               |
| `Support-<version>-windows-x64.exe`, `-windows-arm64.exe`                | SoluxHub and download  |
| `SHA256SUMS`                                                             | Checksum of every file |
| `<file>.sigstore.json` for each file above, also for `SHA256SUMS`        | Proof of origin        |

`scripts/release/files.mjs` is the only list of these files. The workflow, `make package`, and the tests compare a folder with it, and it refuses a missing, an additional, or a wrongly named file.

## Making a release

1. Set the version in `package.json`, `src-tauri/tauri.conf.json`, and `src-tauri/Cargo.toml`, then update the lock:

   ```sh
   cargo update --workspace --offline --manifest-path src-tauri/Cargo.toml
   ```

   Give `CHANGELOG.md` a section `## [1.2.3] - <date of the release>` with what changed for the people who use Support. Entries below `[Unreleased]` move there. The build puts this section into the app, where **About Support** shows it, so the heading needs exactly this form. Commit. The message must not contain `[skip ci]` or a similar mark, because GitHub would then ignore the tag as well.

2. Run `make release-check` on this commit. If it fails, fix the cause and start again.
3. Run `make release-tag`. It refuses if a file is uncommitted or if the last `make release-check` did not pass for exactly this commit.
4. Push the branch, then only this one tag. Never use `git push --tags`: with more than three tags at once GitHub starts nothing.

   ```sh
   git push origin main
   git push origin v1.2.3
   ```

5. If a job fails because of a service, start only the failed jobs again. If the code has to change, use the next higher version. A tag is never moved or used again, and a published release is never changed.

To withdraw a version, mark its release as a prerelease on GitHub and publish a higher version. SoluxHub never goes back to an older one.

## New start at 1.0.0

Support begins again with version 1.0.0. For this start, and only for it, the release and the tag `v1.0.0` from December 11, 2026 are deleted, and the number is used once more. If the first run for the new `v1.0.0` fails before the release is published and the code has to change, the owner may allow the tag to be deleted and set again. From the published release 1.0.0 on, the rules above apply without exception.

Sigstore's public log cannot be deleted, so the files of the old release keep a valid proof for this repository and the tag `v1.0.0`. This is accepted.

### People with the old copy

SoluxHub never replaces an app with the same or a lower version. On a Mac it offers no update for the old 1.0.0. On Windows and Linux it does not know the old copy and offers Support as a new app. The old copy is therefore removed once by hand:

- **macOS:** quit Support, move it to the Trash, and install the new version.
- **Windows:** uninstall Support in **Settings → Apps**, also if it came from the `.msi`, and leave **Delete the application data** unchecked.
- **Linux:** delete the old AppImage, or remove the package if it came from the `.deb` or `.rpm`.

Notes and settings stay. They are in the data folder of `com.support.desktop`, and the key is in the credential store, both outside the app. The Windows uninstaller deletes the data only if that box is ticked, the `.msi` never does, and the format of the data has not changed. The text of every release repeats these steps (`scripts/release/notes.mjs`).

## The workflow

[`.github/workflows/release.yml`](../.github/workflows/release.yml) is the only workflow. It does not repeat the local checks.

| Job                   | What it does                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare`             | Stops unless the tag, all versions, the changelog, and the default branch fit and the version is higher than every published one. Writes the signing plan and the notes |
| `build`               | Compiles without secrets, signs, packs, checks, and starts the files of one target                                                                                      |
| `linux-distributions` | Shows the window of each AppImage in Debian 13, Fedora 45, and AlmaLinux 10                                                                                             |
| `windows-arm64`       | Installs, starts, updates, and removes the ARM installer on an ARM runner                                                                                               |
| `collect`             | Checks that every file is there and writes `SHA256SUMS`                                                                                                                 |
| `sign`                | Signs every file with Sigstore, verifies each signature, and adds a GitHub attestation. Runs no code of the repository                                                  |
| `publish`             | Uploads a draft, compares it with the signed files, and publishes it as the latest release. Runs no code of the repository                                              |

A manual start (**Actions → Release → Run workflow**) is a dry run. It builds, signs, and checks everything and keeps the files as workflow artifacts for five days, but it never touches a release, also when it selects a tag. It does not use the environment `release`, so it signs like a project without secrets. A dry run on `main` also saves the compiled dependencies. A run for a tag can only read those, never write them, and it succeeds without them.

### Checks that only GitHub can make

These need Windows or an Intel Mac, so they stop the release in the job of their target instead of running locally:

- **Windows x64 and ARM:** the installer runs without a window with the switches of SoluxHub, installs below `%LOCALAPPDATA%`, writes `Version` and `Program` into `HKEY_CURRENT_USER\Software\SoluxHub\Apps\com.support.desktop`, does not start the app, survives an update, and removes the app and the key again. The installed program reports its version and stays open. The program, the uninstaller, and the installer carry the planned signature.
- **macOS x86_64:** the app is built, packed, checked, and started on an Intel Mac.
- **Linux x86_64:** the AppImage is built and started natively. `make package-linux` does the same locally for ARM.

## Signatures

Sigstore signs every file in every run, without a secret. The signatures of Apple and Microsoft come on top. Their values belong in the environment `release` (**Settings → Environments**), restricted to tags `v*`.

| Platform | Values                                                                                                                                                          | Result                                                                 |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| macOS    | `APPLE_CERTIFICATE` (Developer ID Application, `.p12` in base64), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_PASSWORD` (app-specific), `APPLE_TEAM_ID`    | Developer ID with the hardened runtime, notarized, ticket stapled      |
| macOS    | The certificate and its password, and instead of the Apple ID `APPLE_API_KEY` (key ID), `APPLE_API_ISSUER`, `APPLE_API_PRIVATE_KEY` (content of the `.p8` file) | The same                                                               |
| macOS    | Only the certificate and its password                                                                                                                           | Developer ID, not notarized, with a warning                            |
| macOS    | No certificate                                                                                                                                                  | Signed without a name (ad hoc), with a warning                         |
| Windows  | Secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, and variables `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE`   | Program, uninstaller, and installer signed with Azure Artifact Signing |
| Windows  | One of these six is missing                                                                                                                                     | No Authenticode signature, with a notice that names the missing values |

- An incomplete set of Apple values stops the run before anything is built.
- A value that does not work stops the run as well. It never falls back to a weaker signature.
- The certificate has to belong to the team `BJN7MCFNM8`, because SoluxHub refuses every other one.
- The Mac signature never gets weaker. A run for a tag compares its plan with the last release and stops if that one was stronger, because SoluxHub would refuse the update.
- Only a fork may sign with `COSIGN_PRIVATE_KEY` and `COSIGN_PASSWORD` if it cannot use Sigstore. SoluxHub does not accept those files.

Sigstore's public log shows the names of the repository, the workflow, and the tag for every signature. That would also be true for a private repository.

### Verifying a download

```sh
cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json \
  --certificate-identity https://github.com/devsolux/support/.github/workflows/release.yml@refs/tags/v<version> \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum --check --ignore-missing SHA256SUMS
```

Every other file has its own `<file>.sigstore.json` and verifies the same way. A Sigstore signature proves where a file came from. It does not satisfy Gatekeeper or SmartScreen, which still warn about a file without the signature of Apple or Microsoft.

## Local checks

| Command              | What it checks                                                                                                                                                                   | Tools besides those of the README        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Pre-commit hook      | Secrets in the staged changes, Prettier, ESLint, rustfmt, source contracts, and for a changed workflow actionlint and zizmor. Seconds, no network                                | pre-commit, gitleaks, actionlint, zizmor |
| `make ci`            | Formatting, locks, source contracts, types, lint, all tests, the native build, and a start of the container image of `make ci-linux`. Fails if a step rewrote a manifest or lock | Docker, Chromium of Playwright           |
| `make security`      | Secrets in every commit, HIGH and CRITICAL advisories and misconfigurations, workflows                                                                                           | gitleaks, trivy, actionlint, zizmor      |
| `make audit`         | Advisories at every severity from Trivy, pnpm, and RustSec, which fail. Outdated packages, crates, and actions, which are only listed                                            | trivy, cargo-audit, gh                   |
| `make release-check` | `ci`, `security`, `audit`, then the version, the changelog, and the tests of the release scripts (`pnpm test:release`)                                                           | All of the above                         |
| `make release-tag`   | Creates the annotated tag for the checked commit. Pushes nothing                                                                                                                 | None                                     |

`make doctor` lists every missing tool with the command that installs it. A command stops when one of its tools is missing.

An accepted finding of `make audit` is in `pnpm-workspace.yaml` with a reason and a date for the next review.

`make package` makes the files of a release for the current computer, without any secret, and starts them. On the Mac it packs the app, unpacks it again, checks it like SoluxHub, and starts that copy with a temporary home folder. Quit an installed Support first, because only one copy can run at a time. `make package-linux` makes the AppImage in the container and starts it on the three distributions. It starts one compiler for each 2 GB of memory that Docker has free, so give Docker at least 8 GB and stop other containers if it is slow. The files are in `src-tauri/target/release-files/`.

## Build details

- **Tools.** Every tool that a build downloads is pinned by version and SHA-256 in `scripts/release/linux.mjs` and `scripts/release/windows.mjs`. Tauri would otherwise download its AppImage tools without a checksum.
- **Processors.** `.cargo/config.toml` sets `GGML_NATIVE=OFF`. Without it, whisper.cpp compiles for exactly the processor of the build machine, and the app would crash on an older one.
- **C++ on Windows.** `.cargo/config.toml` also turns on C++ exceptions (`/EHsc`) for both Windows targets. Cargo's CMake build replaces the flags that CMake would set, and whisper.cpp needs them.
- **Linux.** The build runs on Ubuntu 24.04 on purpose, so the AppImage needs glibc 2.39 or later. It contains every library except glibc, the graphics drivers, and the few that these drivers load themselves, such as `libstdc++` and X11, because an older copy would break a newer driver. For sound, fonts, and a few others the copy of the system comes first, because its plugins and settings belong to it, and the copy in the AppImage is used only where the system has none (`usr/fallback`). Packing stops if any other library is missing. The file uses a static runtime without libfuse2 and contains no update information.
- **Windows ARM.** GitHub compiles it on x64 with the clang-cl of Visual Studio, because whisper.cpp refuses the MSVC compiler for ARM, and the C++ library of Visual Studio refuses an older Clang.
- **Installed copies.** SoluxHub replaces the whole app, so Support never writes into its own folder, bundle, or AppImage. The Windows installer writes the registry key for SoluxHub in `src-tauri/windows/hooks.nsh`; the app knows nothing about it.
