use crate::{
    domain::{AiProvider, ModelInfo, Note, Settings},
    error::{AppError, AppResult},
    recording::{Recorder, RecordingSnapshot},
    storage::Store,
};
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex, atomic::AtomicBool},
};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

pub struct AiJob {
    pub id: String,
    pub note_id: String,
    pub token: CancellationToken,
}

pub struct AppCore {
    pub root: PathBuf,
    pub telephony: crate::telephony::Supervisor,
    store: Mutex<Option<Store>>,
    pub operations: Mutex<()>,
    pub recorder: Recorder,
    pub ai_job: Mutex<Option<AiJob>>,
    pub model_busy: AtomicBool,
    pub dispatching: AtomicBool,
    pub shortcut_available: AtomicBool,
    pub quitting: AtomicBool,
    /// The language preference and the language that the tray and the menu bar show for it. It stays in memory, because
    /// reading the saved settings on every window focus could ask for a locked credential store again and again.
    pub menu_language: Mutex<(String, &'static str)>,
}

#[derive(Serialize)]
pub struct Bootstrap {
    pub version: &'static str,
    pub settings: Settings,
    pub notes: Vec<Note>,
    pub models: Vec<ModelInfo>,
    pub recording: RecordingSnapshot,
    pub credentials: std::collections::BTreeMap<String, String>,
    pub supported_speech_languages: Vec<&'static str>,
    pub shortcut_available: bool,
    pub ai_note_id: Option<String>,
}

impl AppCore {
    pub fn new(root: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            root,
            telephony: crate::telephony::Supervisor::default(),
            store: Mutex::new(None),
            operations: Mutex::new(()),
            recorder: Recorder::new(),
            ai_job: Mutex::new(None),
            model_busy: AtomicBool::new(false),
            dispatching: AtomicBool::new(false),
            shortcut_available: AtomicBool::new(false),
            quitting: AtomicBool::new(false),
            menu_language: Mutex::new((crate::domain::AUTOMATIC_LOCALE.into(), "")),
        })
    }

    pub fn initialize(&self) -> AppResult<()> {
        self.initialize_with(crate::secrets::encryption_key, crate::secrets::has_secret)
    }

    fn initialize_with(
        &self,
        key: impl Fn(bool) -> AppResult<Zeroizing<Vec<u8>>> + Send + 'static,
        has_secret: impl Fn(&str) -> AppResult<bool>,
    ) -> AppResult<()> {
        let mut guard = self.store.lock().map_err(AppError::internal)?;
        if guard.is_some() {
            return Ok(());
        }
        std::fs::create_dir_all(self.root.join("models")).map_err(AppError::storage)?;
        // A crash during a model import leaves its partial copy behind. Imports need the open
        // store, so none can be running before initialization completes.
        if let Ok(entries) = std::fs::read_dir(self.root.join("models")) {
            for entry in entries.flatten() {
                if entry
                    .path()
                    .extension()
                    .is_some_and(|value| value == "part")
                {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.root, std::fs::Permissions::from_mode(0o700))
                .map_err(AppError::storage)?;
        }
        let store = Store::open_deferred(&self.root.join("support.sqlite3"), key)?;
        // Sealed rows need the data key here, so a locked store fails closed. An empty
        // workspace needs nothing until its first save.
        store.settings()?;
        // Keychain cleanup stays journaled and retried on the next commit or start; a stuck
        // credential delete must not keep the readable workspace from opening.
        let _ = crate::telephony::recover(&store, &crate::telephony::OsVault);
        crate::handoff::recover(&store)?;
        // Status reads "locked" until this succeeds, which is no reason to keep readable data shut.
        let _ = index_credentials(&store, has_secret);
        *guard = Some(store);
        Ok(())
    }

    pub fn with_store<T>(&self, operation: impl FnOnce(&Store) -> AppResult<T>) -> AppResult<T> {
        let guard = self.store.lock().map_err(AppError::internal)?;
        let store = guard.as_ref().ok_or_else(|| {
            AppError::new(
                "not_ready",
                "Open the local workspace before starting this operation.",
            )
        })?;
        operation(store)
    }

    pub fn settings(&self) -> AppResult<Settings> {
        self.with_store(Store::settings)
    }

    /// The language that the interface shows now, also when the preference is Automatic.
    pub fn language(&self) -> AppResult<&'static str> {
        Ok(crate::native_locale::language(&self.settings()?.ui_locale))
    }

    pub fn note_is_busy(&self, id: &str) -> bool {
        let recording = self.recorder.snapshot();
        (recording.is_active() && recording.note_id.as_deref() == Some(id))
            || self
                .ai_job
                .lock()
                .map(|guard| guard.as_ref().is_some_and(|job| job.note_id == id))
                .unwrap_or(true)
    }

    pub fn bootstrap(&self) -> AppResult<Bootstrap> {
        self.initialize()?;
        let (settings, notes, models, credentials) = self.with_store(|store| {
            let credentials = AiProvider::ALL
                .into_iter()
                .map(|provider| {
                    let status = store.credential_status(provider.id())?;
                    Ok((provider.id().to_owned(), status.to_owned()))
                })
                .collect::<AppResult<_>>()?;
            Ok((
                store.settings()?,
                store.notes()?,
                store.models()?,
                credentials,
            ))
        })?;
        Ok(Bootstrap {
            version: env!("CARGO_PKG_VERSION"),
            settings,
            notes,
            models,
            recording: self.recorder.snapshot(),
            credentials,
            supported_speech_languages: crate::domain::SPEECH_LANGUAGES
                .into_iter()
                .filter(|language| {
                    *language == "multi" || whisper_rs::get_lang_id(language).is_some()
                })
                .collect(),
            shortcut_available: self
                .shortcut_available
                .load(std::sync::atomic::Ordering::Relaxed),
            ai_note_id: self
                .ai_job
                .lock()
                .map_err(AppError::internal)?
                .as_ref()
                .map(|job| job.note_id.clone()),
        })
    }
}

/// Earlier releases read the credential store to report each status. One pass records what they
/// saved, so every later start answers from the sealed index instead.
fn index_credentials(store: &Store, has_secret: impl Fn(&str) -> AppResult<bool>) -> AppResult<()> {
    if store.credentials_indexed()? {
        return Ok(());
    }
    let smtp = crate::handoff::secret_name(&crate::workbench::integrations(store)?.smtp);
    let mut saved = Vec::new();
    for name in AiProvider::ALL
        .into_iter()
        .map(|provider| provider.id().to_owned())
        .chain([smtp])
    {
        if has_secret(&name)? {
            saved.push(name);
        }
    }
    store.transaction(|store| {
        for name in &saved {
            store.note_credential(name, true)?;
        }
        store.set_credentials_indexed()
    })
}

#[cfg(test)]
impl AppCore {
    pub fn test_core() -> Arc<Self> {
        let core = Self::new(std::path::PathBuf::from("/unused-test-path"));
        *core.store.lock().unwrap() =
            Some(Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap());
        core
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn vault_locked() -> AppError {
        AppError::new("vault_locked", "Synthetic locked store.")
    }
    #[test]
    fn starting_an_empty_workspace_never_opens_the_credential_store() {
        let directory = tempfile::tempdir().unwrap();
        let core = AppCore::new(directory.path().to_path_buf());
        core.initialize_with(
            |_| panic!("Startup must not load the data key"),
            |_| panic!("Startup must not read a credential"),
        )
        .unwrap();
        let bootstrap = core.bootstrap().unwrap();
        assert!(bootstrap.notes.is_empty());
        assert_eq!(bootstrap.credentials.len(), AiProvider::ALL.len());
        assert!(bootstrap.credentials.values().all(|s| s == "missing"));
        let workbench = serde_json::to_value(core.with_store(crate::workbench::snapshot).unwrap());
        assert_eq!(workbench.unwrap()["smtp_credential"], "missing");
    }
    #[test]
    fn saved_data_stays_shut_while_the_credential_store_is_locked() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("support.sqlite3");
        let store = Store::open(&path, &[7; 32]).unwrap();
        store.save_settings(&Settings::default()).unwrap();
        drop(store);
        let core = AppCore::new(directory.path().to_path_buf());
        let error = core
            .initialize_with(|_| Err(vault_locked()), |_| Ok(false))
            .unwrap_err();
        assert_eq!(error.code, "vault_locked");
        assert_eq!(core.settings().unwrap_err().code, "not_ready");
    }
    #[test]
    fn upgrading_records_earlier_credentials_once() {
        let store = Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
        store.create_note().unwrap();
        store.forget_credential_index();
        let first = AiProvider::ALL[0].id();
        let second = AiProvider::ALL[1].id();
        assert_eq!(store.credential_status(first).unwrap(), "locked");

        assert!(index_credentials(&store, |_| Err(vault_locked())).is_err());
        assert_eq!(store.credential_status(first).unwrap(), "locked");

        index_credentials(&store, |name| Ok(name == first)).unwrap();
        assert_eq!(store.credential_status(first).unwrap(), "saved");
        assert_eq!(store.credential_status(second).unwrap(), "missing");

        index_credentials(&store, |_| panic!("The index is built once")).unwrap();
    }
}
