use crate::{
    commands::{blocking, check_window},
    core::AppCore,
    domain::{MAX_NOTES, MAX_TEXT_BYTES, Note, UI_LOCALES, now_ms, validate_text},
    error::{AppError, AppResult},
    storage::Store,
    workbench::{
        self, Delivery, DeliveryState, Integrations, KnowledgeDocument, ReviewEvent, Ticket,
    },
};
use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, Generate, KeyInit, Payload},
};
use argon2::Argon2;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    sync::{Arc, atomic::Ordering},
};
use tauri::{Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use zeroize::Zeroizing;

const HEADER: &[u8; 8] = b"Support\x01";
const MAX_BACKUP_BYTES: usize = 64 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct BackupData {
    version: u32,
    notes: Vec<Note>,
    tickets: Vec<Ticket>,
    documents: Vec<KnowledgeDocument>,
    deliveries: Vec<Delivery>,
    integrations: Integrations,
}

fn password_key(password: &str, salt: &[u8]) -> AppResult<Zeroizing<[u8; 32]>> {
    if password.chars().count() < 12 || password.len() > 4096 || password.contains('\0') {
        return Err(AppError::new(
            "backup_password",
            "Use a backup passphrase of at least twelve characters.",
        ));
    }
    let mut key = Zeroizing::new([0_u8; 32]);
    // Fixed Argon2id parameters prevent attacker-controlled backup headers from increasing resource cost.
    Argon2::default()
        .hash_password_into(password.as_bytes(), salt, &mut key[..])
        .map_err(AppError::internal)?;
    Ok(key)
}

fn encrypt(data: &BackupData, password: &str) -> AppResult<Vec<u8>> {
    let plaintext = Zeroizing::new(serde_json::to_vec(data).map_err(AppError::internal)?);
    if plaintext.len() > MAX_BACKUP_BYTES - 52 {
        return Err(AppError::new(
            "backup_limit",
            "The workspace exceeds the encrypted backup size limit.",
        ));
    }
    let salt = <[u8; 16]>::try_generate().map_err(AppError::internal)?;
    let key = password_key(password, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key[..]).map_err(AppError::internal)?;
    let nonce = Nonce::try_generate().map_err(AppError::internal)?;
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: &plaintext,
                aad: HEADER,
            },
        )
        .map_err(AppError::internal)?;
    let mut result = Vec::with_capacity(36 + ciphertext.len());
    result.extend_from_slice(HEADER);
    result.extend_from_slice(&salt);
    result.extend_from_slice(&nonce);
    result.extend(ciphertext);
    Ok(result)
}

fn decrypt(bytes: &[u8], password: &str) -> AppResult<BackupData> {
    if bytes.len() < 52 || bytes.len() > MAX_BACKUP_BYTES || !bytes.starts_with(HEADER) {
        return Err(AppError::new(
            "invalid_backup",
            "Select a supported Support encrypted backup.",
        ));
    }
    let key = password_key(password, &bytes[8..24])?;
    let cipher = Aes256Gcm::new_from_slice(&key[..]).map_err(AppError::internal)?;
    let nonce = Nonce::try_from(&bytes[24..36]).map_err(AppError::internal)?;
    let plaintext = Zeroizing::new(cipher.decrypt(&nonce, Payload { msg: &bytes[36..], aad: HEADER })
        .map_err(|_| AppError::new("backup_unlock_failed", "The passphrase is incorrect or the backup is damaged. No local data was changed."))?);
    let data: BackupData = serde_json::from_slice(&plaintext)
        .map_err(|_| AppError::new("invalid_backup", "The backup contains invalid records."))?;
    validate(&data)?;
    Ok(data)
}

fn validate_timestamp(value: i64) -> AppResult<()> {
    // JavaScript date formatting must never receive an out-of-range imported timestamp.
    if !(0..=8_640_000_000_000_000).contains(&value) {
        return Err(AppError::new(
            "invalid_backup",
            "A backup timestamp is outside the supported range.",
        ));
    }
    Ok(())
}

fn validate(data: &BackupData) -> AppResult<()> {
    if data.version != 1
        || data.notes.len() > MAX_NOTES
        || data.tickets.len() > 1000
        || data.documents.len() > 100
        || data.deliveries.len() > 1000
    {
        return Err(AppError::new(
            "invalid_backup",
            "The backup version or record count is not supported.",
        ));
    }
    data.integrations.validate()?;
    for note in &data.notes {
        validate_text(&note.title, 200)?;
        validate_text(&note.text, MAX_TEXT_BYTES)?;
        validate_text(&note.ai_text, crate::domain::MAX_AI_OUTPUT_BYTES)?;
        validate_timestamp(note.created_at)?;
        validate_timestamp(note.updated_at)?;
        if let Some(source) = &note.ai_source {
            validate_text(source, 2_000)?;
        }
        if let Some(warning) = &note.warning {
            validate_text(warning, 2_000)?;
        }
        if uuid::Uuid::parse_str(&note.id).is_err()
            || !(0..9_007_199_254_740_991).contains(&note.revision)
        {
            return Err(AppError::new(
                "invalid_backup",
                "A note record has an invalid identity or revision.",
            ));
        }
    }
    for document in &data.documents {
        validate_timestamp(document.created_at)?;
        validate_text(&document.title, 200)?;
        validate_text(&document.text, MAX_TEXT_BYTES)?;
        if uuid::Uuid::parse_str(&document.id).is_err()
            || document.version == 0
            || document.version == u32::MAX
            || !crate::domain::SPEECH_LANGUAGES.contains(&document.language.as_str())
            || document.language == "multi"
            || !["private", "caller_safe"].contains(&document.scope.as_str())
            || document.source_hash != crate::domain::hex(&Sha256::digest(document.text.as_bytes()))
        {
            return Err(AppError::new(
                "invalid_backup",
                "A knowledge record failed validation.",
            ));
        }
    }
    for ticket in &data.tickets {
        validate_timestamp(ticket.created_at)?;
        validate_timestamp(ticket.updated_at)?;
        if ticket.review_reasons.len() > 200 {
            return Err(AppError::new(
                "invalid_backup",
                "An intake contains too many review reasons.",
            ));
        }
        for reason in &ticket.review_reasons {
            validate_text(reason, 2_000)?;
        }
        for event in &ticket.history {
            validate_timestamp(event.at)?;
            validate_text(&event.action, 80)?;
            validate_text(&event.reason, 2_000)?;
        }
        validate_text(&ticket.title, 200)?;
        validate_text(&ticket.transcript, MAX_TEXT_BYTES)?;
        if uuid::Uuid::parse_str(&ticket.id).is_err()
            || uuid::Uuid::parse_str(&ticket.note_id).is_err()
            || !(0..9_007_199_254_740_990).contains(&ticket.revision)
            || !(0..9_007_199_254_740_991).contains(&ticket.note_revision)
            || ticket.history.len() > 200
            || !UI_LOCALES.contains(&ticket.report_language.as_str())
            || ticket.requests.is_empty()
            || ticket.requests.len() > 20
        {
            return Err(AppError::new(
                "invalid_backup",
                "An intake record failed validation.",
            ));
        }
        for request in &ticket.requests {
            validate_text(&request.statement, 8000)?;
            validate_text(&request.summary, 8000)?;
            if request.statement.is_empty()
                || !ticket.transcript.contains(&request.statement)
                || !workbench::INTENTS.contains(&request.category.as_str())
            {
                return Err(AppError::new(
                    "invalid_backup",
                    "A request has no matching source evidence.",
                ));
            }
        }
    }
    for job in &data.deliveries {
        validate_timestamp(job.created_at)?;
        validate_timestamp(job.updated_at)?;
        validate_timestamp(job.next_attempt)?;
        validate_text(&job.department, 200)?;
        if let Some(code) = &job.error_code {
            validate_text(code, 200)?;
        }
        job.smtp.validate()?;
        workbench::validate_address(&job.recipient)?;
        validate_text(&job.body, 200_000)?;
        validate_text(&job.subject, 500)?;
        if uuid::Uuid::parse_str(&job.id).is_err()
            || uuid::Uuid::parse_str(&job.ticket_id).is_err()
            || uuid::Uuid::parse_str(&job.department_id).is_err()
            || job.attempts == u32::MAX
            || !["to", "cc"].contains(&job.recipient_kind.as_str())
            || job.audience_to.is_empty()
            || job.audience_to.len() + job.audience_cc.len() > 30
            || job.message_id != format!("<support.{}@support.local>", job.id)
        {
            return Err(AppError::new(
                "invalid_backup",
                "A delivery record failed validation.",
            ));
        }
        for recipient in job.audience_to.iter().chain(&job.audience_cc) {
            workbench::validate_address(recipient)?;
        }
        if !job.audience_to.contains(&job.recipient) && !job.audience_cc.contains(&job.recipient) {
            return Err(AppError::new(
                "invalid_backup",
                "A delivery recipient is outside its audience.",
            ));
        }
    }
    Ok(())
}

fn snapshot(store: &Store) -> AppResult<BackupData> {
    Ok(BackupData {
        version: 1,
        notes: store.notes()?,
        tickets: store.records("tickets")?,
        documents: store.records("knowledge")?,
        deliveries: store.records("deliveries")?,
        integrations: workbench::integrations(store)?,
    })
}

fn restore(store: &Store, data: BackupData) -> AppResult<usize> {
    store.transaction(|store| {
        let mut imported = 0;
        for note in data.notes {
            imported += usize::from(store.import_note(&note)?);
        }
        // Count each namespace once: decrypting it per imported row is quadratic under the
        // store lock. Knowledge is also deduplicated by hash and language, as on import.
        let existing = store.records::<KnowledgeDocument>("knowledge")?;
        let mut documents = existing.len();
        let mut sources: std::collections::HashSet<(String, String)> = existing
            .into_iter()
            .map(|document| (document.source_hash, document.language))
            .collect();
        for document in data.documents {
            if store
                .record::<KnowledgeDocument>("knowledge", &document.id)?
                .is_none()
                && sources.insert((document.source_hash.clone(), document.language.clone()))
            {
                if documents >= 100 {
                    return Err(workbench::limit_error());
                }
                store.insert_record("knowledge", &document.id, &document)?;
                documents += 1;
                imported += 1;
            }
        }
        let mut imported_tickets = std::collections::HashSet::new();
        let mut tickets = store.record_ids("tickets")?.len();
        for mut ticket in data.tickets {
            if store.record::<Ticket>("tickets", &ticket.id)?.is_none() {
                if tickets >= 1000 {
                    return Err(workbench::limit_error());
                }
                imported_tickets.insert(ticket.id.clone());
                ticket.reviewed = false;
                ticket.updated_at = now_ms();
                ticket.revision = workbench::next_revision(ticket.revision)?;
                // Preserve prior evidence at capacity; revision and review state still change.
                if ticket.history.len() < 200 {
                    ticket.history.push(ReviewEvent {
                        at: now_ms(),
                        action: "restored".into(),
                        reason: "Imported from an encrypted backup; local review is required."
                            .into(),
                    });
                }
                store.insert_record("tickets", &ticket.id, &ticket)?;
                tickets += 1;
                imported += 1;
            }
        }
        let mut deliveries = store.record_ids("deliveries")?.len();
        for mut job in data.deliveries {
            // Never attach imported operations to a pre-existing local ticket with the same identity.
            if imported_tickets.contains(&job.ticket_id)
                && store.record::<Delivery>("deliveries", &job.id)?.is_none()
            {
                if deliveries >= 1000 {
                    return Err(workbench::limit_error());
                }
                if job.state != DeliveryState::Submitted {
                    job.state = DeliveryState::Held;
                    job.error_code = Some("backup_restored".into());
                }
                job.updated_at = now_ms();
                store.insert_record("deliveries", &job.id, &job)?;
                deliveries += 1;
                imported += 1;
            }
        }
        let mut config = workbench::integrations(store)?;
        if config.smtp.host.is_empty() {
            config.smtp = data.integrations.smtp;
            config.smtp.enabled = false;
        }
        for mut department in data.integrations.departments {
            if !config
                .departments
                .iter()
                .any(|item| item.id == department.id)
            {
                department.enabled = false;
                config.departments.push(department);
            }
        }
        config.validate()?;
        config.revision = workbench::next_revision(config.revision)?;
        store.save_record("integrations", "default", &config)?;
        Ok(imported)
    })
}

#[tauri::command]
pub async fn export_backup(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    password: String,
) -> AppResult<bool> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        let password = Zeroizing::new(password);
        let bytes = encrypt(&core.with_store(snapshot)?, &password)?;
        let title = crate::native_locale::text(&core.settings()?.ui_locale, "exportBackup");
        let Some(file) = app
            .dialog()
            .file()
            .set_title(title)
            .set_file_name("support-backup.support")
            .add_filter(
                crate::native_locale::text(&core.settings()?.ui_locale, "encryptedBackupFiles"),
                &["support"],
            )
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = file
            .into_path()
            .map_err(|_| AppError::new("export_failed", "Select a local destination."))?;
        let parent = path
            .parent()
            .ok_or_else(|| AppError::new("export_failed", "Select a local destination."))?;
        // Temporary files contain ciphertext only, never the serialized plaintext workspace.
        let mut file = tempfile::NamedTempFile::new_in(parent).map_err(AppError::storage)?;
        file.write_all(&bytes).map_err(AppError::storage)?;
        file.as_file().sync_all().map_err(AppError::storage)?;
        file.persist(&path).map_err(AppError::storage)?;
        #[cfg(unix)]
        std::fs::File::open(parent)
            .and_then(|directory| directory.sync_all())
            .map_err(AppError::storage)?;
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn restore_backup(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    password: String,
) -> AppResult<Option<usize>> {
    check_window(&window)?;
    let app = window.app_handle().clone();
    let core = core.inner().clone();
    blocking(move || {
        let password = Zeroizing::new(password);
        let title = crate::native_locale::text(&core.settings()?.ui_locale, "restoreBackup");
        let Some(file) = app
            .dialog()
            .file()
            .set_title(title)
            .add_filter(
                crate::native_locale::text(&core.settings()?.ui_locale, "encryptedBackupFiles"),
                &["support"],
            )
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = file
            .into_path()
            .map_err(|_| AppError::new("invalid_backup", "Select a local encrypted backup."))?;
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .map_err(AppError::storage)?
            .take((MAX_BACKUP_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(AppError::storage)?;
        let data = decrypt(&bytes, &password)?;
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.recorder.snapshot().is_active()
            || core.dispatching.load(Ordering::Acquire)
            || core.ai_job.lock().map_err(AppError::internal)?.is_some()
        {
            return Err(AppError::new(
                "busy",
                "Stop active jobs before restoring a backup.",
            ));
        }
        let count = core.with_store(|store| restore(store, data))?;
        let _ = app.emit_to("main", "support:reload", ());
        crate::handoff::notify(&app, &core);
        Ok(Some(count))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn data() -> BackupData {
        BackupData {
            version: 1,
            notes: vec![Note::new()],
            tickets: vec![],
            documents: vec![],
            deliveries: vec![],
            integrations: Integrations::default(),
        }
    }
    #[test]
    fn a_full_review_history_roundtrips_without_losing_evidence() {
        let store = Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
        let mut note = store.create_note().unwrap();
        note.text = "Please call back.".into();
        let note = store.update_note(note, 0).unwrap();
        let mut ticket = workbench::create_ticket(
            &store,
            workbench::CreateTicket {
                note_id: note.id,
                note_revision: note.revision,
                report_language: "en".into(),
                requests: vec![workbench::IntakeRequest {
                    category: "callback_request".into(),
                    statement: "Please call back.".into(),
                    summary: "Callback requested.".into(),
                }],
            },
        )
        .unwrap();
        ticket.history = (0..200)
            .map(|i| ReviewEvent {
                at: now_ms(),
                action: "reviewed".into(),
                reason: format!("Evidence review {i}"),
            })
            .collect();
        ticket.reviewed = true;
        store.save_record("tickets", &ticket.id, &ticket).unwrap();
        let bytes = encrypt(&snapshot(&store).unwrap(), "a strong test passphrase").unwrap();
        let restored = Store::open(std::path::Path::new(":memory:"), &[8; 32]).unwrap();
        restore(
            &restored,
            decrypt(&bytes, "a strong test passphrase").unwrap(),
        )
        .unwrap();
        let imported: Ticket = restored.record("tickets", &ticket.id).unwrap().unwrap();
        assert!(!imported.reviewed);
        assert_eq!(imported.history.len(), 200);
        assert_eq!(imported.history[0].reason, "Evidence review 0");
    }
    #[test]
    fn invalid_note_dates_and_revisions_are_rejected() {
        let mut original = data();
        original.notes[0].created_at = i64::MAX;
        assert!(validate(&original).is_err());
        original.notes[0].created_at = now_ms();
        original.notes[0].revision = i64::MAX;
        assert!(validate(&original).is_err());
    }
    #[test]
    fn oversized_note_fields_are_rejected_before_restore() {
        let mut original = data();
        original.notes[0].title = "x".repeat(201);
        assert!(validate(&original).is_err());
    }
    #[test]
    fn portable_backup_uses_a_separate_passphrase_key() {
        let original = data();
        let bytes = encrypt(&original, "a strong test passphrase").unwrap();
        let recovered = decrypt(&bytes, "a strong test passphrase").unwrap();
        assert_eq!(original.notes[0].id, recovered.notes[0].id);
        assert!(decrypt(&bytes, "a different passphrase").is_err());
    }
    #[test]
    fn tampering_is_rejected_before_restore() {
        let mut bytes = encrypt(&data(), "a strong test passphrase").unwrap();
        let index = bytes.len() - 1;
        bytes[index] ^= 1;
        assert!(decrypt(&bytes, "a strong test passphrase").is_err());
    }
    #[test]
    fn plaintext_is_not_present_in_an_export() {
        let mut original = data();
        original.notes[0].text = "sensitive-customer-example".into();
        let bytes = encrypt(&original, "a strong test passphrase").unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("sensitive-customer-example"));
    }
    #[test]
    fn restore_is_additive_and_idempotent() {
        let store = Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
        let original = data();
        let bytes = encrypt(&original, "a strong test passphrase").unwrap();
        assert_eq!(
            restore(&store, decrypt(&bytes, "a strong test passphrase").unwrap()).unwrap(),
            1
        );
        assert_eq!(
            restore(&store, decrypt(&bytes, "a strong test passphrase").unwrap()).unwrap(),
            0
        );
        assert_eq!(store.notes().unwrap().len(), 1);
    }
}
