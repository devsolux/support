use crate::{
    commands::{blocking, check_window},
    core::AppCore,
    error::AppResult,
    telephony::{
        self,
        model::{self, error},
        numbers,
    },
};
use std::sync::Arc;
use tauri::{State, WebviewWindow};

#[tauri::command]
pub fn telephony_profiles(window: WebviewWindow) -> AppResult<Vec<model::ProviderProfile>> {
    check_window(&window)?;
    Ok(model::profiles())
}
#[tauri::command]
pub async fn telephony_snapshot(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
) -> AppResult<telephony::Snapshot> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || {
        let settings = core.with_store(|s| s.telephony())?;
        core.telephony.snapshot(settings)
    })
    .await
}
#[tauri::command]
pub async fn telephony_check(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    request: telephony::CheckRequest,
) -> AppResult<telephony::CheckSnapshot> {
    check_window(&window)?;
    telephony::start_check(core.inner().clone(), request).await
}
// Async so a Save holding the telephony state across a keychain write cannot block the
// main thread while the user presses Cancel.
#[tauri::command]
pub async fn telephony_cancel(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    request_id: String,
) -> AppResult<()> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || core.telephony.cancel(&request_id)).await
}
#[tauri::command]
pub async fn telephony_commit(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    request_id: String,
    receipt: String,
) -> AppResult<model::CommitResult> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || telephony::commit(&core, &request_id, &receipt, &telephony::OsVault)).await
}
#[tauri::command]
pub async fn telephony_disable(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    id: String,
    revision: u64,
    remove: bool,
) -> AppResult<()> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || {
        telephony::disable_or_remove(&core, &id, revision, remove, &telephony::OsVault)
    })
    .await
}
#[tauri::command]
pub fn phone_normalize(
    window: WebviewWindow,
    input: String,
    region: Option<String>,
) -> AppResult<String> {
    check_window(&window)?;
    numbers::normalize(&input, region.as_deref())
}
#[tauri::command]
pub async fn phone_save(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    edit: numbers::PhoneEdit,
    normalized: String,
    revision: u64,
) -> AppResult<numbers::PhoneNumber> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core
            .operations
            .lock()
            .map_err(crate::error::AppError::internal)?;
        core.with_store(|store| {
            store.transaction(|store| {
                let mut settings = store.telephony()?;
                if settings.revision != revision {
                    return Err(error("sip_revision"));
                }
                if settings.numbers.len() >= numbers::MAX_NUMBERS
                    && !settings.numbers.iter().any(|n| n.edit.id == edit.id)
                {
                    return Err(error("phone_import_limit"));
                }
                let number = edit.validate(&settings)?;
                if number.e164 != normalized {
                    return Err(error("phone_normalize_first"));
                }
                settings.numbers.retain(|n| n.edit.id != number.edit.id);
                settings.numbers.push(number.clone());
                settings.revision += 1;
                store.save_telephony(&settings)?;
                Ok(number)
            })
        })
    })
    .await
}
#[tauri::command]
pub async fn phone_remove(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    id: String,
    revision: u64,
) -> AppResult<()> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || {
        let _gate = core
            .operations
            .lock()
            .map_err(crate::error::AppError::internal)?;
        core.with_store(|store| {
            store.transaction(|store| {
                let mut settings = store.telephony()?;
                if settings.revision != revision {
                    return Err(error("sip_revision"));
                }
                settings.numbers.retain(|n| n.edit.id != id);
                settings.revision += 1;
                store.save_telephony(&settings)
            })
        })
    })
    .await
}
#[tauri::command]
pub async fn phone_import_preview(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    input: String,
) -> AppResult<numbers::ImportPreview> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || core.with_store(|s| numbers::preview(&input, &s.telephony()?))).await
}
#[tauri::command]
pub async fn phone_import_commit(
    window: WebviewWindow,
    core: State<'_, Arc<AppCore>>,
    input: String,
    revision: u64,
    request_id: String,
) -> AppResult<u64> {
    check_window(&window)?;
    let core = core.inner().clone();
    blocking(move || {
        if uuid::Uuid::parse_str(&request_id).is_err() {
            return Err(error("phone_import_format"));
        }
        let _gate = core
            .operations
            .lock()
            .map_err(crate::error::AppError::internal)?;
        core.with_store(|store| {
            store.transaction(|store| {
                use sha2::{Digest, Sha256};
                let digest = crate::domain::hex(&Sha256::digest(input.as_bytes()));
                if let Some((hash, saved_revision)) =
                    store.record::<(String, u64)>("phone-imports", &request_id)?
                {
                    return if hash == digest {
                        Ok(saved_revision)
                    } else {
                        Err(error("sip_revision"))
                    };
                }
                // Idempotency covers recent retries only. Evict the oldest entries by revision
                // instead of refusing every import after the hundredth.
                let ids = store.record_ids("phone-imports")?;
                if ids.len() >= 100 {
                    let mut entries = Vec::with_capacity(ids.len());
                    for id in ids {
                        if let Some((_, saved)) =
                            store.record::<(String, u64)>("phone-imports", &id)?
                        {
                            entries.push((saved, id));
                        }
                    }
                    entries.sort();
                    for (_, id) in entries.iter().take(entries.len().saturating_sub(99)) {
                        store.remove_record("phone-imports", id)?;
                    }
                }
                let mut settings = store.telephony()?;
                if settings.revision != revision {
                    return Err(error("sip_revision"));
                }
                let preview = numbers::preview(&input, &settings)?;
                if preview.rows.iter().any(|r| r.error.is_some()) {
                    return Err(error("phone_import_format"));
                }
                settings
                    .numbers
                    .extend(preview.rows.into_iter().filter_map(|r| r.number));
                settings.revision += 1;
                store.save_telephony(&settings)?;
                store.save_record("phone-imports", &request_id, &(digest, settings.revision))?;
                Ok(settings.revision)
            })
        })
    })
    .await
}
