use crate::{
    core::AppCore,
    domain::now_ms,
    error::{AppError, AppResult},
    storage::Store,
    telephony::Vault,
    workbench::{
        self, Delivery, DeliveryState, Integrations, ReviewEvent, SmtpSecurity, SmtpSettings,
        Ticket,
    },
};
use lettre::{
    Message,
    address::Envelope,
    message::header::ContentType,
    transport::smtp::{
        authentication::{Credentials, DEFAULT_MECHANISMS},
        client::{SmtpConnection, TlsParameters},
        extension::ClientId,
    },
};
use sha2::{Digest, Sha256};
use std::{
    mem::DropGuard,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};
use tauri::Emitter;

pub fn secret_name(settings: &SmtpSettings) -> String {
    let identity = format!(
        "{}\0{}\0{:?}\0{}\0{}",
        settings.host, settings.port, settings.security, settings.username, settings.from
    );
    format!(
        "smtp-{}",
        crate::domain::hex(&Sha256::digest(identity.as_bytes()))
    )
}

/// Everything one connection to the configured server needs.
struct Connector {
    host: String,
    port: u16,
    // `connector` always sets it. Only the loopback peer of the tests works without TLS.
    tls: Option<(SmtpSecurity, TlsParameters)>,
    credentials: Option<Credentials>,
}
impl Connector {
    /// Connects, starts TLS, and signs in. A message is sent only through the connection that passed all of it.
    fn connect(&self) -> Result<SmtpConnection, lettre::transport::smtp::Error> {
        let hello = ClientId::default();
        let (wrapper, upgrade) = match &self.tls {
            Some((SmtpSecurity::Tls, tls)) => (Some(tls), None),
            Some((SmtpSecurity::Starttls, tls)) => (None, Some(tls)),
            None => (None, None),
        };
        let mut connection = SmtpConnection::connect(
            (self.host.as_str(), self.port),
            Some(Duration::from_secs(20)),
            &hello,
            wrapper,
            None,
        )?;
        // A server that does not offer STARTTLS is an error, never a reason to go on in the clear.
        if let Some(tls) = upgrade {
            connection.starttls(tls, &hello)?;
        }
        if let Some(credentials) = &self.credentials {
            connection.auth(DEFAULT_MECHANISMS, credentials)?;
        }
        Ok(connection)
    }
}

fn connector(settings: &SmtpSettings) -> AppResult<Connector> {
    settings.validate()?;
    if !settings.enabled {
        return Err(AppError::new(
            "smtp_disabled",
            "Enable SMTP in the desktop connection settings.",
        ));
    }
    let tls = TlsParameters::new(settings.host.clone())
        .map_err(|_| AppError::new("smtp_tls", "The SMTP TLS configuration is invalid."))?;
    let credentials = if settings.username.is_empty() {
        None
    } else {
        let password = crate::secrets::read_secret(&secret_name(settings))?;
        Some(Credentials::new(
            settings.username.clone(),
            password.to_string(),
        ))
    };
    Ok(Connector {
        host: settings.host.clone(),
        port: settings.port,
        tls: Some((settings.security.clone(), tls)),
        credentials,
    })
}

/// Signs in to the saved account without sending a message.
pub fn test_connection(settings: &SmtpSettings) -> AppResult<bool> {
    let mut connection = connector(settings)?.connect().map_err(|_| AppError::new("smtp_test_failed", "SMTP connection failed. Check the saved account, credential, TLS mode, and network. No message was sent."))?;
    let connected = connection.test_connected();
    connection.abort();
    Ok(connected)
}

pub fn queue(store: &Store, id: &str, expected_revision: i64) -> AppResult<()> {
    store.transaction(|store| {
        let mut ticket: Ticket = store
            .record("tickets", id)?
            .ok_or_else(|| AppError::new("ticket_missing", "The ticket no longer exists."))?;
        if ticket.revision != expected_revision {
            return Err(AppError::new(
                "conflict",
                "The ticket changed. Review its current revision.",
            ));
        }
        if ticket.queued {
            return Err(AppError::new(
                "already_queued",
                "This ticket revision already has handoff operations.",
            ));
        }
        if ticket.history.len() >= 200 {
            return Err(workbench::limit_error());
        }
        if !ticket.reviewed || !ticket.review_reasons.is_empty() {
            return Err(AppError::new(
                "review_required",
                "Review the report and resolve blocking reasons before approving handoff.",
            ));
        }
        let config = workbench::integrations(store)?;
        config.validate()?;
        if !config.smtp.enabled {
            return Err(AppError::new(
                "smtp_disabled",
                "Configure and enable SMTP before approving handoff.",
            ));
        }
        let mut grouped =
            std::collections::BTreeMap::<String, Vec<&workbench::IntakeRequest>>::new();
        for request in &ticket.requests {
            let destination = config.destination(&request.category).ok_or_else(|| {
                AppError::new(
                    "route_missing",
                    "No approved department or fallback matches a request.",
                )
            })?;
            grouped
                .entry(destination.id.clone())
                .or_default()
                .push(request);
        }
        let mut jobs = Vec::new();
        for (department_id, requests) in grouped {
            let department = config
                .departments
                .iter()
                .find(|item| item.id == department_id)
                .ok_or_else(|| AppError::new("route_missing", "The route no longer exists."))?;
            let locale = &ticket.report_language;
            let short_id: String = ticket.id.chars().take(8).collect();
            let subject = format!(
                "Support · {} · {}",
                crate::native_locale::text(locale, "ticket"),
                short_id
            );
            let mut body = format!(
                "{}\n{}: {}\n{}: {}\n\n",
                crate::native_locale::text(locale, "handoffNotice"),
                crate::native_locale::text(locale, "ticket"),
                ticket.id,
                crate::native_locale::text(locale, "department"),
                department.name
            );
            for request in requests {
                body.push_str(&format!(
                    "{}\n{}\n\n{}:\n{}\n\n",
                    crate::native_locale::text(locale, &request.category),
                    request.summary,
                    crate::native_locale::text(locale, "sourceQuote"),
                    request.statement
                ));
            }
            // Delivery records must remain importable through the bounded backup format.
            crate::domain::validate_text(&body, crate::domain::MAX_TEXT_BYTES)?;
            for (kind, recipient) in department
                .to
                .iter()
                .map(|value| ("to", value))
                .chain(department.cc.iter().map(|value| ("cc", value)))
            {
                let operation_id = uuid::Uuid::new_v4().to_string();
                jobs.push(Delivery {
                    id: operation_id.clone(),
                    ticket_id: ticket.id.clone(),
                    department_id: department.id.clone(),
                    department: department.name.clone(),
                    recipient: recipient.clone(),
                    recipient_kind: kind.into(),
                    state: DeliveryState::Pending,
                    attempts: 0,
                    next_attempt: now_ms(),
                    created_at: now_ms(),
                    updated_at: now_ms(),
                    message_id: format!("<support.{operation_id}@support.local>"),
                    error_code: None,
                    smtp: config.smtp.clone(),
                    audience_to: department.to.clone(),
                    audience_cc: department.cc.clone(),
                    subject: subject.clone(),
                    body: body.clone(),
                });
            }
        }
        if store.records::<Delivery>("deliveries")?.len() + jobs.len() > workbench::MAX_RECORDS {
            return Err(workbench::limit_error());
        }
        for job in jobs {
            store.insert_record("deliveries", &job.id, &job)?;
        }
        ticket.queued = true;
        ticket.revision = workbench::next_revision(ticket.revision)?;
        ticket.updated_at = now_ms();
        ticket.history.push(ReviewEvent {
            at: now_ms(),
            action: "handoff_approved".into(),
            reason: "The local operator approved the displayed recipient and text snapshots."
                .into(),
        });
        store.save_record("tickets", &ticket.id, &ticket)
    })
}

/// Saves the connection settings, holds the work they no longer authorize, and deletes the
/// credential of a replaced account, which no screen could use or remove afterwards.
pub fn save_integrations(
    store: &Store,
    mut settings: Integrations,
    vault: &dyn Vault,
) -> AppResult<Integrations> {
    settings.validate()?;
    store.transaction(|store| {
        if workbench::integrations(store)?.revision != settings.revision {
            return Err(AppError::new(
                "conflict",
                "Connection settings changed. Reload before saving.",
            ));
        }
        settings.revision = workbench::next_revision(settings.revision)?;
        store.save_record("integrations", "default", &settings)?;
        for mut job in store.records::<Delivery>("deliveries")? {
            if job.state == DeliveryState::Pending && !authorized(&job, &settings) {
                job.state = DeliveryState::Held;
                job.error_code = Some("authorization_changed".into());
                job.updated_at = now_ms();
                store.save_record("deliveries", &job.id, &job)?;
            }
        }
        // Last, so a locked credential store rolls the whole save back.
        let current = secret_name(&settings.smtp);
        for name in store.saved_credentials()? {
            if name.starts_with("smtp-") && name != current {
                store.note_credential(&name, false)?;
                vault.delete(&name)?;
            }
        }
        Ok(settings)
    })
}

pub fn authorized(job: &Delivery, config: &Integrations) -> bool {
    config.smtp.enabled
        && job.smtp.same_account(&config.smtp)
        && config.departments.iter().any(|department| {
            department.id == job.department_id
                && department.enabled
                && job
                    .audience_to
                    .iter()
                    .chain(&job.audience_cc)
                    .all(|recipient| {
                        department.to.contains(recipient) || department.cc.contains(recipient)
                    })
        })
}

pub fn require_reviewed_intake(store: &Store, job: &Delivery) -> AppResult<()> {
    let ticket: Option<Ticket> = store.record("tickets", &job.ticket_id)?;
    if !ticket
        .is_some_and(|ticket| ticket.queued && ticket.reviewed && ticket.review_reasons.is_empty())
    {
        return Err(AppError::new(
            "review_required",
            "Review the restored intake evidence before retrying its handoff.",
        ));
    }
    Ok(())
}

fn message(job: &Delivery) -> AppResult<Message> {
    let mut builder = Message::builder()
        .from(job.smtp.from.parse().map_err(AppError::internal)?)
        .subject(&job.subject)
        .message_id(Some(job.message_id.clone()))
        .header(ContentType::TEXT_PLAIN);
    for recipient in &job.audience_to {
        builder = builder.to(recipient.parse().map_err(AppError::internal)?);
    }
    for recipient in &job.audience_cc {
        builder = builder.cc(recipient.parse().map_err(AppError::internal)?);
    }
    // One envelope per recipient makes partial submission and retries independently observable.
    let envelope = Envelope::new(
        Some(job.smtp.from.parse().map_err(AppError::internal)?),
        vec![job.recipient.parse().map_err(AppError::internal)?],
    )
    .map_err(AppError::internal)?;
    builder
        .envelope(envelope)
        .body(job.body.clone())
        .map_err(AppError::internal)
}

pub fn recover(store: &Store) -> AppResult<()> {
    store.transaction(|store| {
        for mut job in store.records::<Delivery>("deliveries")? {
            if job.state == DeliveryState::Sending {
                job.state = DeliveryState::DeliveryUnknown;
                job.error_code = Some("process_interrupted".into());
                job.updated_at = now_ms();
                store.save_record("deliveries", &job.id, &job)?;
            }
        }
        Ok(())
    })
}

pub fn notify(app: &tauri::AppHandle, core: &AppCore) {
    if let Ok(revision) = core.with_store(Store::workbench_revision) {
        let _ = app.emit_to("main", "support:workbench", revision);
    }
}

fn dispatch_one(core: &Arc<AppCore>, app: &tauri::AppHandle) -> AppResult<()> {
    let mut job = {
        let _gate = core.operations.lock().map_err(AppError::internal)?;
        if core.quitting.load(Ordering::Acquire)
            || core.recorder.snapshot().is_active()
            || core.dispatching.load(Ordering::Acquire)
        {
            return Ok(());
        }
        let candidate = core.with_store(|store| {
            let mut jobs: Vec<Delivery> = store.records("deliveries")?;
            jobs.sort_by_key(|item| (item.next_attempt, item.created_at, item.id.clone()));
            Ok(jobs
                .into_iter()
                .find(|item| item.state == DeliveryState::Pending && item.next_attempt <= now_ms()))
        })?;
        let Some(mut job) = candidate else {
            return Ok(());
        };
        if let Err(error) = core.with_store(|store| require_reviewed_intake(store, &job)) {
            if error.code != "review_required" {
                return Err(error);
            }
            job.state = DeliveryState::Held;
            job.error_code = Some("review_required".into());
            job.updated_at = now_ms();
            core.with_store(|store| store.save_record("deliveries", &job.id, &job))?;
            notify(app, core);
            return Ok(());
        }
        let config = core.with_store(workbench::integrations)?;
        if !authorized(&job, &config) {
            job.state = DeliveryState::Held;
            job.error_code = Some("authorization_changed".into());
            job.updated_at = now_ms();
            core.with_store(|store| store.save_record("deliveries", &job.id, &job))?;
            notify(app, core);
            return Ok(());
        }
        job.state = DeliveryState::Sending;
        job.attempts = job
            .attempts
            .checked_add(1)
            .ok_or_else(workbench::limit_error)?;
        job.updated_at = now_ms();
        core.with_store(|store| store.save_record("deliveries", &job.id, &job))?;
        core.dispatching.store(true, Ordering::Release);
        job
    };
    let _guard = DropGuard::new(core.clone(), |core| {
        core.dispatching.store(false, Ordering::Release)
    });
    notify(app, core);
    match connector(&job.smtp).and_then(|connector| Ok((connector, message(&job)?))) {
        Err(error) => {
            job.state = DeliveryState::Held;
            job.error_code = Some(error.code.into());
        }
        Ok((connector, message)) => attempt(&mut job, &connector, &message),
    }
    job.updated_at = now_ms();
    core.with_store(|store| store.save_record("deliveries", &job.id, &job))?;
    notify(app, core);
    Ok(())
}

/// After a failed write, for example on a full disk, a delivery can stay 'sending' in the store. This settles it as
/// soon as the store accepts writes again, and not only at the next start.
fn settle(interrupted: &mut bool, failed: bool, recover: impl FnOnce() -> AppResult<()>) -> bool {
    *interrupted |= failed;
    if !*interrupted {
        return false;
    }
    *interrupted = recover().is_err();
    !*interrupted
}

pub fn start_worker(core: Arc<AppCore>, app: tauri::AppHandle) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("support-handoff".into())
        .spawn(move || {
            let mut interrupted = false;
            while !core.quitting.load(Ordering::Acquire) {
                let failed = dispatch_one(&core, &app).is_err();
                if settle(&mut interrupted, failed, || core.with_store(recover)) {
                    notify(&app, &core);
                }
                std::thread::sleep(Duration::from_secs(3));
            }
        })
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn smtp_credentials_are_bound_to_the_account() {
        let first = SmtpSettings {
            host: "smtp.example.com".into(),
            username: "one".into(),
            ..Default::default()
        };
        let second = SmtpSettings {
            username: "two".into(),
            ..first.clone()
        };
        assert_ne!(secret_name(&first), secret_name(&second));
        assert!(!first.same_account(&second));
    }
    #[test]
    fn replacing_an_smtp_account_deletes_only_its_credential() {
        #[derive(Default)]
        struct Keychain {
            deleted: std::cell::RefCell<Vec<String>>,
            locked: std::cell::Cell<bool>,
        }
        impl Vault for Keychain {
            fn put(&self, _: &str, _: &str) -> AppResult<()> {
                unreachable!("Saving settings never writes a credential")
            }
            fn delete(&self, name: &str) -> AppResult<()> {
                if self.locked.get() {
                    return Err(AppError::new("vault_locked", "Synthetic locked store."));
                }
                self.deleted.borrow_mut().push(name.into());
                Ok(())
            }
        }
        let store = Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
        let vault = Keychain::default();
        let mut settings = Integrations::default();
        settings.smtp.host = "smtp.example.com".into();
        settings.smtp.from = "intake@example.com".into();
        let mut settings = save_integrations(&store, settings, &vault).unwrap();
        let old = secret_name(&settings.smtp);
        store.note_credential(&old, true).unwrap();
        store.note_credential("openai", true).unwrap();

        settings.smtp.enabled = true;
        let mut settings = save_integrations(&store, settings, &vault).unwrap();
        assert!(vault.deleted.borrow().is_empty());

        settings.smtp.host = "mail.example.com".into();
        vault.locked.set(true);
        let error = save_integrations(&store, settings.clone(), &vault).unwrap_err();
        assert_eq!(error.code, "vault_locked");
        assert_eq!(store.credential_status(&old).unwrap(), "saved");
        let saved = workbench::integrations(&store).unwrap();
        assert_eq!(saved.smtp.host, "smtp.example.com");

        vault.locked.set(false);
        save_integrations(&store, settings, &vault).unwrap();
        assert_eq!(*vault.deleted.borrow(), [old.as_str()]);
        assert_eq!(store.credential_status(&old).unwrap(), "missing");
        assert_eq!(store.credential_status("openai").unwrap(), "saved");
    }
    #[test]
    fn one_source_revision_cannot_be_queued_twice() {
        let store = Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
        let mut note = store.create_note().unwrap();
        note.text = "Send a quote.".into();
        let note = store.update_note(note, 0).unwrap();
        let mut ticket = workbench::create_ticket(
            &store,
            workbench::CreateTicket {
                note_id: note.id,
                note_revision: note.revision,
                report_language: "en".into(),
                requests: vec![workbench::IntakeRequest {
                    category: "quote_request".into(),
                    statement: "Send a quote.".into(),
                    summary: "A quote is requested.".into(),
                }],
            },
        )
        .unwrap();
        ticket.queued = true;
        store.save_record("tickets", &ticket.id, &ticket).unwrap();
        assert_eq!(
            queue(&store, &ticket.id, ticket.revision).unwrap_err().code,
            "already_queued"
        );
    }
}

// Connect, TLS, and sign-in finish before any message data is sent, so a failure there is a known non-delivery.
// The message goes through the same connection: a second one could fail on its own and look ambiguous.
fn attempt(job: &mut Delivery, connector: &Connector, message: &Message) {
    match connector.connect() {
        Err(error) => apply_preflight_failure(job, &error),
        Ok(mut connection) => {
            let result = connection.send(message.envelope(), &message.formatted());
            connection.abort();
            apply_submission_result(job, result);
        }
    }
}

fn apply_submission_result(
    job: &mut Delivery,
    result: Result<lettre::transport::smtp::response::Response, lettre::transport::smtp::Error>,
) {
    match result {
        Ok(_) => {
            job.state = DeliveryState::Submitted;
            job.error_code = None;
        }
        Err(error) if error.is_transient() => retry_later(job, "smtp_rejected_transient"),
        Err(error) if error.is_permanent() => {
            job.state = DeliveryState::Failed;
            job.error_code = Some("smtp_rejected_permanent".into());
        }
        // Refused here, before the first command, because the server lacks an extension that the message needs, such
        // as SMTPUTF8 for an address with an umlaut.
        Err(error) if error.is_client() => {
            job.state = DeliveryState::Failed;
            job.error_code = Some("smtp_unsupported".into());
        }
        Err(_) => {
            // An I/O error may happen after DATA acceptance. Never retry that ambiguity automatically.
            job.state = DeliveryState::DeliveryUnknown;
            job.error_code = Some("smtp_completion_unknown".into());
        }
    }
}

fn retry_later(job: &mut Delivery, code: &str) {
    job.state = if job.attempts < 5 {
        DeliveryState::Pending
    } else {
        DeliveryState::Failed
    };
    job.error_code = Some(code.into());
    job.next_attempt = now_ms() + (30_000_i64 * 2_i64.pow(job.attempts.min(8))).min(3_600_000);
}

// Nothing was transmitted: unreachable or misconfigured servers get the bounded automatic
// retry budget instead of an operator-acknowledged duplicate risk.
fn apply_preflight_failure(job: &mut Delivery, error: &lettre::transport::smtp::Error) {
    if error.is_permanent() {
        job.state = DeliveryState::Failed;
        job.error_code = Some("smtp_rejected_permanent".into());
    } else {
        retry_later(job, "smtp_unreachable");
    }
}

#[cfg(test)]
#[path = "../test-support/smtp.rs"]
mod smtp_tests;
