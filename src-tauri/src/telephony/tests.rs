use super::model::Transport;
use super::*;
use rsipstack::{
    sip::{
        self, Header, StatusCode,
        prelude::{HeadersExt, ToTypedHeader},
    },
    transaction::endpoint::EndpointBuilder,
    transport::{SipConnection, TransportLayer, udp::UdpConnection},
};
use std::sync::atomic::{AtomicBool, AtomicUsize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[test]
fn transport_configuration_rejects_websocket() {
    for value in ["udp", "tcp", "tls"] {
        assert!(serde_json::from_value::<Transport>(serde_json::json!(value)).is_ok());
    }
    for value in ["ws", "wss", "websocket"] {
        assert!(serde_json::from_value::<Transport>(serde_json::json!(value)).is_err());
    }
}

struct Peer {
    token: CancellationToken,
    port: u16,
    requests: Arc<AtomicUsize>,
    /// The seconds that each accepted registration asked for. Zero is a sign-off.
    terms: Arc<Mutex<Vec<u32>>>,
}
impl Peer {
    async fn signed_off(&self) {
        tokio::time::timeout(Duration::from_secs(1), async {
            while self.terms.lock().unwrap().last() != Some(&0) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("The provider has to learn that the binding ended");
    }
}
impl Drop for Peer {
    fn drop(&mut self) {
        self.token.cancel();
    }
}
async fn peer(expiry: u32, wrong_contact: bool) -> Peer {
    let token = CancellationToken::new();
    let conn: SipConnection = UdpConnection::create_connection(
        "127.0.0.1:0".parse().unwrap(),
        None,
        Some(token.child_token()),
    )
    .await
    .unwrap()
    .into();
    let port = conn.get_addr().get_socketaddr().unwrap().port();
    let tl = TransportLayer::new(token.child_token());
    tl.add_transport(conn);
    let endpoint = Arc::new(
        EndpointBuilder::new()
            .with_transport_layer(tl)
            .with_cancel_token(token.child_token())
            .build(),
    );
    let mut incoming = endpoint.incoming_transactions().unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let requests = count.clone();
    let terms = Arc::new(Mutex::new(Vec::new()));
    let accepted = terms.clone();
    let cancel = token.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                tx = incoming.recv() => {
                    let Some(mut tx) = tx else { break; };
                    count.fetch_add(1, Ordering::Relaxed);
                    assert_eq!(tx.original.method, sip::Method::Register, "Only registration is permitted by the test client");
                    let auth = tx.original.headers.iter().find_map(|h| if let Header::Authorization(a) = h { Some(a.clone()) } else { None });
                    let Some(auth) = auth else {
                        tx.reply_with(StatusCode::Unauthorized, vec![sip::headers::WwwAuthenticate::new("Digest realm=\"support-test\", nonce=\"bounded-test-nonce\", algorithm=MD5, qop=\"auth\"").into()], None).await.unwrap();
                        continue;
                    };
                    let valid = rsipstack::dialog::authenticate::verify_digest(&sip::typed::Authorization::parse(auth.value()).unwrap(), "synthetic-password", &sip::Method::Register, auth.value());
                    if !valid { tx.reply(StatusCode::Forbidden).await.unwrap(); continue; }
                    assert_eq!(tx.original.from_header().unwrap().typed().unwrap().uri.auth.unwrap().user, "separate-identity");
                    accepted.lock().unwrap().push(tx.original.expires_header().unwrap().value().parse().unwrap());
                    let contact = if wrong_contact { "<sip:unrelated@127.0.0.1:5099>".into() } else { tx.original.contact_header().unwrap().value().to_string() };
                    tx.reply_with(StatusCode::OK, vec![sip::headers::Contact::new(format!("{contact};expires={expiry}")).into()], None).await.unwrap();
                }
            }
        }
    });
    tokio::spawn(async move {
        endpoint.serve().await;
    });
    Peer {
        token,
        port,
        requests,
        terms,
    }
}
/// rsipstack always writes Content-Length, so showing how the client handles a peer that omits
/// it on a stream takes a raw socket. `framed` decides whether the 200 carries the header, and the
/// peer closes a connection after `replies` of them.
async fn tcp_registrar(framed: bool, replies: usize) -> u16 {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            answer_registrations(stream, framed, replies).await;
        }
    });
    port
}
async fn answer_registrations(
    mut stream: tokio::net::TcpStream,
    framed: bool,
    replies: usize,
) -> usize {
    let mut pending = Vec::new();
    let mut chunk = [0; 2048];
    let mut sent = 0;
    while sent < replies {
        let read = stream.read(&mut chunk).await.unwrap_or(0);
        if read == 0 {
            break;
        }
        pending.extend_from_slice(&chunk[..read]);
        let Some(end) = pending.windows(4).position(|w| w == b"\r\n\r\n") else {
            continue;
        };
        let head = String::from_utf8_lossy(&pending[..end]).into_owned();
        pending.drain(..end + 4);
        if head.trim().is_empty() {
            continue; // A keep-alive, not a request.
        }
        let echoed = |name: &str| {
            head.lines()
                .find(|line| line.starts_with(name))
                .unwrap()
                .to_string()
        };
        let length = if framed { "Content-Length: 0\r\n" } else { "" };
        let reply = format!(
            "SIP/2.0 200 OK\r\n{}\r\n{}\r\n{};tag=synthetic\r\n{}\r\n{}\r\n{};expires=60\r\n{length}\r\n",
            echoed("Via:"),
            echoed("From:"),
            echoed("To:"),
            echoed("Call-ID:"),
            echoed("CSeq:"),
            echoed("Contact:"),
        );
        stream.write_all(reply.as_bytes()).await.unwrap();
        sent += 1;
    }
    sent
}
fn config(port: u16) -> TrunkConfig {
    let socket = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let addr = socket.local_addr().unwrap();
    let mut config = model::fixture();
    config.bind = addr;
    config.advertised = addr;
    config.port = port;
    config.identity = "separate-identity".into();
    config
}
fn request(config: TrunkConfig) -> CheckRequest {
    CheckRequest {
        request_id: uuid::Uuid::new_v4().to_string(),
        base_revision: 0,
        config,
        secret: SecretEdit::Replace {
            value: "synthetic-password".into(),
        },
        registration_risk_accepted: true,
    }
}
fn current(core: &AppCore, id: &str) -> CheckSnapshot {
    core.telephony
        .snapshot(core.with_store(|s| s.telephony()).unwrap())
        .unwrap()
        .checks
        .into_iter()
        .find(|c| c.request_id == id)
        .unwrap()
}
async fn completed(core: &AppCore, id: &str) -> CheckSnapshot {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let check = current(core, id);
            if check.phase != CheckPhase::Checking {
                return check;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("Local peer check should finish")
}
#[derive(Default)]
struct MemoryVault {
    values: Mutex<HashMap<String, String>>,
    fail_put: AtomicBool,
}
impl Vault for MemoryVault {
    fn put(&self, name: &str, value: &str) -> AppResult<()> {
        if self.fail_put.load(Ordering::Relaxed) {
            return Err(error("vault_locked"));
        }
        self.values
            .lock()
            .unwrap()
            .insert(name.into(), value.into());
        Ok(())
    }
    fn delete(&self, name: &str) -> AppResult<()> {
        self.values.lock().unwrap().remove(name);
        Ok(())
    }
}
#[tokio::test]
async fn invalid_input_initiates_no_traffic_or_persistence() {
    let peer = peer(60, false).await;
    let core = AppCore::test_core();
    let mut c = config(peer.port);
    c.registrar = "127.0.0.1\r\nAuthorization: injected".into();
    assert_eq!(
        start_check(core.clone(), request(c))
            .await
            .err()
            .unwrap()
            .code,
        "sip_invalid_config"
    );
    assert_eq!(peer.requests.load(Ordering::Relaxed), 0);
    assert!(
        core.with_store(|s| s.telephony())
            .unwrap()
            .trunks
            .is_empty()
    );
}
#[tokio::test]
async fn authenticated_registration_exact_binding_commit_and_idempotent_retry() {
    let peer = peer(60, false).await;
    let core = AppCore::test_core();
    let started = start_check(core.clone(), request(config(peer.port)))
        .await
        .unwrap();
    let check = completed(&core, &started.request_id).await;
    assert!(check.phase == CheckPhase::Checked, "{:?}", check.code);
    assert!(peer.requests.load(Ordering::Relaxed) >= 2);
    assert!(
        core.with_store(|s| s.telephony())
            .unwrap()
            .trunks
            .is_empty()
    );
    let vault = MemoryVault::default();
    assert_eq!(
        commit(&core, &check.request_id, "forged", &vault)
            .err()
            .unwrap()
            .code,
        "sip_receipt"
    );
    let receipt = check.receipt.unwrap();
    let saved = commit(&core, &check.request_id, &receipt, &vault).unwrap();
    assert_eq!(saved.revision, 1);
    assert_eq!(
        commit(&core, &check.request_id, &receipt, &vault)
            .unwrap()
            .revision,
        1
    );
    assert_eq!(vault.values.lock().unwrap().len(), 1);
    core.telephony.cancel(&check.request_id).unwrap();
    let snap = core
        .telephony
        .snapshot(core.with_store(|s| s.telephony()).unwrap())
        .unwrap();
    assert!(snap.trunks[0].signaling);
    assert!(!snap.trunks[0].admission);
    assert!(
        !serde_json::to_string(&snap)
            .unwrap()
            .contains("synthetic-password")
    );
    core.telephony.shutdown();
}
#[tokio::test]
async fn disable_and_shutdown_cancel_transport_while_a_worker_still_owns_the_session() {
    for shutdown in [false, true] {
        let peer = peer(60, false).await;
        let core = AppCore::test_core();
        let started = start_check(core.clone(), request(config(peer.port)))
            .await
            .unwrap();
        let checked = completed(&core, &started.request_id).await;
        let result = commit(
            &core,
            &checked.request_id,
            checked.receipt.as_deref().unwrap(),
            &MemoryVault::default(),
        )
        .unwrap();
        let session = core.telephony.state.lock().unwrap().active[&result.trunk_id].clone();
        if shutdown {
            core.telephony.shutdown();
        } else {
            disable_or_remove(
                &core,
                &result.trunk_id,
                result.revision,
                false,
                &MemoryVault::default(),
            )
            .unwrap();
            assert!(
                !core.with_store(|s| s.telephony()).unwrap().trunks[0]
                    .config
                    .enabled
            );
        }
        assert!(!session.signaling_healthy());
        peer.signed_off().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if std::net::UdpSocket::bind(session.config.bind).is_ok() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("A disabled socket must close even with a retained worker reference");
    }
}
#[tokio::test]
async fn saving_or_removing_one_trunk_keeps_other_saved_sessions_and_deletes_its_secret() {
    let (first_peer, second_peer) = (peer(60, false).await, peer(60, false).await);
    let core = AppCore::test_core();
    let vault = MemoryVault::default();
    let mut saved = Vec::new();
    for (revision, port) in [(0, first_peer.port), (1, second_peer.port)] {
        core.telephony.state.lock().unwrap().last_check = None;
        let mut req = request(config(port));
        req.base_revision = revision;
        let started = start_check(core.clone(), req).await.unwrap();
        let check = completed(&core, &started.request_id).await;
        assert!(check.phase == CheckPhase::Checked, "{:?}", check.code);
        saved.push(
            commit(
                &core,
                &check.request_id,
                check.receipt.as_deref().unwrap(),
                &vault,
            )
            .unwrap(),
        );
    }
    let first = core.telephony.state.lock().unwrap().active[&saved[0].trunk_id].clone();
    assert!(
        first.signaling_healthy(),
        "A later Save must not cancel an earlier saved session"
    );
    assert_eq!(vault.values.lock().unwrap().len(), 2);
    disable_or_remove(&core, &saved[1].trunk_id, saved[1].revision, true, &vault).unwrap();
    assert!(
        first.signaling_healthy(),
        "Removing another trunk must not cancel this session"
    );
    let settings = core.with_store(|s| s.telephony()).unwrap();
    assert_eq!(settings.trunks.len(), 1);
    let remaining = settings.trunks[0].secret_ref.clone().unwrap();
    assert_eq!(
        vault
            .values
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>(),
        vec![remaining],
        "A removed connection's credential is deleted immediately"
    );
    assert!(
        core.with_store(|s| s.records::<SecretJournal>("sip-secret-journal"))
            .unwrap()
            .is_empty()
    );
    core.telephony.shutdown();
}
#[tokio::test]
async fn repeated_failed_checks_stay_available_within_the_snapshot_bound() {
    let peer = peer(60, false).await;
    let core = AppCore::test_core();
    let config = config(peer.port);
    for _ in 0..20 {
        core.telephony.state.lock().unwrap().last_check = None;
        let mut req = request(config.clone());
        req.secret = SecretEdit::Replace {
            value: "wrong".into(),
        };
        let started = start_check(core.clone(), req).await.unwrap();
        assert!(completed(&core, &started.request_id).await.phase == CheckPhase::Failed);
    }
    let snapshot = core
        .telephony
        .snapshot(core.with_store(|s| s.telephony()).unwrap())
        .unwrap();
    assert_eq!(
        snapshot.checks.len(),
        16,
        "The frontend validates at most 16 checks"
    );
}
#[test]
fn recovery_keeps_failed_deletes_journaled_and_continues() {
    struct FailingVault;
    impl Vault for FailingVault {
        fn put(&self, _: &str, _: &str) -> AppResult<()> {
            Ok(())
        }
        fn delete(&self, name: &str) -> AppResult<()> {
            if name == "sip-stuck" {
                Err(error("vault_locked"))
            } else {
                Ok(())
            }
        }
    }
    let store = crate::storage::Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
    for (id, staged) in [("a", "sip-stuck"), ("b", "sip-orphan")] {
        let journal = SecretJournal {
            id: id.into(),
            staged: staged.into(),
            retired: None,
        };
        store
            .save_record("sip-secret-journal", id, &journal)
            .unwrap();
    }
    assert_eq!(
        recover(&store, &FailingVault).err().unwrap().code,
        "vault_locked"
    );
    let left = store
        .records::<SecretJournal>("sip-secret-journal")
        .unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].staged, "sip-stuck");
}

#[tokio::test]
async fn wrong_password_and_unrelated_or_expired_contacts_fail() {
    for (password, expiry, wrong_contact, expected) in [
        ("wrong", 60, false, "sip_auth"),
        ("synthetic-password", 0, false, "sip_binding"),
        ("synthetic-password", 60, true, "sip_binding"),
    ] {
        let peer = peer(expiry, wrong_contact).await;
        let core = AppCore::test_core();
        let mut req = request(config(peer.port));
        req.secret = SecretEdit::Replace {
            value: password.into(),
        };
        let check = start_check(core.clone(), req).await.unwrap();
        let check = completed(&core, &check.request_id).await;
        assert!(check.phase == CheckPhase::Failed);
        assert_eq!(check.code.as_deref(), Some(expected));
        assert!(commit(&core, &check.request_id, "forged", &MemoryVault::default()).is_err());
        assert!(
            core.with_store(|s| s.telephony())
                .unwrap()
                .trunks
                .is_empty()
        );
    }
}
#[tokio::test]
async fn cancelled_and_expired_checks_cannot_save() {
    let peer = peer(60, false).await;
    for expired in [false, true] {
        let core = AppCore::test_core();
        let check = start_check(core.clone(), request(config(peer.port)))
            .await
            .unwrap();
        let check = completed(&core, &check.request_id).await;
        if expired {
            core.telephony
                .state
                .lock()
                .unwrap()
                .drafts
                .get_mut(&check.request_id)
                .unwrap()
                .deadline = Instant::now();
        } else {
            core.telephony.cancel(&check.request_id).unwrap();
        }
        assert!(
            commit(
                &core,
                &check.request_id,
                check.receipt.as_deref().unwrap(),
                &MemoryVault::default()
            )
            .is_err()
        );
        assert!(
            core.with_store(|s| s.telephony())
                .unwrap()
                .trunks
                .is_empty()
        );
    }
}
#[tokio::test]
async fn failed_keychain_commit_retains_candidate_and_old_settings() {
    let peer = peer(60, false).await;
    let core = AppCore::test_core();
    let started = start_check(core.clone(), request(config(peer.port)))
        .await
        .unwrap();
    let check = completed(&core, &started.request_id).await;
    let vault = MemoryVault::default();
    vault.fail_put.store(true, Ordering::Relaxed);
    assert_eq!(
        commit(
            &core,
            &check.request_id,
            check.receipt.as_deref().unwrap(),
            &vault
        )
        .err()
        .unwrap()
        .code,
        "vault_locked"
    );
    assert_eq!(core.with_store(|s| s.telephony()).unwrap().revision, 0);
    vault.fail_put.store(false, Ordering::Relaxed);
    assert_eq!(
        commit(
            &core,
            &check.request_id,
            check.receipt.as_deref().unwrap(),
            &vault
        )
        .unwrap()
        .revision,
        1
    );
    assert!(
        core.with_store(|s| s.records::<SecretJournal>("sip-secret-journal"))
            .unwrap()
            .is_empty()
    );
    core.telephony.shutdown();
}
#[test]
fn crash_recovery_deletes_only_unreferenced_owned_secrets() {
    let store = crate::storage::Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
    let vault = MemoryVault::default();
    let mut settings = TelephonySettings::default();
    settings.trunks.push(SavedTrunk {
        config: model::fixture(),
        checked_at: 1,
        secret_ref: Some("sip-old".into()),
    });
    store.save_telephony(&settings).unwrap();
    vault.put("sip-old", "old").unwrap();
    vault.put("sip-orphan", "candidate").unwrap();
    vault.put("unrelated", "other application").unwrap();
    let journal = SecretJournal {
        id: "crash".into(),
        staged: "sip-orphan".into(),
        retired: Some("sip-old".into()),
    };
    store
        .save_record("sip-secret-journal", "crash", &journal)
        .unwrap();
    recover(&store, &vault).unwrap();
    let values = vault.values.lock().unwrap();
    assert!(values.contains_key("sip-old"));
    assert!(values.contains_key("unrelated"));
    assert!(!values.contains_key("sip-orphan"));
}
#[tokio::test]
async fn stale_settings_revision_rejects_commit() {
    let peer = peer(60, false).await;
    let core = AppCore::test_core();
    let started = start_check(core.clone(), request(config(peer.port)))
        .await
        .unwrap();
    let check = completed(&core, &started.request_id).await;
    core.with_store(|s| {
        s.save_telephony(&TelephonySettings {
            revision: 1,
            ..Default::default()
        })
    })
    .unwrap();
    assert_eq!(
        commit(
            &core,
            &check.request_id,
            check.receipt.as_deref().unwrap(),
            &MemoryVault::default()
        )
        .err()
        .unwrap()
        .code,
        "sip_revision"
    );
    core.telephony.shutdown();
}
#[tokio::test]
async fn direct_listener_binding_is_not_positive_evidence_and_cancel_closes_socket() {
    let core = AppCore::test_core();
    let mut c = config(5060);
    c.profile_id = "twilio-elastic".into();
    c.mode = DeliveryMode::Direct;
    c.registrar.clear();
    c.identity.clear();
    c.username.clear();
    c.diagnostic_number = "+12025550123".into();
    let address = c.bind;
    let mut req = request(c);
    req.secret = SecretEdit::Clear;
    let started = start_check(core.clone(), req).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let snap = core
        .telephony
        .snapshot(core.with_store(|s| s.telephony()).unwrap())
        .unwrap();
    assert!(snap.checks[0].phase == CheckPhase::Checking);
    core.telephony.cancel(&started.request_id).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(std::net::UdpSocket::bind(address).is_ok());
    assert!(
        core.with_store(|s| s.telephony())
            .unwrap()
            .trunks
            .is_empty()
    );
}
#[test]
fn phone_assignments_and_import_duplicates_are_transactionally_rejected() {
    let mut settings = TelephonySettings::default();
    let config = model::fixture();
    let id = config.id.clone();
    settings.trunks.push(SavedTrunk {
        config,
        checked_at: 1,
        secret_ref: None,
    });
    let edit = numbers::PhoneEdit {
        id: uuid::Uuid::new_v4().to_string(),
        input: "+1 (202) 555-0123".into(),
        region: "US".into(),
        extension: "001".into(),
        trunk_id: id,
        provider_id: String::new(),
        label: "Synthetic".into(),
        timezone: "Europe/Berlin".into(),
        speech_language: "en".into(),
        report_language: "de".into(),
        greeting: "Hello".into(),
        enabled: false,
    };
    let n = edit.clone().validate(&settings).unwrap();
    assert_eq!(n.edit.extension, "001");
    settings.numbers.push(n);
    let mut other = edit.clone();
    other.id = uuid::Uuid::new_v4().to_string();
    other.input = "2025550123".into();
    assert_eq!(
        other.clone().validate(&settings).err().unwrap().code,
        "phone_conflict"
    );
    let mut lines = edit.clone();
    lines.greeting = "Hello,\nplease leave a message.".into();
    assert!(lines.clone().validate(&settings).is_ok());
    lines.greeting = "Hello\u{7}".into();
    assert_eq!(
        lines.validate(&settings).err().unwrap().code,
        "phone_fields"
    );
    settings.numbers.clear();
    let data = serde_json::to_string(&vec![edit, other]).unwrap();
    let preview = numbers::preview(&data, &settings).unwrap();
    assert!(preview.rows[0].number.is_some());
    assert_eq!(preview.rows[1].error.as_deref(), Some("phone_conflict"));
    assert!(settings.numbers.is_empty());
}

#[tokio::test]
async fn direct_check_requires_the_designated_trusted_invite_and_never_creates_intake() {
    let core = AppCore::test_core();
    let mut config = config(5060);
    config.profile_id = "twilio-elastic".into();
    config.mode = DeliveryMode::Direct;
    config.registrar.clear();
    config.identity.clear();
    config.username.clear();
    config.diagnostic_number = "+12025550123".into();
    let destination = config.bind;
    let mut req = request(config);
    req.secret = SecretEdit::Clear;
    let check = start_check(core.clone(), req).await.unwrap();
    let token = CancellationToken::new();
    let conn: SipConnection = UdpConnection::create_connection(
        "127.0.0.1:0".parse().unwrap(),
        None,
        Some(token.child_token()),
    )
    .await
    .unwrap()
    .into();
    let tl = TransportLayer::new(token.child_token());
    tl.add_transport(conn);
    let endpoint = Arc::new(
        EndpointBuilder::new()
            .with_transport_layer(tl)
            .with_cancel_token(token.child_token())
            .build(),
    );
    let running = endpoint.clone();
    tokio::spawn(async move {
        running.serve().await;
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    for (sequence, number) in [(1, "+12025550999"), (2, "+12025550123")] {
        let uri = sip::Uri::try_from(format!("sip:{number}@{destination}").as_str()).unwrap();
        let from = sip::typed::From {
            display_name: None,
            uri: sip::Uri::try_from("sip:unverified-caller@localhost").unwrap(),
            params: vec![],
        }
        .with_tag("test-caller".into());
        let to = sip::typed::To {
            display_name: None,
            uri: uri.clone(),
            params: vec![],
        };
        let request = endpoint.inner.make_request(
            sip::Method::Invite,
            uri,
            endpoint.inner.get_via(None, None).unwrap(),
            from,
            to,
            sequence,
            None,
        );
        let key = rsipstack::transaction::key::TransactionKey::from_request(
            &request,
            rsipstack::transaction::key::TransactionRole::Client,
        )
        .unwrap();
        let mut tx = rsipstack::transaction::transaction::Transaction::new_client(
            key,
            request,
            endpoint.inner.clone(),
            None,
        );
        tx.send().await.unwrap();
        let response = tokio::time::timeout(Duration::from_secs(2), tx.receive())
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(response, sip::SipMessage::Response(ref r) if r.status_code == StatusCode::ServiceUnavailable)
        );
        if sequence == 1 {
            assert!(
                core.telephony
                    .snapshot(core.with_store(|s| s.telephony()).unwrap())
                    .unwrap()
                    .checks[0]
                    .phase
                    == CheckPhase::Checking
            );
        }
    }
    let checked = completed(&core, &check.request_id).await;
    assert!(checked.phase == CheckPhase::Checked);
    assert!(
        core.with_store(|s| s.records::<crate::workbench::Ticket>("tickets"))
            .unwrap()
            .is_empty()
    );
    assert!(core.with_store(|s| s.notes()).unwrap().is_empty());
    core.telephony.cancel(&check.request_id).unwrap();
    token.cancel();
}

#[tokio::test]
async fn tcp_registration_needs_content_length_framing() {
    let stream_check = |port| {
        let mut config = config(port);
        config.transport = Transport::Tcp;
        request(config)
    };
    let core = AppCore::test_core();
    let started = start_check(core.clone(), stream_check(tcp_registrar(true, 9).await))
        .await
        .unwrap();
    let check = completed(&core, &started.request_id).await;
    assert!(check.phase == CheckPhase::Checked, "{:?}", check.code);

    // This ends as sip_timeout when the 32 s transaction timer fires, which is too slow to
    // await here. A client that tolerated the missing header would pass within milliseconds.
    let core = AppCore::test_core();
    let started = start_check(core.clone(), stream_check(tcp_registrar(false, 9).await))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(current(&core, &started.request_id).phase == CheckPhase::Checking);
}

async fn tcp_session(port: u16) -> AppResult<(TrunkConfig, Arc<signaling::Session>)> {
    let mut config = config(port);
    config.transport = Transport::Tcp;
    let session = registered(config.clone()).await?;
    Ok((config, session))
}
async fn registered(config: TrunkConfig) -> AppResult<Arc<signaling::Session>> {
    let session = signaling::Session::open(config, Some("synthetic-password")).await?;
    session.check().await?;
    Ok(session)
}
#[tokio::test]
async fn a_registration_ends_with_its_closed_connection() {
    let (_, session) = tcp_session(tcp_registrar(true, 1).await).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while session.signaling_healthy() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("A closed connection must not count as a checked one");
    assert!(session.renewal_due());
    assert_eq!(session.check().await.unwrap_err().code, "sip_connect");
}
#[tokio::test]
async fn a_closed_tcp_check_can_be_repeated_at_once() {
    let (config, session) = tcp_session(tcp_registrar(true, 9).await).await.unwrap();
    session.token.cancel();
    drop(session);
    tokio::time::sleep(Duration::from_millis(200)).await;
    registered(config).await.unwrap();
}
#[tokio::test]
async fn a_result_expires_with_its_binding_and_survives_a_suspend_as_expired() {
    let core = AppCore::test_core();
    let brief = peer(1, false).await;
    let started = start_check(core.clone(), request(config(brief.port)))
        .await
        .unwrap();
    let check = completed(&core, &started.request_id).await;
    assert!(check.phase == CheckPhase::Checked, "{:?}", check.code);
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let check = current(&core, &started.request_id);
    assert!(check.phase == CheckPhase::Expired && check.receipt.is_none());

    let lasting = peer(60, false).await;
    core.telephony.state.lock().unwrap().last_check = None;
    let started = start_check(core.clone(), request(config(lasting.port)))
        .await
        .unwrap();
    completed(&core, &started.request_id).await;
    core.telephony.suspend();
    let check = current(&core, &started.request_id);
    assert!(check.phase == CheckPhase::Expired && check.receipt.is_none());
}
#[tokio::test]
async fn a_late_result_leaves_the_whole_time_to_save_it() {
    let peer = peer(60, false).await;
    let core = AppCore::test_core();
    let started = start_check(core.clone(), request(config(peer.port)))
        .await
        .unwrap();
    let soon = Instant::now() + Duration::from_secs(5);
    let deadline = || core.telephony.state.lock().unwrap().drafts[&started.request_id].deadline;
    if let Some(draft) = core
        .telephony
        .state
        .lock()
        .unwrap()
        .drafts
        .get_mut(&started.request_id)
    {
        draft.deadline = soon;
    }
    completed(&core, &started.request_id).await;
    assert!(deadline() > soon + Duration::from_secs(60));
    core.telephony.shutdown();
}
#[tokio::test]
async fn a_new_session_does_not_wait_for_the_schedule_of_an_earlier_one() {
    let peer = peer(2, false).await;
    let core = AppCore::test_core();
    let started = start_check(core.clone(), request(config(peer.port)))
        .await
        .unwrap();
    let check = completed(&core, &started.request_id).await;
    let receipt = check.receipt.unwrap();
    let vault = MemoryVault::default();
    let saved = commit(&core, &check.request_id, &receipt, &vault).unwrap();
    let later = Instant::now() + Duration::from_secs(1800);
    let mut retry = HashMap::from([(saved.trunk_id.clone(), later)]);
    let unused = |_: &str| -> AppResult<Zeroizing<String>> { unreachable!() };
    let before = peer.requests.load(Ordering::Relaxed);
    supervise(&core, &mut retry, unused).await;
    assert_eq!(peer.requests.load(Ordering::Relaxed), before);
    tokio::time::sleep(Duration::from_millis(1100)).await;
    supervise(&core, &mut retry, unused).await;
    assert!(peer.requests.load(Ordering::Relaxed) > before);
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let state = core.telephony.state.lock().unwrap();
    assert!(state.active[&saved.trunk_id].signaling_healthy());
}
#[tokio::test]
async fn a_connection_disabled_during_the_round_is_not_opened() {
    let (first, second) = (peer(60, false).await, peer(60, false).await);
    let core = AppCore::test_core();
    let trunks: Vec<SavedTrunk> = [&first, &second]
        .map(|peer| SavedTrunk {
            config: config(peer.port),
            checked_at: 1,
            secret_ref: Some("sip-synthetic".into()),
        })
        .into();
    let disabled = trunks[1].config.id.clone();
    core.with_store(|s| {
        s.save_telephony(&TelephonySettings {
            trunks,
            ..Default::default()
        })
    })
    .unwrap();
    // The second connection is disabled while the first one is being opened.
    let read = |_: &str| {
        let _ = disable_or_remove(&core, &disabled, 0, false, &MemoryVault::default());
        Ok(Zeroizing::new("synthetic-password".to_owned()))
    };
    supervise(&core, &mut HashMap::new(), read).await;
    assert!(first.requests.load(Ordering::Relaxed) > 0);
    assert_eq!(second.requests.load(Ordering::Relaxed), 0);
    core.telephony.shutdown();
}
#[test]
fn a_registrar_that_never_answers_is_a_timeout_and_not_a_rejection() {
    let contact = sip::typed::Contact::parse("<sip:support@127.0.0.1:5060>").unwrap();
    let answer = |status_code| {
        let response = sip::Response {
            status_code,
            ..Default::default()
        };
        signaling::positive_binding(&response, &contact)
            .unwrap_err()
            .code
    };
    assert_eq!(answer(StatusCode::RequestTimeout), "sip_timeout");
    assert_eq!(answer(StatusCode::ServiceUnavailable), "sip_rejected");
}
#[tokio::test]
async fn a_check_that_is_not_saved_signs_off_and_can_be_repeated_at_once() {
    let peer = peer(60, false).await;
    let core = AppCore::test_core();
    let config = config(peer.port);
    for _ in 0..3 {
        core.telephony.state.lock().unwrap().last_check = None;
        let started = start_check(core.clone(), request(config.clone()))
            .await
            .unwrap();
        let check = completed(&core, &started.request_id).await;
        assert!(check.phase == CheckPhase::Checked, "{:?}", check.code);
        core.telephony.cancel(&started.request_id).unwrap();
    }
    peer.signed_off().await;
    // A sign-off that arrived after the next registration would have ended that one.
    assert_eq!(*peer.terms.lock().unwrap(), [60, 0, 60, 0, 60, 0]);
}
#[tokio::test]
async fn a_check_canceled_before_its_answer_signs_off_too() {
    let silent = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let core = AppCore::test_core();
    let port = silent.local_addr().unwrap().port();
    let first = config(port);
    let mut second = first.clone();
    second.bind = config(port).bind;
    let started = start_check(core.clone(), request(first)).await.unwrap();
    // Waits for a request that is a sign-off, or for one that is not.
    let receive = async |sign_off: bool| {
        let mut buffer = [0; 4096];
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let size = silent.recv(&mut buffer).await.unwrap();
                let text = String::from_utf8_lossy(&buffer[..size]);
                let term = text.lines().find_map(|l| l.strip_prefix("Expires: "));
                if term.is_some_and(|term| (term == "0") == sign_off) {
                    return;
                }
            }
        })
        .await
        .expect("The request has to arrive");
    };
    receive(false).await;
    let began = Instant::now();
    core.telephony.cancel(&started.request_id).unwrap();
    receive(true).await;
    // The next registration waits for the sign-off, which would end it otherwise, but not for longer than its limit.
    core.telephony.state.lock().unwrap().last_check = None;
    start_check(core.clone(), request(second)).await.unwrap();
    receive(false).await;
    let waited = began.elapsed();
    assert!(waited >= Duration::from_millis(1900) && waited < Duration::from_secs(3));
    core.telephony.shutdown();
}
#[tokio::test]
async fn a_tcp_session_signs_off_before_it_closes_its_connection() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let registrar = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        answer_registrations(stream, true, 2).await
    });
    let (_, session) = tcp_session(port).await.unwrap();
    session.sign_off();
    let answered = tokio::time::timeout(Duration::from_secs(2), registrar);
    assert_eq!(answered.await.unwrap().unwrap(), 2);
}
#[test]
fn quitting_signs_off_every_connection_before_it_returns() {
    // As in the app, where the main thread waits and the sessions run elsewhere.
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let core = AppCore::test_core();
    let peer = runtime.block_on(async {
        let peer = peer(60, false).await;
        let started = start_check(core.clone(), request(config(peer.port)))
            .await
            .unwrap();
        let check = completed(&core, &started.request_id).await;
        let receipt = check.receipt.unwrap();
        commit(&core, &check.request_id, &receipt, &MemoryVault::default()).unwrap();
        peer
    });
    finish(&core);
    assert_eq!(*peer.terms.lock().unwrap(), [60, 0]);
}
