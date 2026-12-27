#[path = "src/about/changelog.rs"]
mod changelog;
#[path = "src/about/notes.rs"]
mod notes;

use std::{env, fs, path::Path};

fn main() {
    bundle_release_notes();
    tauri_build::build();
}

/// Puts the notes of the version that is built into the app, and nothing else from CHANGELOG.md.
fn bundle_release_notes() {
    const CHANGELOG: &str = "../CHANGELOG.md";
    println!("cargo::rerun-if-changed={CHANGELOG}");
    // tauri_build also watches both sources of the version.
    let version = version();
    let notes = fs::read_to_string(CHANGELOG)
        .ok()
        .and_then(|changelog| changelog::release(&changelog, &version));
    if notes.is_none() {
        println!(
            "cargo::warning=CHANGELOG.md has no usable entry for {version}. About will say so."
        );
    }
    let folder = env::var_os("OUT_DIR").expect("Cargo names the output folder");
    let payload = serde_json::to_vec(&notes).expect("Release notes are plain data");
    fs::write(Path::new(&folder).join("release-notes.json"), payload)
        .expect("The output folder is writable");
}

/// The version that Tauri gives the app: tauri.conf.json, unless the Tauri command got another one with --config.
fn version() -> String {
    [
        env::var("TAURI_CONFIG").ok(),
        fs::read_to_string("tauri.conf.json").ok(),
    ]
    .into_iter()
    .flatten()
    .find_map(|source| {
        let config: serde_json::Value = serde_json::from_str(&source).ok()?;
        Some(config.get("version")?.as_str()?.to_owned())
    })
    .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned())
}
