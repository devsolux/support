pub mod model;
pub mod numbers;
mod signaling;
#[cfg(test)]
mod tests;

use crate::{
    core::AppCore,
    error::{AppError, AppResult},
    secrets,
};
use model::{
    CommitResult, DeliveryMode, SavedTrunk, SecretEdit, TelephonySettings, TrunkConfig, error,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, atomic::Ordering},
    time::{Duration, Instant, SystemTime},
};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

const CHECK_TTL: Duration = Duration::from_secs(90);
#[derive(Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CheckPhase {
    Checking,
    Checked,
    Failed,
    Cancelled,
    Expired,
    Saved,
    SaveFailed,
}
#[derive(Clone, Serialize)]
pub struct CheckSnapshot {
    pub request_id: String,
    pub trunk_id: String,
    pub phase: CheckPhase,
    pub code: Option<String>,
    pub duration_ms: u64,
    pub receipt: Option<String>,
}
struct Draft {
    config: TrunkConfig,
    base_revision: u64,
    secret: Option<Zeroizing<String>>,
    token: CancellationToken,
    created: Instant,
    deadline: Instant,
    snapshot: CheckSnapshot,
    session: Option<Arc<signaling::Session>>,
}
#[derive(Default)]
struct State {
    drafts: HashMap<String, Draft>,
    active: HashMap<String, Arc<signaling::Session>>,
    last_check: Option<Instant>,
}
#[derive(Default)]
pub struct Supervisor {
    state: Mutex<State>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CheckRequest {
    pub request_id: String,
    pub base_revision: u64,
    pub config: TrunkConfig,
    pub secret: SecretEdit,
    pub registration_risk_accepted: bool,
}
#[derive(Serialize)]
pub struct TrunkSnapshot {
    pub config: TrunkConfig,
    pub checked_at: i64,
    pub credential_present: bool,
    pub signaling: bool,
    pub media: bool,
    pub admission: bool,
    pub blockers: Vec<String>,
}
#[derive(Serialize)]
pub struct Snapshot {
    pub revision: u64,
    pub trunks: Vec<TrunkSnapshot>,
    pub numbers: Vec<numbers::PhoneNumber>,
    pub checks: Vec<CheckSnapshot>,
}

// Only these phases own a pending check. A Saved draft's token is the parent of a live
// runtime session, and finished drafts keep their result codes until they age out.
fn in_progress(phase: &CheckPhase) -> bool {
    matches!(
        phase,
        CheckPhase::Checking | CheckPhase::Checked | CheckPhase::SaveFailed
    )
}

impl Supervisor {
    fn invalidate_pending(state: &mut State, except: Option<&str>) {
        for (id, other) in state.drafts.iter_mut() {
            if Some(id.as_str()) != except && in_progress(&other.snapshot.phase) {
                other.token.cancel();
                other.secret = None;
                other.session = None;
                other.snapshot.receipt = None;
                other.snapshot.phase = CheckPhase::Expired;
            }
        }
    }
    fn expire(state: &mut State) {
        let now = Instant::now();
        for draft in state.drafts.values_mut() {
            if now >= draft.deadline && in_progress(&draft.snapshot.phase) {
                draft.token.cancel();
                draft.secret = None;
                draft.session = None;
                draft.snapshot.phase = CheckPhase::Expired;
                draft.snapshot.receipt = None;
            }
        }
        state
            .drafts
            .retain(|_, d| now.duration_since(d.created) < Duration::from_secs(300));
    }
    pub fn snapshot(&self, settings: TelephonySettings) -> AppResult<Snapshot> {
        let mut state = self.state.lock().map_err(AppError::internal)?;
        Self::expire(&mut state);
        Ok(Snapshot {
            revision: settings.revision,
            numbers: settings.numbers,
            trunks: settings
                .trunks
                .into_iter()
                .map(|t| {
                    let signaling = state
                        .active
                        .get(&t.config.id)
                        .is_some_and(|s| s.signaling_healthy());
                    let mut blockers = vec!["sip_voice_unavailable".into()];
                    if !t.config.enabled {
                        blockers.push("sip_disabled".into());
                    }
                    if !signaling {
                        blockers.push("sip_signaling_unverified".into());
                    }
                    TrunkSnapshot {
                        credential_present: t.secret_ref.is_some(),
                        config: t.config,
                        checked_at: t.checked_at,
                        signaling,
                        media: false,
                        admission: false,
                        blockers,
                    }
                })
                .collect(),
            checks: state.drafts.values().map(|d| d.snapshot.clone()).collect(),
        })
    }
    pub fn cancel(&self, request_id: &str) -> AppResult<()> {
        let mut state = self.state.lock().map_err(AppError::internal)?;
        if let Some(draft) = state.drafts.get_mut(request_id) {
            if draft.snapshot.phase == CheckPhase::Saved {
                return Ok(());
            }
            draft.token.cancel();
            draft.session = None;
            draft.secret = None;
            draft.snapshot.phase = CheckPhase::Cancelled;
            draft.snapshot.receipt = None;
        }
        Ok(())
    }
    pub fn shutdown(&self) {
        if let Ok(mut state) = self.state.lock() {
            for d in state.drafts.values() {
                d.token.cancel();
            }
            for session in state.active.values() {
                session.token.cancel();
            }
            state.drafts.clear();
            state.active.clear();
        }
    }
}

pub async fn start_check(core: Arc<AppCore>, request: CheckRequest) -> AppResult<CheckSnapshot> {
    // Validate every field before reading credentials, reserving a socket, or sending traffic.
    let config = request.config.normalized()?;
    if uuid::Uuid::parse_str(&request.request_id).is_err() {
        return Err(error("sip_invalid_config"));
    }
    if config.mode == DeliveryMode::Registration && !request.registration_risk_accepted {
        return Err(error("sip_registration_approval"));
    }
    let _operation = core.operations.lock().map_err(AppError::internal)?;
    let settings = core.with_store(|s| s.telephony())?;
    if settings.revision != request.base_revision {
        return Err(error("sip_revision"));
    }
    let old = settings.trunks.iter().find(|t| t.config.id == config.id);
    if old.is_none() && settings.trunks.len() >= model::MAX_TRUNKS {
        return Err(error("sip_limit"));
    }
    if settings.trunks.iter().any(|t| {
        t.config.enabled
            && (t.config.id == config.id
                || t.config.bind == config.bind
                || (config.mode == DeliveryMode::Registration
                    && t.config.account_key() == config.account_key()))
    }) {
        return Err(error("sip_in_use"));
    }
    let secret = match request.secret {
        SecretEdit::Replace { value } => {
            let value = Zeroizing::new(value);
            if value.is_empty() || value.len() > 1024 || value.chars().any(char::is_control) {
                return Err(error("sip_secret"));
            }
            Some(value)
        }
        SecretEdit::Keep => old
            .and_then(|t| t.secret_ref.as_deref())
            .map(secrets::read_secret)
            .transpose()?,
        SecretEdit::Clear => None,
    };
    if (config.mode == DeliveryMode::Registration) != secret.is_some() {
        return Err(error("sip_secret"));
    }
    let token = CancellationToken::new();
    let snapshot = CheckSnapshot {
        request_id: request.request_id.clone(),
        trunk_id: config.id.clone(),
        phase: CheckPhase::Checking,
        code: None,
        duration_ms: 0,
        receipt: None,
    };
    {
        let mut state = core.telephony.state.lock().map_err(AppError::internal)?;
        Supervisor::expire(&mut state);
        if state.drafts.contains_key(&request.request_id) {
            return Err(error("sip_revision"));
        }
        if state
            .last_check
            .is_some_and(|t| t.elapsed() < Duration::from_secs(2))
        {
            return Err(error("sip_rate_limit"));
        }
        if state.drafts.values().any(|d| {
            in_progress(&d.snapshot.phase)
                && (d.config.id == config.id
                    || d.config.bind == config.bind
                    || (config.mode == DeliveryMode::Registration
                        && d.config.account_key() == config.account_key()))
        }) {
            return Err(error("sip_in_use"));
        }
        // Snapshots carry at most 16 checks (the frontend validates that bound). Evict the
        // oldest finished draft rather than refusing checks until finished ones age out.
        if state.drafts.len() >= 16 {
            let oldest = state
                .drafts
                .iter()
                .filter(|(_, d)| !in_progress(&d.snapshot.phase))
                .min_by_key(|(_, d)| d.created)
                .map(|(id, _)| id.clone());
            match oldest {
                Some(id) => {
                    state.drafts.remove(&id);
                }
                None => return Err(error("sip_limit")),
            }
        }
        state.last_check = Some(Instant::now());
        state.drafts.insert(
            request.request_id.clone(),
            Draft {
                config: config.clone(),
                base_revision: request.base_revision,
                secret: secret.clone(),
                token: token.clone(),
                created: Instant::now(),
                deadline: Instant::now() + CHECK_TTL,
                snapshot: snapshot.clone(),
                session: None,
            },
        );
    }
    drop(_operation);
    tokio::spawn(async move {
        let work = async {
            let session = signaling::Session::open(
                config,
                secret.as_deref().map(String::as_str),
                token.child_token(),
            )
            .await?;
            session.check().await?;
            Ok::<_, AppError>(session)
        };
        let result = tokio::select! {
            _ = token.cancelled() => Err(error("sip_cancelled")),
            result = tokio::time::timeout(CHECK_TTL, work) => result.unwrap_or_else(|_| Err(error("sip_timeout"))),
        };
        if let Ok(mut state) = core.telephony.state.lock()
            && let Some(draft) = state.drafts.get_mut(&request.request_id)
        {
            if draft.snapshot.phase != CheckPhase::Checking || token.is_cancelled() {
                return;
            }
            draft.snapshot.duration_ms =
                draft.created.elapsed().as_millis().min(u64::MAX as u128) as u64;
            match result {
                Ok(session) if Instant::now() < draft.deadline => {
                    draft.session = Some(session);
                    draft.snapshot.phase = CheckPhase::Checked;
                    draft.snapshot.receipt = Some(uuid::Uuid::new_v4().to_string());
                }
                result => {
                    draft.snapshot.phase = CheckPhase::Failed;
                    draft.snapshot.code =
                        Some(result.err().map_or("sip_expired", |e| e.code).into());
                    draft.secret = None;
                    token.cancel();
                }
            }
        }
    });
    Ok(snapshot)
}

// OS credentials and SQLite are separate durability domains. Journal references BEFORE
// creating a keychain entry; recovery removes only unreferenced entries owned by Support.
#[derive(Clone, Serialize, Deserialize)]
struct SecretJournal {
    id: String,
    staged: String,
    retired: Option<String>,
}
pub trait Vault {
    fn put(&self, name: &str, value: &str) -> AppResult<()>;
    fn delete(&self, name: &str) -> AppResult<()>;
}
pub struct OsVault;
impl Vault for OsVault {
    fn put(&self, name: &str, value: &str) -> AppResult<()> {
        secrets::save_secret(name, value.into())
    }
    fn delete(&self, name: &str) -> AppResult<()> {
        secrets::remove_secret(name)
    }
}
// Best effort per journal: an entry whose keychain delete fails stays journaled for a later
// attempt, without blocking cleanup of the others. The first failure is returned.
pub fn recover(store: &crate::storage::Store, vault: &dyn Vault) -> AppResult<()> {
    let settings = store.telephony()?;
    let mut first_error = None;
    for journal in store.records::<SecretJournal>("sip-secret-journal")? {
        let mut cleaned = true;
        for name in [Some(journal.staged.as_str()), journal.retired.as_deref()]
            .into_iter()
            .flatten()
        {
            if !settings
                .trunks
                .iter()
                .any(|t| t.secret_ref.as_deref() == Some(name))
                && let Err(e) = vault.delete(name)
            {
                cleaned = false;
                first_error.get_or_insert(e);
            }
        }
        if cleaned {
            store.remove_record("sip-secret-journal", &journal.id)?;
        }
    }
    first_error.map_or(Ok(()), Err)
}
pub fn commit(
    core: &AppCore,
    request_id: &str,
    receipt: &str,
    vault: &dyn Vault,
) -> AppResult<CommitResult> {
    let _operation = core.operations.lock().map_err(AppError::internal)?;
    let mut state = core.telephony.state.lock().map_err(AppError::internal)?;
    Supervisor::expire(&mut state);
    let settings = core.with_store(|s| s.telephony())?;
    // Idempotency is scoped to the opaque receipt too, including after a lost IPC response.
    let draft = state
        .drafts
        .get_mut(request_id)
        .ok_or_else(|| error("sip_receipt"))?;
    if draft.snapshot.receipt.as_deref() != Some(receipt) {
        return Err(error("sip_receipt"));
    }
    if draft.snapshot.phase == CheckPhase::Saved {
        return settings
            .commits
            .iter()
            .find(|c| c.request_id == request_id)
            .cloned()
            .ok_or_else(|| error("sip_receipt"));
    }
    if !matches!(
        draft.snapshot.phase,
        CheckPhase::Checked | CheckPhase::SaveFailed
    ) || draft.token.is_cancelled()
        || Instant::now() >= draft.deadline
    {
        return Err(error("sip_receipt"));
    }
    if draft.base_revision != settings.revision {
        return Err(error("sip_revision"));
    }
    let session = draft
        .session
        .clone()
        .filter(|s| s.signaling_healthy())
        .ok_or_else(|| error("sip_expired"))?;
    draft.config.clone().normalized()?;
    let result = core.with_store(|store| {
        commit_store(
            store,
            settings,
            request_id,
            &draft.config,
            draft.secret.as_deref().map(String::as_str),
            vault,
        )
    });
    match result {
        Ok(result) => {
            let id = draft.config.id.clone();
            let enabled = draft.config.enabled;
            draft.snapshot.phase = CheckPhase::Saved;
            draft.secret = None;
            // Move the tested flow to runtime ownership. Cancelling a settings draft after this
            // point cannot tear down the saved registration.
            session.saved.store(true, Ordering::Release);
            draft.session = None;
            if enabled {
                state.active.insert(id, session);
            }
            Supervisor::invalidate_pending(&mut state, Some(request_id));
            Ok(result)
        }
        Err(e) => {
            draft.snapshot.phase = CheckPhase::SaveFailed;
            Err(e)
        }
    }
}
fn commit_store(
    store: &crate::storage::Store,
    mut settings: TelephonySettings,
    request_id: &str,
    config: &TrunkConfig,
    secret: Option<&str>,
    vault: &dyn Vault,
) -> AppResult<CommitResult> {
    let retired = settings
        .trunks
        .iter()
        .find(|t| t.config.id == config.id)
        .and_then(|t| t.secret_ref.clone());
    let journal = SecretJournal {
        id: uuid::Uuid::new_v4().to_string(),
        staged: format!("sip-{}", uuid::Uuid::new_v4()),
        retired,
    };
    store.save_record("sip-secret-journal", &journal.id, &journal)?;
    if let Some(secret) = secret {
        vault.put(&journal.staged, secret)?;
    }
    let saved = SavedTrunk {
        config: config.clone(),
        checked_at: crate::domain::now_ms(),
        secret_ref: secret.map(|_| journal.staged.clone()),
    };
    settings.trunks.retain(|t| t.config.id != config.id);
    settings.trunks.push(saved);
    for number in &mut settings.numbers {
        if number.edit.trunk_id == config.id {
            number.observed_at = None;
            number.edit.enabled = false;
        }
    }
    settings.revision += 1;
    let result = CommitResult {
        request_id: request_id.into(),
        trunk_id: config.id.clone(),
        revision: settings.revision,
    };
    settings.commits.push(result.clone());
    if settings.commits.len() > 32 {
        settings.commits.remove(0);
    }
    store.transaction(|store| {
        if store.telephony()?.revision + 1 != settings.revision {
            return Err(error("sip_revision"));
        }
        store.save_telephony(&settings)
    })?;
    // Cleanup failures are recoverable, and must not turn a durable successful commit into
    // an apparent failed save. The encrypted journal remains until cleanup succeeds.
    let _ = recover(store, vault);
    Ok(result)
}

pub fn disable_or_remove(
    core: &AppCore,
    id: &str,
    revision: u64,
    remove: bool,
    vault: &dyn Vault,
) -> AppResult<()> {
    let _operation = core.operations.lock().map_err(AppError::internal)?;
    let mut state = core.telephony.state.lock().map_err(AppError::internal)?;
    core.with_store(|store| {
        store.transaction(|store| {
            let mut settings = store.telephony()?;
            if settings.revision != revision {
                return Err(error("sip_revision"));
            }
            let trunk = settings
                .trunks
                .iter_mut()
                .find(|t| t.config.id == id)
                .ok_or_else(|| error("phone_trunk"))?;
            trunk.config.enabled = false;
            if remove {
                if settings.numbers.iter().any(|n| n.edit.trunk_id == id) {
                    return Err(error("phone_trunk_in_use"));
                }
                if let Some(name) = trunk.secret_ref.as_ref() {
                    let j = SecretJournal {
                        id: uuid::Uuid::new_v4().to_string(),
                        staged: name.clone(),
                        retired: None,
                    };
                    store.save_record("sip-secret-journal", &j.id, &j)?;
                }
                settings.trunks.retain(|t| t.config.id != id);
            }
            for n in &mut settings.numbers {
                if n.edit.trunk_id == id {
                    n.edit.enabled = false;
                }
            }
            settings.revision += 1;
            store.save_telephony(&settings)
        })?;
        // Delete a removed credential now rather than at the next restart or commit. The
        // journal written above keeps a failed delete retryable.
        if remove {
            let _ = recover(store, vault);
        }
        Ok(())
    })?;
    if let Some(session) = state.active.remove(id) {
        session.token.cancel();
    }
    // Other saved connections keep their runtime sessions; only pending checks are stale.
    Supervisor::invalidate_pending(&mut state, None);
    Ok(())
}

pub fn start_worker(core: Arc<AppCore>) {
    tauri::async_runtime::spawn(async move {
        let mut next: HashMap<String, Instant> = HashMap::new();
        // Wall-clock time: on macOS and Linux, Instant and tokio timers stop during system
        // suspend, so a monotonic gap would never reveal a sleep/wake cycle.
        let mut last_tick = SystemTime::now();
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            if core.quitting.load(Ordering::Acquire) {
                core.telephony.shutdown();
                break;
            }
            // A suspended process loses live authorization evidence. Recheck saved settings.
            // A backwards clock jump is treated the same way; a recheck is always safe.
            if last_tick
                .elapsed()
                .map_or(true, |gap| gap > Duration::from_secs(10))
            {
                core.telephony.shutdown();
                next.clear();
            }
            let Ok(settings) = core.with_store(|s| s.telephony()) else {
                core.telephony.shutdown();
                last_tick = SystemTime::now();
                continue;
            };
            if let Ok(mut state) = core.telephony.state.lock() {
                Supervisor::expire(&mut state);
            }
            for trunk in settings.trunks.iter().filter(|t| t.config.enabled) {
                if next
                    .get(&trunk.config.id)
                    .is_some_and(|t| Instant::now() < *t)
                {
                    continue;
                }
                next.insert(
                    trunk.config.id.clone(),
                    Instant::now() + Duration::from_secs(30),
                );
                let active = core
                    .telephony
                    .state
                    .lock()
                    .ok()
                    .and_then(|s| s.active.get(&trunk.config.id).cloned());
                if let Some(session) = active {
                    if trunk.config.mode == DeliveryMode::Registration {
                        match tokio::time::timeout(Duration::from_secs(8), session.check()).await {
                            Ok(Ok(expiry)) => {
                                next.insert(
                                    trunk.config.id.clone(),
                                    Instant::now()
                                        + Duration::from_secs((expiry / 2).max(1).into()),
                                );
                            }
                            _ => {
                                session.token.cancel();
                                if let Ok(mut state) = core.telephony.state.lock()
                                    && state
                                        .active
                                        .get(&trunk.config.id)
                                        .is_some_and(|current| Arc::ptr_eq(current, &session))
                                {
                                    state.active.remove(&trunk.config.id);
                                }
                            }
                        }
                    }
                    continue;
                }
                // Startup only restores previously checked snapshots; it never creates a receipt.
                if trunk.checked_at <= 0 || trunk.config.clone().normalized().is_err() {
                    continue;
                }
                let secret = match trunk
                    .secret_ref
                    .as_deref()
                    .map(secrets::read_secret)
                    .transpose()
                {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                let token = CancellationToken::new();
                let result = tokio::time::timeout(
                    Duration::from_secs(8),
                    signaling::Session::open(
                        trunk.config.clone(),
                        secret.as_deref().map(String::as_str),
                        token.clone(),
                    ),
                )
                .await;
                let Ok(Ok(session)) = result else {
                    token.cancel();
                    continue;
                };
                if trunk.config.mode == DeliveryMode::Registration {
                    let Ok(Ok(expiry)) =
                        tokio::time::timeout(Duration::from_secs(8), session.check()).await
                    else {
                        token.cancel();
                        continue;
                    };
                    next.insert(
                        trunk.config.id.clone(),
                        Instant::now() + Duration::from_secs((expiry / 2).max(1).into()),
                    );
                }
                session.saved.store(true, Ordering::Release);
                if let Ok(mut state) = core.telephony.state.lock() {
                    // Do not resurrect a connection disabled while DNS/transport was pending.
                    let still_enabled = core
                        .with_store(|s| {
                            Ok(s.telephony()?
                                .trunks
                                .iter()
                                .any(|t| t.config == trunk.config))
                        })
                        .unwrap_or(false);
                    if still_enabled {
                        state.active.insert(trunk.config.id.clone(), session);
                    }
                }
            }
            // Time spent awaiting bounded network work is not evidence of system suspend.
            last_tick = SystemTime::now();
        }
    });
}
