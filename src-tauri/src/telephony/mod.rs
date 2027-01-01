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
const ATTEMPT_LIMIT: Duration = Duration::from_secs(8);
const RETRY_DELAY: Duration = Duration::from_secs(30);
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
impl Draft {
    fn end(&mut self, phase: CheckPhase, leaving: &mut Vec<CancellationToken>) {
        self.token.cancel();
        self.secret = None;
        self.snapshot.receipt = None;
        self.snapshot.phase = phase;
        if let Some(session) = self.session.take() {
            leave(leaving, session);
        }
    }
}
/// Every session belongs to one draft or to `active`. Whoever takes it out there ends it.
#[derive(Default)]
struct State {
    drafts: HashMap<String, Draft>,
    active: HashMap<String, Arc<signaling::Session>>,
    /// Sessions that have ended and may still be telling their provider.
    leaving: Vec<CancellationToken>,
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

// Only these phases own a pending check. Finished drafts keep their result codes until they age out.
fn in_progress(phase: &CheckPhase) -> bool {
    matches!(
        phase,
        CheckPhase::Checking | CheckPhase::Checked | CheckPhase::SaveFailed
    )
}

fn leave(leaving: &mut Vec<CancellationToken>, session: Arc<signaling::Session>) {
    leaving.retain(|transport| !transport.is_cancelled());
    leaving.push(session.token.clone());
    session.sign_off();
}

impl Supervisor {
    fn invalidate_pending(state: &mut State, except: Option<&str>) {
        for (id, other) in state.drafts.iter_mut() {
            if Some(id.as_str()) != except && in_progress(&other.snapshot.phase) {
                other.end(CheckPhase::Expired, &mut state.leaving);
            }
        }
    }
    fn expire(state: &mut State) {
        let now = Instant::now();
        for draft in state.drafts.values_mut() {
            // A binding or a flow can end before the receipt does.
            let lapsed = draft.snapshot.phase != CheckPhase::Checking
                && draft
                    .session
                    .as_ref()
                    .is_some_and(|session| !session.signaling_healthy());
            if (now >= draft.deadline || lapsed) && in_progress(&draft.snapshot.phase) {
                draft.end(CheckPhase::Expired, &mut state.leaving);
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
        let State {
            drafts, leaving, ..
        } = &mut *state;
        if let Some(draft) = drafts.get_mut(request_id)
            && draft.snapshot.phase != CheckPhase::Saved
        {
            draft.end(CheckPhase::Cancelled, leaving);
        }
        Ok(())
    }
    /// Ends every session. The checks stay visible as expired, so an open form does not wait for a result.
    fn suspend(&self) {
        if let Ok(mut state) = self.state.lock() {
            Self::invalidate_pending(&mut state, None);
            // The worker opens these again at once, and the new registration replaces the old one.
            for (_, session) in state.active.drain() {
                session.token.cancel();
            }
        }
    }
    pub fn shutdown(&self) {
        if let Ok(mut state) = self.state.lock() {
            Self::invalidate_pending(&mut state, None);
            let State {
                drafts,
                active,
                leaving,
                ..
            } = &mut *state;
            for (_, session) in active.drain() {
                leave(leaving, session);
            }
            drafts.clear();
        }
    }
    /// Waits for the sessions that have ended, each of which takes `SIGN_OFF_LIMIT` at most. A new one has to wait
    /// because a late sign-off would end its binding, and because it can use the same port.
    async fn departed(&self) {
        let leaving = self
            .state
            .lock()
            .map(|state| state.leaving.clone())
            .unwrap_or_default();
        for transport in leaving {
            transport.cancelled().await;
        }
    }
}

/// The last step before the process ends. It tells the providers, and waits only briefly for them.
pub fn finish(core: &Arc<AppCore>) {
    let core = core.clone();
    tauri::async_runtime::block_on(async move {
        let _ = tokio::time::timeout(signaling::SIGN_OFF_LIMIT, async {
            let ending = core.clone();
            // A save holds the state while it waits for the credential store.
            let _ = tokio::task::spawn_blocking(move || ending.telephony.shutdown()).await;
            core.telephony.departed().await;
        })
        .await;
    });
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
            core.telephony.departed().await;
            let session =
                signaling::Session::open(config, secret.as_deref().map(String::as_str)).await?;
            // The draft owns the session before the first request, so ending it at any time reaches the provider.
            core.telephony
                .state
                .lock()
                .map_err(AppError::internal)?
                .drafts
                .get_mut(&request.request_id)
                .filter(|draft| draft.snapshot.phase == CheckPhase::Checking)
                .ok_or_else(|| error("sip_cancelled"))?
                .session = Some(session.clone());
            session.check().await
        };
        let result = tokio::select! {
            _ = token.cancelled() => Err(error("sip_cancelled")),
            result = tokio::time::timeout(CHECK_TTL, work) => result.unwrap_or_else(|_| Err(error("sip_timeout"))),
        };
        let Ok(mut state) = core.telephony.state.lock() else {
            return;
        };
        let State {
            drafts, leaving, ..
        } = &mut *state;
        if let Some(draft) = drafts.get_mut(&request.request_id) {
            if draft.snapshot.phase != CheckPhase::Checking || token.is_cancelled() {
                return;
            }
            draft.snapshot.duration_ms =
                draft.created.elapsed().as_millis().min(u64::MAX as u128) as u64;
            match result {
                Ok(()) if Instant::now() < draft.deadline => {
                    // The time to save starts with the result, which a diagnostic call can bring late.
                    draft.deadline = Instant::now() + CHECK_TTL;
                    draft.snapshot.phase = CheckPhase::Checked;
                    draft.snapshot.receipt = Some(uuid::Uuid::new_v4().to_string());
                }
                result => {
                    draft.snapshot.code =
                        Some(result.err().map_or("sip_expired", |e| e.code).into());
                    draft.end(CheckPhase::Failed, leaving);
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
    let state = &mut *state;
    Supervisor::expire(state);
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
            } else {
                leave(&mut state.leaving, session);
            }
            Supervisor::invalidate_pending(state, Some(request_id));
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
        leave(&mut state.leaving, session);
    }
    // Other saved connections keep their runtime sessions; only pending checks are stale.
    Supervisor::invalidate_pending(&mut state, None);
    Ok(())
}

pub fn start_worker(core: Arc<AppCore>) {
    tauri::async_runtime::spawn(async move {
        let mut retry = HashMap::new();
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
                core.telephony.suspend();
                retry.clear();
            }
            supervise(&core, &mut retry, secrets::read_secret).await;
            // Time spent awaiting bounded network work is not evidence of system suspend.
            last_tick = SystemTime::now();
        }
    });
}

/// One round: opens the saved connections that have no session, and registers those and the ones that are due. `retry`
/// holds the earliest time of the next attempt to open one.
async fn supervise(
    core: &Arc<AppCore>,
    retry: &mut HashMap<String, Instant>,
    read_secret: impl Fn(&str) -> AppResult<Zeroizing<String>>,
) {
    let Ok(settings) = core.with_store(|s| s.telephony()) else {
        core.telephony.suspend();
        return;
    };
    if let Ok(mut state) = core.telephony.state.lock() {
        Supervisor::expire(&mut state);
    }
    for trunk in settings.trunks.iter().filter(|t| t.config.enabled) {
        let id = &trunk.config.id;
        let active = core
            .telephony
            .state
            .lock()
            .ok()
            .and_then(|s| s.active.get(id).cloned());
        let session = if let Some(session) = active {
            session
        } else {
            if retry.get(id).is_some_and(|t| Instant::now() < *t) {
                continue;
            }
            retry.insert(id.clone(), Instant::now() + RETRY_DELAY);
            let Some(session) = restore(core, trunk, &read_secret).await else {
                continue;
            };
            session
        };
        if trunk.config.mode == DeliveryMode::Registration
            && session.renewal_due()
            && !answers(session.check()).await
        {
            if let Ok(mut state) = core.telephony.state.lock()
                && state
                    .active
                    .get(id)
                    .is_some_and(|current| Arc::ptr_eq(current, &session))
            {
                state.active.remove(id);
                leave(&mut state.leaving, session);
            }
            retry.insert(id.clone(), Instant::now() + RETRY_DELAY);
        }
    }
}

/// Opens a connection that was checked before it was saved. It never creates a receipt.
async fn restore(
    core: &Arc<AppCore>,
    trunk: &SavedTrunk,
    read_secret: impl Fn(&str) -> AppResult<Zeroizing<String>>,
) -> Option<Arc<signaling::Session>> {
    if trunk.checked_at <= 0 || trunk.config.clone().normalized().is_err() {
        return None;
    }
    // Another connection can take seconds to answer, and this one can be disabled or changed meanwhile.
    let wanted = || {
        !core.quitting.load(Ordering::Acquire)
            && core
                .with_store(|s| {
                    Ok(s.telephony()?
                        .trunks
                        .iter()
                        .any(|t| t.config == trunk.config))
                })
                .unwrap_or(false)
    };
    core.telephony.departed().await;
    if !wanted() {
        return None;
    }
    let secret = trunk
        .secret_ref
        .as_deref()
        .map(read_secret)
        .transpose()
        .ok()?;
    let open =
        signaling::Session::open(trunk.config.clone(), secret.as_deref().map(String::as_str));
    let session = tokio::time::timeout(ATTEMPT_LIMIT, open).await.ok()?.ok()?;
    session.saved.store(true, Ordering::Release);
    let mut state = core.telephony.state.lock().ok()?;
    if !wanted() {
        return None;
    }
    state
        .active
        .insert(trunk.config.id.clone(), session.clone());
    Some(session)
}

async fn answers(check: impl Future<Output = AppResult<()>>) -> bool {
    matches!(tokio::time::timeout(ATTEMPT_LIMIT, check).await, Ok(Ok(())))
}
