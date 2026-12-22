use crate::{
    commands::{blocking, check_window},
    core::AppCore,
    domain::{MAX_TEXT_BYTES, Note, now_ms, validate_text},
    error::{AppError, AppResult},
    workbench::{
        self, CreateTicket, Delivery, DeliveryState, Integrations, KnowledgeDocument, ReviewEvent,
        Ticket, WorkbenchSnapshot,
    },
};
use serde::Deserialize;
use std::{
    io::Read,
    sync::{Arc, atomic::Ordering},
};
use tauri::{Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

fn busy() -> AppError {
    AppError::new(
        "busy",
        "Finish the current operation before changing this configuration.",
    )
}

#[tauri::command]
pub async fn workbench_snapshot(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
) -> AppResult<WorkbenchSnapshot> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || core.with_store(workbench::snapshot)).await
}

#[tauri::command]
pub async fn create_ticket(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    input: CreateTicket,
) -> AppResult<Ticket> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.note_is_busy(&input.note_id) {
            return Err(busy());
        }
        let ticket = core.with_store(|store| workbench::create_ticket(store, input))?;
        crate::handoff::notify(&app, &core);
        Ok(ticket)
    })
    .await
}

#[tauri::command]
pub async fn review_ticket(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    id: String,
    revision: i64,
    reason: String,
    confirmed: bool,
) -> AppResult<()> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        validate_text(&reason, 2_000)?;
        if !confirmed || reason.trim().chars().count() < 10 {
            return Err(AppError::new(
                "review_required",
                "Confirm the evidence review and enter a review reason of at least ten characters.",
            ));
        }
        core.with_store(|store| {
            let mut ticket: Ticket = store
                .record("tickets", &id)?
                .ok_or_else(|| AppError::new("ticket_missing", "The ticket no longer exists."))?;
            if ticket.revision != revision {
                return Err(AppError::new(
                    "conflict",
                    "The ticket changed. Reopen its review.",
                ));
            }
            ticket.reviewed = true;
            ticket.review_reasons.clear();
            ticket.revision = workbench::next_revision(ticket.revision)?;
            ticket.updated_at = now_ms();
            // Preserve prior evidence at capacity, as restore does; review state still changes.
            if ticket.history.len() < 200 {
                ticket.history.push(ReviewEvent {
                    at: now_ms(),
                    action: "reviewed".into(),
                    reason,
                });
            }
            store.save_record("tickets", &id, &ticket)
        })?;
        crate::handoff::notify(&app, &core);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn queue_ticket(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    id: String,
    revision: i64,
    integrations_revision: i64,
    consent: bool,
) -> AppResult<()> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        if !consent {
            return Err(AppError::new(
                "consent_required",
                "Approve the displayed department audience before sending text.",
            ));
        }
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        core.with_store(|store| {
            if workbench::integrations(store)?.revision != integrations_revision {
                return Err(AppError::new(
                    "conflict",
                    "The destinations changed. Review the current audience before sending.",
                ));
            }
            crate::handoff::queue(store, &id, revision)
        })?;
        crate::handoff::notify(&app, &core);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn save_integrations(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    mut settings: Integrations,
) -> AppResult<Integrations> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.dispatching.load(Ordering::Acquire) {
            return Err(busy());
        }
        settings.validate()?;
        core.with_store(|store| {
            store.transaction(|store| {
                let current = workbench::integrations(store)?;
                if current.revision != settings.revision {
                    return Err(AppError::new(
                        "conflict",
                        "Connection settings changed. Reload before saving.",
                    ));
                }
                settings.revision = workbench::next_revision(settings.revision)?;
                store.save_record("integrations", "default", &settings)?;
                for mut job in store.records::<Delivery>("deliveries")? {
                    if job.state == DeliveryState::Pending
                        && !crate::handoff::authorized(&job, &settings)
                    {
                        job.state = DeliveryState::Held;
                        job.error_code = Some("authorization_changed".into());
                        job.updated_at = now_ms();
                        store.save_record("deliveries", &job.id, &job)?;
                    }
                }
                Ok(())
            })
        })?;
        crate::handoff::notify(&app, &core);
        Ok(settings)
    })
    .await
}

#[tauri::command]
pub async fn save_smtp_secret(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    password: String,
    remove: bool,
) -> AppResult<()> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.dispatching.load(Ordering::Acquire) {
            return Err(busy());
        }
        let settings = core.with_store(workbench::integrations)?;
        settings.smtp.validate()?;
        let name = crate::handoff::secret_name(&settings.smtp);
        if remove {
            crate::secrets::remove_secret(&name)?;
        } else {
            crate::secrets::save_secret(&name, password)?;
        }
        core.with_store(|store| store.note_credential(&name, !remove))?;
        crate::handoff::notify(&app, &core);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn test_smtp(window: WebviewWindow, core: State<'_, Arc<AppCore>>) -> AppResult<bool> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || {
        let settings = core.with_store(workbench::integrations)?.smtp;
        crate::handoff::transport(&settings)?.test_connection().map_err(|_| AppError::new("smtp_test_failed", "SMTP connection failed. Check the saved account, credential, TLS mode, and network. No message was sent."))
    }).await
}

#[tauri::command]
pub async fn delivery_action(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    id: String,
    action: String,
    duplicate_acknowledged: bool,
) -> AppResult<()> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        core.with_store(|store| store.transaction(|store| {
            let mut job: Delivery = store.record("deliveries", &id)?.ok_or_else(|| AppError::new("delivery_missing", "This delivery no longer exists."))?;
            if matches!(job.state, DeliveryState::Sending | DeliveryState::Submitted) { return Err(busy()); }
            match action.as_str() {
                "retry" => {
                    if !duplicate_acknowledged { return Err(AppError::new("consent_required", "A retry can duplicate an uncertain submission. Explicitly acknowledge this before retrying.")); }
                    if !crate::handoff::authorized(&job, &workbench::integrations(store)?) { return Err(AppError::new("route_revoked", "The original audience or account is no longer authorized. Restore it or cancel this handoff.")); }
                    crate::handoff::require_reviewed_intake(store, &job)?;
                    // An explicit retry starts a fresh bounded backoff budget.
                    job.state = DeliveryState::Pending; job.next_attempt = now_ms(); job.error_code = None; job.attempts = 0;
                }
                "cancel" => { job.state = DeliveryState::Cancelled; job.error_code = Some("operator_cancelled".into()); }
                _ => return Err(AppError::new("invalid_action", "This delivery action is not available.")),
            }
            job.updated_at = now_ms(); store.save_record("deliveries", &job.id, &job)?;
            if let Some(mut ticket) = store.record::<Ticket>("tickets", &job.ticket_id)? {
                ticket.revision = workbench::next_revision(ticket.revision)?; ticket.updated_at = now_ms();
                // A full history must not make a held or failed delivery impossible to cancel.
                if ticket.history.len() < 200 {
                    ticket.history.push(ReviewEvent { at: now_ms(), action: format!("delivery_{action}"), reason: format!("Operator action for delivery {}.", job.id) });
                }
                store.save_record("tickets", &ticket.id, &ticket)?;
            }
            Ok(())
        }))?;
        crate::handoff::notify(&app, &core); Ok(())
    }).await
}

fn read_text(path: &std::path::Path) -> AppResult<String> {
    let file = std::fs::File::open(path).map_err(AppError::storage)?;
    if !file.metadata().map_err(AppError::storage)?.is_file() {
        return Err(AppError::new(
            "invalid_document",
            "Select a regular local text file.",
        ));
    }
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !["txt", "md"].contains(&extension.as_str()) {
        return Err(AppError::new(
            "invalid_document",
            "Only UTF-8 .txt and .md documents are supported.",
        ));
    }
    let mut bytes = Vec::new();
    file.take((MAX_TEXT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(AppError::storage)?;
    if bytes.len() > MAX_TEXT_BYTES {
        return Err(AppError::new(
            "text_limit",
            "The text file exceeds the 200,000-byte import limit.",
        ));
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| AppError::new("invalid_document", "The document is not UTF-8 text."))?;
    let text = text.trim_start_matches('\u{feff}').to_owned();
    validate_text(&text, MAX_TEXT_BYTES)?;
    if text.trim().is_empty() {
        return Err(AppError::new("invalid_document", "The document is empty."));
    }
    Ok(text)
}

// The editor and the quote fields use LF. A note that kept CRLF could never match a quotation
// spanning two lines.
fn editor_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

fn file_title(path: &std::path::Path) -> String {
    let title = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("Imported text");
    let mut result = String::new();
    for character in title.chars().filter(|value| !value.is_control()) {
        if result.len() + character.len_utf8() > 200 {
            break;
        }
        result.push(character);
    }
    result
}

#[cfg(test)]
mod import_tests {
    use super::*;
    #[test]
    fn oversized_bom_input_is_rejected_without_truncation() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("large.txt");
        std::fs::write(
            &path,
            format!("\u{feff}{}", "x".repeat(MAX_TEXT_BYTES + 100)),
        )
        .unwrap();
        assert_eq!(read_text(&path).unwrap_err().code, "text_limit");
    }
    #[test]
    fn imported_notes_use_the_line_endings_of_the_editor() {
        assert_eq!(
            editor_newlines("One\r\nTwo\rThree\nFour"),
            "One\nTwo\nThree\nFour"
        );
    }
    #[test]
    fn a_bounded_bom_document_preserves_all_text() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("small.md");
        std::fs::write(&path, "\u{feff}Complete source text.").unwrap();
        assert_eq!(read_text(&path).unwrap(), "Complete source text.");
    }
}

#[tauri::command]
pub async fn import_text(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    destination: String,
    language: String,
) -> AppResult<bool> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        if !["notes", "knowledge"].contains(&destination.as_str()) {
            return Err(AppError::new(
                "invalid_action",
                "Select a supported import destination.",
            ));
        }
        let title = crate::native_locale::text(&core.settings()?.ui_locale, "importText");
        let Some(file) = app
            .dialog()
            .file()
            .set_title(title)
            .add_filter(
                crate::native_locale::text(&core.settings()?.ui_locale, "textFiles"),
                &["txt", "md"],
            )
            .blocking_pick_file()
        else {
            return Ok(false);
        };
        let path = file
            .into_path()
            .map_err(|_| AppError::new("invalid_document", "Select a local text file."))?;
        let text = read_text(&path)?;
        let title = file_title(&path);
        if destination == "notes" {
            let note = core.with_store(|store| {
                store.transaction(|store| {
                    let mut note = store.create_note()?;
                    note.title = title;
                    note.text = editor_newlines(&text);
                    store.update_note(note, 0)
                })
            })?;
            let _ = app.emit_to("main", "support:note", &note);
        } else {
            core.with_store(|store| crate::knowledge::import(store, title, text, language))?;
            crate::handoff::notify(&app, &core);
        }
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn search_knowledge(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    query: String,
    scope: String,
) -> AppResult<Vec<crate::knowledge::KnowledgeHit>> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || {
        let documents = core.with_store(|store| store.records("knowledge"))?;
        crate::knowledge::search(documents, &query, &scope)
    })
    .await
}

#[tauri::command]
pub async fn knowledge_action(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    id: String,
    version: u32,
    action: String,
) -> AppResult<()> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        core.with_store(|store| {
            store.transaction(|store| {
                let mut document: KnowledgeDocument =
                    store.record("knowledge", &id)?.ok_or_else(|| {
                        AppError::new("document_missing", "The document no longer exists.")
                    })?;
                if version != document.version {
                    return Err(AppError::new("conflict", "The document version changed."));
                }
                match action.as_str() {
                    "delete" => store.remove_record("knowledge", &id)?,
                    "private" | "caller_safe" => {
                        document.version = document
                            .version
                            .checked_add(1)
                            .ok_or_else(workbench::limit_error)?;
                        document.scope = action;
                        store.save_record("knowledge", &id, &document)?;
                    }
                    _ => {
                        return Err(AppError::new(
                            "invalid_action",
                            "This document action is not available.",
                        ));
                    }
                }
                Ok(())
            })
        })?;
        crate::handoff::notify(&app, &core);
        Ok(())
    })
    .await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteFlags {
    id: String,
    revision: i64,
    pinned: bool,
    archived: bool,
}

#[tauri::command]
pub async fn set_note_flags(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    flags: NoteFlags,
) -> AppResult<Note> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.note_is_busy(&flags.id) {
            return Err(busy());
        }
        let note = core.with_store(|store| {
            let mut note = store.note(&flags.id)?;
            note.pinned = flags.pinned;
            note.archived = flags.archived;
            store.update_note(note, flags.revision)
        })?;
        let _ = app.emit_to("main", "support:note", &note);
        Ok(note)
    })
    .await
}

#[tauri::command]
pub async fn delete_ticket(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    id: String,
    revision: i64,
) -> AppResult<()> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        core.with_store(|store| store.transaction(|store| {
            let ticket: Ticket = store.record("tickets", &id)?.ok_or_else(|| AppError::new("ticket_missing", "The ticket no longer exists."))?;
            if ticket.revision != revision { return Err(AppError::new("conflict", "The ticket changed.")); }
            let jobs: Vec<Delivery> = store.records::<Delivery>("deliveries")?.into_iter().filter(|job| job.ticket_id == id).collect();
            if jobs.iter().any(|job| !matches!(job.state, DeliveryState::Submitted | DeliveryState::Cancelled)) {
                return Err(AppError::new("handoff_pending", "Complete or explicitly cancel all outstanding deliveries before deleting this intake."));
            }
            for job in jobs { store.remove_record("deliveries", &job.id)?; }
            store.remove_record("tickets", &id)
        }))?;
        crate::handoff::notify(&app, &core); Ok(())
    }).await
}
