use crate::{
    core::{AiJob, AppCore, Bootstrap},
    domain::{AiProvider, AiRequest, ModelInfo, Note, Settings},
    error::{AppError, AppResult},
    recording::{Recorder, RecordingSnapshot},
};
use serde::Deserialize;
use std::{
    io::{self, Write},
    mem::DropGuard,
    path::Path,
    sync::{Arc, atomic::Ordering},
};
use tauri::{Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use tokio_util::sync::CancellationToken;

pub(crate) fn check_window(window: &WebviewWindow) -> AppResult<()> {
    if window.label() != "main" {
        return Err(AppError::new(
            "window_denied",
            "This window cannot access the workspace.",
        ));
    }
    Ok(())
}

pub(crate) async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(AppError::internal)?
}

/// Replaces the chosen file only after the complete content is durable.
pub(crate) fn write_export(path: &Path, bytes: &[u8]) -> AppResult<()> {
    let write = || -> io::Result<()> {
        let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        file.write_all(bytes)?;
        flushed(file.as_file().sync_all())?;
        file.persist(path).map_err(|error| error.error)?;
        #[cfg(unix)]
        flushed(std::fs::File::open(parent)?.sync_all())?;
        Ok(())
    };
    write().map_err(|_| AppError::new("export_failed", "The file could not be written."))
}

// A network share can accept a file and still refuse the flush down to the drive that macOS asks for.
fn flushed(result: io::Result<()>) -> io::Result<()> {
    result.or_else(|error| match error.kind() {
        io::ErrorKind::Unsupported | io::ErrorKind::InvalidInput => Ok(()),
        _ => Err(error),
    })
}

fn publish_note(app: &tauri::AppHandle, note: &Note) {
    let _ = app.emit_to("main", "support:note", note);
}

#[tauri::command]
pub async fn bootstrap(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
) -> AppResult<Bootstrap> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    let snapshot = blocking(move || core.bootstrap()).await?;
    crate::update_tray_language(&app, Some(&snapshot.settings.ui_locale));
    Ok(snapshot)
}

/// What Automatic means on this computer now. It works before the workspace opens and without a saved preference.
#[tauri::command]
pub async fn system_language(window: WebviewWindow) -> AppResult<&'static str> {
    check_window(&window)?;
    blocking(|| {
        Ok(crate::native_locale::language(
            crate::domain::AUTOMATIC_LOCALE,
        ))
    })
    .await
}

#[tauri::command]
pub async fn save_settings(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    settings: Settings,
) -> AppResult<Settings> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    let settings = blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        settings.validate()?;
        if let Some(id) = &settings.model_id {
            let model = core.with_store(|store| Ok(store.models()?.into_iter().find(|model| &model.id == id)))?
                .ok_or_else(|| AppError::new("speech_model_required", "Select an installed speech model."))?;
            if !model.multilingual && settings.speech_language != "en" {
                return Err(AppError::new("language_unsupported", "This model supports English only. Select English or import a multilingual model."));
            }
        }
        // Active jobs keep their immutable settings snapshot.
        core.with_store(|store| store.save_settings(&settings))?;
        Ok(settings)
    }).await?;
    crate::update_tray_language(&app, Some(&settings.ui_locale));
    // Choosing Automatic has to use the languages of this moment, not those of the last check.
    crate::publish_system_language(&app);
    let _ = app.emit_to("main", "support:settings", &settings);
    Ok(settings)
}

#[tauri::command]
pub async fn create_note(window: WebviewWindow, core: State<'_, Arc<AppCore>>) -> AppResult<Note> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    let note = blocking(move || core.with_store(|store| store.create_note())).await?;
    publish_note(&app, &note);
    Ok(note)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteEdit {
    id: String,
    title: String,
    text: String,
    expected_revision: i64,
}

#[tauri::command]
pub async fn save_note(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    edit: NoteEdit,
) -> AppResult<Note> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    let note = blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.note_is_busy(&edit.id) {
            return Err(AppError::new(
                "busy",
                "Wait until processing this note has finished.",
            ));
        }
        core.with_store(|store| {
            let mut note = store.note(&edit.id)?;
            if note.text != edit.text {
                note.ai_text.clear();
                note.ai_source = None;
            }
            note.title = edit.title;
            note.text = edit.text;
            store.update_note(note, edit.expected_revision)
        })
    })
    .await?;
    publish_note(&app, &note);
    Ok(note)
}

#[tauri::command]
pub async fn delete_note(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    id: String,
) -> AppResult<()> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    let deleted = id.clone();
    blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.note_is_busy(&id) {
            return Err(AppError::new(
                "busy",
                "Wait until processing this note has finished.",
            ));
        }
        core.with_store(|store| store.delete_note(&id))
    })
    .await?;
    let _ = app.emit_to("main", "support:note-deleted", deleted);
    Ok(())
}

#[tauri::command]
pub async fn export_note(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    id: String,
    include_ai: bool,
) -> AppResult<bool> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        let note = core.with_store(|store| store.note(&id))?;
        let Some(file) = app
            .dialog()
            .file()
            .set_title(crate::native_locale::text(core.language()?, "exportTitle"))
            .add_filter(
                crate::native_locale::text(core.language()?, "textFiles"),
                &["txt"],
            )
            .set_file_name("support-note.txt")
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = file
            .into_path()
            .map_err(|_| AppError::new("export_failed", "Select a local file."))?;
        let mut text = format!("{}\n\n{}", note.title, note.text);
        if include_ai && !note.ai_text.is_empty() {
            text.push_str("\n\n--- AI result ---\n");
            text.push_str(&note.ai_text);
        }
        if note.warning.is_some() {
            text.push_str("\n\nNote: this transcript has an unresolved recording warning.\n");
        }
        write_export(&path, text.as_bytes())?;
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn audio_devices(window: WebviewWindow) -> AppResult<Vec<String>> {
    check_window(&window)?;
    blocking(crate::audio::input_devices).await
}

#[tauri::command]
pub async fn import_model(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
) -> AppResult<Option<ModelInfo>> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        {
            let _gate = core.operations.lock().map_err(AppError::internal)?;
            if core.quitting.load(Ordering::Acquire)
                || core.recorder.snapshot().is_active()
                || core.model_busy.swap(true, Ordering::AcqRel)
            {
                return Err(AppError::new(
                    "busy",
                    "Finish the current speech operation before importing a model.",
                ));
            }
        }
        let _guard = DropGuard::new(core.clone(), |core| {
            core.model_busy.store(false, Ordering::Release)
        });
        let Some(file) = app
            .dialog()
            .file()
            .set_title(crate::native_locale::text(core.language()?, "importModel"))
            .add_filter(
                crate::native_locale::text(core.language()?, "speechModelFiles"),
                &["bin"],
            )
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = file
            .into_path()
            .map_err(|_| AppError::new("invalid_model", "Select a local model file."))?;
        let model = crate::models::import(&core.root, &path)?;
        core.with_store(|store| store.save_model(&model))?;
        Ok(Some(model))
    })
    .await
}

#[tauri::command]
pub async fn delete_model(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    id: String,
) -> AppResult<()> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.recorder.snapshot().is_active() || core.model_busy.load(Ordering::Acquire) {
            return Err(AppError::new(
                "busy",
                "Finish the current speech operation first.",
            ));
        }
        let path = crate::models::model_path(&core.root, &id)?;
        let mut settings = core.settings()?;
        if settings.model_id.as_deref() == Some(id.as_str()) {
            settings.model_id = None;
            core.with_store(|store| store.save_settings(&settings))?;
        }
        match std::fs::remove_file(path) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(AppError::storage(error)),
        }
        core.with_store(|store| store.delete_model(&id))
    })
    .await
}

#[tauri::command]
pub async fn save_provider_key(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    provider: AiProvider,
    key: String,
) -> AppResult<()> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.ai_job.lock().map_err(AppError::internal)?.is_some() {
            return Err(AppError::new(
                "busy",
                "Finish the AI request before changing credentials.",
            ));
        }
        crate::secrets::save_provider_key(provider, key)?;
        core.with_store(|store| store.note_credential(provider.id(), true))
    })
    .await
}

#[tauri::command]
pub async fn remove_provider_key(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    provider: AiProvider,
) -> AppResult<()> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.ai_job.lock().map_err(AppError::internal)?.is_some() {
            return Err(AppError::new(
                "busy",
                "Finish the AI request before changing credentials.",
            ));
        }
        crate::secrets::remove_provider_key(provider)?;
        core.with_store(|store| store.note_credential(provider.id(), false))
    })
    .await
}

#[tauri::command]
pub async fn start_recording(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    note_id: Option<String>,
) -> AppResult<RecordingSnapshot> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || Recorder::start(core, app, note_id)).await
}

#[tauri::command]
pub fn stop_recording(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    abort: bool,
) -> AppResult<()> {
    check_window(&window)?;
    core.recorder.stop(abort);
    Ok(())
}

struct AiGuard {
    core: Arc<AppCore>,
    app: tauri::AppHandle,
    id: String,
}
impl Drop for AiGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.core.ai_job.lock()
            && guard.as_ref().is_some_and(|job| job.id == self.id)
        {
            if let Some(job) = guard.take() {
                job.token.cancel();
            }
            let _ = self
                .app
                .emit_to("main", "support:ai-state", Option::<String>::None);
        }
    }
}

#[tauri::command]
pub async fn process_note(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    request: AiRequest,
) -> AppResult<Note> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    let (settings, note, id, token) = {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.quitting.load(Ordering::Acquire)
            || core.note_is_busy(&request.note_id)
            || core.ai_job.lock().map_err(AppError::internal)?.is_some()
        {
            return Err(AppError::new(
                "busy",
                "Wait for the current operation to finish.",
            ));
        }
        let settings = core.settings()?;
        if settings.ai.provider != request.provider || settings.ai.selected_model() != request.model
        {
            return Err(AppError::new(
                "consent_required",
                "The AI provider or model changed. Review the current configuration before sending text.",
            ));
        }
        let note = core.with_store(|store| store.note(&request.note_id))?;
        if note.revision != request.revision {
            return Err(AppError::new(
                "conflict",
                "The note changed. Review its latest text before sending it.",
            ));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let token = CancellationToken::new();
        *core.ai_job.lock().map_err(AppError::internal)? = Some(AiJob {
            id: id.clone(),
            note_id: note.id.clone(),
            token: token.clone(),
        });
        (settings, note, id, token)
    };
    let _guard = AiGuard {
        core: core.clone(),
        app: app.clone(),
        id,
    };
    let _ = app.emit_to("main", "support:ai-state", Some(&note.id));
    let result = crate::ai_service::process(
        settings.ai.clone(),
        request.action,
        request.target_language,
        note.text.clone(),
        request.consent,
        token.clone(),
    )
    .await?;
    if token.is_cancelled() {
        return Err(AppError::new("cancelled", "The AI request was cancelled."));
    }
    let updated = core.with_store(|store| {
        let mut updated = store.note(&note.id)?;
        if updated.revision != note.revision {
            return Err(AppError::new(
                "conflict",
                "The note changed. The AI result was not applied.",
            ));
        }
        updated.ai_text = result;
        updated.ai_source = Some(format!(
            "{} / {}",
            settings.ai.provider.id(),
            settings.ai.selected_model()
        ));
        store.update_note(updated, note.revision)
    })?;
    publish_note(&app, &updated);
    Ok(updated)
}

#[tauri::command]
pub fn cancel_ai(window: WebviewWindow, core: State<'_, Arc<AppCore>>) -> AppResult<()> {
    check_window(&window)?;
    if let Some(job) = core.ai_job.lock().map_err(AppError::internal)?.as_ref() {
        job.token.cancel();
    }
    Ok(())
}

#[tauri::command]
pub fn finish_close(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    quit: bool,
) -> AppResult<()> {
    check_window(&window)?;
    let close_to_tray = core
        .settings()
        .map(|settings| settings.close_to_tray)
        .unwrap_or(false);
    if !quit && close_to_tray {
        return window.hide().map_err(AppError::internal);
    }
    let _gate = core.operations.lock().map_err(AppError::internal)?;
    if core.recorder.snapshot().is_active()
        || core.ai_job.lock().map_err(AppError::internal)?.is_some()
        || core.model_busy.load(Ordering::Acquire)
        || core.dispatching.load(Ordering::Acquire)
    {
        return Err(AppError::new(
            "busy",
            "Stop recording and finish or cancel active jobs before quitting Support.",
        ));
    }
    core.quitting.store(true, Ordering::Release);
    // The end of the run loop can wait a moment for a telephony provider.
    let _ = window.hide();
    window.app_handle().exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_export_replaces_the_chosen_file_and_reports_a_failure() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("note.txt");
        std::fs::write(&path, "An earlier export").unwrap();
        write_export(&path, b"Synthetic text").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"Synthetic text");
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);
        let missing = folder.path().join("missing").join("note.txt");
        assert_eq!(
            write_export(&missing, b"Synthetic text").unwrap_err().code,
            "export_failed"
        );
    }
    #[test]
    fn a_share_without_a_full_flush_accepts_an_export_and_a_full_disk_does_not() {
        for kind in [io::ErrorKind::Unsupported, io::ErrorKind::InvalidInput] {
            assert!(flushed(Err(kind.into())).is_ok());
        }
        // The codes with which smbfs refuses F_FULLFSYNC.
        #[cfg(target_os = "macos")]
        for code in [45, 102] {
            assert!(flushed(Err(io::Error::from_raw_os_error(code))).is_ok());
        }
        for kind in [io::ErrorKind::StorageFull, io::ErrorKind::PermissionDenied] {
            assert!(flushed(Err(kind.into())).is_err());
        }
    }
}
