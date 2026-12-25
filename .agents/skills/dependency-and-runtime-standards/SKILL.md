---
name: dependency-and-runtime-standards
description: Upgrade, add, or remove dependencies and toolchains in Support, including Cargo.toml, package.json, pnpm-lock.yaml, src-tauri/Cargo.lock, rust-toolchain.toml, .node-version, .nvmrc, pnpm-workspace.yaml, and the make ci-linux Dockerfile. Use this skill whenever a task bumps a version, adds or drops a crate or npm package, regenerates a lockfile, changes the Rust or Node baseline, or edits a manifest, even for a single dependency.
---

# Dependency and runtime standards

Support is a greenfield project. It tracks current releases and carries no legacy workarounds, polyfills, or compatibility shims. Read `AGENTS.md` first; this skill expands its dependency rules.

## Baselines

| Runtime | Rule                                                                                                       | Pinned in                                             |
| ------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Rust    | 1.101.0 or newer, `edition = "2024"`, `rust-version = "1.101"`                                             | `rust-toolchain.toml`, `src-tauri/Cargo.toml`         |
| Node    | `engines.node` is `">=24.0.0"`; the version files pin the recommended 24.x release                         | `package.json`, `.node-version`, `.nvmrc` (identical) |
| pnpm    | `packageManager`; change it only to match the pnpm release in use, and update the lock environment with it | `package.json`, `pnpm-lock.yaml`                      |
| Python  | None in the repository. If Python is added: `requires-python = ">=3.13"`, PEP 621 `pyproject.toml`, ranges | `pyproject.toml`                                      |

`scripts/tasks.mjs` and `make ci-linux` read the Rust pin from `rust-toolchain.toml` and Node from `.node-version`. Change the pin there, never in the Dockerfile or the task runner. The project's own version changes only for a release, as `docs/release.md` describes.

Prefer what the platform already provides. Node 24 has `fetch`, `fs.rm`, `fs.glob`, `--env-file`, type stripping, and `node:test`, so packages such as `node-fetch`, `rimraf`, `glob`, `cross-env`, or `ts-node` do not belong in `package.json`. The WebView rules in `AGENTS.md` still apply: the frontend makes no network requests at all.

## Version formats

### Cargo.toml

| Current constraint                                                               | Write                                                              |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Major 1 or newer (`X.Y.Z`, `X.Y`)                                                | `"X"`                                                              |
| `0.Y.Z` with `Y` of 1 or more                                                    | `"0.Y"`                                                            |
| `0.0.Z`                                                                          | `"0.0.Z"` exactly; every `0.0.x` patch is breaking                 |
| Operator (`=`, `~`, `^`, `>=`, `<`, `*`), pre-release, build metadata, path, git | Keep the operator and form; move the version to the newest release |
| Inline comment saying the dependency is pinned or exact                          | Leave the constraint unchanged                                     |

Keep every inline table key (`features`, `default-features`, `optional`, `package`, `registry`) and every comment. Today's operator constraints exist for a reason: `tauri` and `tauri-build` must stay on the same minor as `@tauri-apps/api` and `@tauri-apps/cli`, and `ai` must stay an exact `=X.Y.Z` constraint. `scripts/check-lockfiles.mjs` and `scripts/check-project.mjs` enforce both.

`[lints.cargo]` sets `unused_dependencies = "warn"`. Treat that warning like any other: remove the dependency rather than silencing it.

### package.json

- Plain SemVer versions in `dependencies`, `devDependencies`, `peerDependencies`, and `optionalDependencies` take a caret: `"^X.Y.Z"`. The base is the newest release at the time of the upgrade.
- Leave other range operators (`~`, `>`, `<`, `=`, `*`, `x`, `||`, hyphen ranges), protocols (`workspace:`, `catalog:`, `file:`, `link:`, `npm:`, `jsr:`, `git:`, `github:`, URLs), and dist-tags alone.
- `scripts/check-lockfiles.mjs` requires every caret range to be satisfied by the locked version. A lock that resolves outside the range is drift.

## Upgrade workflow

A dependency upgrade is its own commit. Make gates never write locks, so this is the only place where locks are regenerated.

1. **Purge.** Remove installs, build output, and both locks so nothing stale survives:

   ```sh
   make clean-all
   rm -f pnpm-lock.yaml src-tauri/Cargo.lock
   ```

2. **Look up versions.** Ask the registries; never guess a version number. For crates, the sparse index (`https://index.crates.io/...`) lists every release with its `rust_version`, so pick the newest stable, non-yanked release that the pinned toolchain supports. For npm, read the `latest` dist-tag and the peer ranges of the tools that depend on it. `make dependency-candidates` shows what a fresh resolution would produce without touching the locks.
3. **Edit manifests in place.** Change version strings only, by hand or with a format-preserving tool, so comments, key order, indentation, and trailing newlines survive.
4. **Read the changelog for every breaking bump.** For crates below 1.0, a minor bump is breaking. Migrate the calling code to the new API; do not add adapters, feature flags, or `#[allow]` attributes to keep the old shape.
5. **Regenerate the locks.**

   ```sh
   pnpm install --no-frozen-lockfile
   cargo generate-lockfile --manifest-path src-tauri/Cargo.toml
   cargo metadata --manifest-path src-tauri/Cargo.toml --format-version 1 > /dev/null
   ```

   pnpm enforces a minimum release age. If the newest release is too young, use the newest one that passes; do not add a `minimumReleaseAgeExclude` entry just to get a fresher version.

6. **Verify.** Run `make check`, `make lint`, and `make test`, and `pnpm audit` or `cargo audit --file src-tauri/Cargo.lock` for the lock you changed. Review the lock diffs, and name any advisory that remains. The full set runs before a release, not here.

## Rust 1.101 practice

- Use `!` rather than `std::convert::Infallible` for types that cannot be constructed, such as `Result<T, !>`.
- Prefer stable library APIs over hand-written helpers when they read better: `str::trim_prefix`, `bool::toggle`, `Vec::from_fn`, and `core::mem::DropGuard` for cleanup that must run on every exit path.
- Never hardcode paths inside `target/` such as `debug/build`, `deps`, `.fingerprint`, or `incremental`. Their layout is Cargo's to change. Ask `cargo metadata` (`target_directory`, `build_directory`) or read Cargo's JSON messages. Tauri's documented outputs under `target/release/bundle` are artifacts, not internals.

## Holds

Record here any dependency that cannot move to its newest release, with the reason and what lifts the hold. Remove the entry when it lifts. Do not force a transitive version outside the range its parent declares (`pnpm.overrides`, `[patch]`) just to quiet an advisory; that is a compatibility shim.

| Dependency                                                    | Held at        | Reason                                                                                                                                                                                                                                                                | Lifts when                                                        |
| ------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `typescript`                                                  | 6.x            | `typescript-eslint` 8.77.0 declares `typescript >=4.8.4 <6.1.0`                                                                                                                                                                                                       | `typescript-eslint` accepts TypeScript 7                          |
| `glob`, `minimatch` (under `@vue/test-utils` → `js-beautify`) | 13.0.7, 10.2.6 | `js-beautify` 2.0.3, the newest release, declares `glob ^13.0.6` and `editorconfig ^3.0.2`. `pnpm-workspace.yaml` accepts GHSA-g3hv-75wg-m249, GHSA-qxr8-q827-836c, and GHSA-c859-jr93-m5j4 (moderate) until its review date, because this test-only path never ships | `js-beautify` accepts `glob` 14.0.6 or newer and `editorconfig` 4 |
