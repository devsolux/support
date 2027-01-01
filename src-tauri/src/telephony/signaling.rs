use super::model::{DeliveryMode, Transport, TrunkConfig, error};
use crate::error::AppResult;
use rsipstack::{
    dialog::{authenticate::Credential, registration::Registration},
    sip::{self, Header, SipMessage, StatusCode, prelude::ToTypedHeader},
    transaction::endpoint::{EndpointBuilder, MessageInspector, TransportEventInspector},
    transport::{
        SipAddr, SipConnection, TransportEvent, TransportLayer, tcp::TcpConnection,
        tls::TlsConnection, udp::UdpConnection,
    },
};
use std::{
    io::ErrorKind,
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    net::{TcpSocket, TcpStream},
    runtime::Handle,
    sync::{Mutex as AsyncMutex, Notify},
};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroize;

/// Long enough for a repeated request on a slow line, and short enough to wait for when the app quits.
pub const SIGN_OFF_LIMIT: Duration = Duration::from_secs(2);

struct Binding {
    renew: Instant,
    until: Instant,
}
impl Binding {
    fn new(seconds: u32) -> Self {
        let now = Instant::now();
        Self {
            renew: now + Duration::from_secs((seconds / 2).max(1).into()),
            until: now + Duration::from_secs(seconds.into()),
        }
    }
}
pub struct Session {
    pub config: TrunkConfig,
    /// Ends the transport. `ending` is its child and ends the session for the app, which comes first when the provider
    /// still has to be told.
    pub token: CancellationToken,
    ending: CancellationToken,
    runtime: Handle,
    // The provider may hold a binding. A lost answer counts too, because the request can have arrived.
    claimed: AtomicBool,
    registration: AsyncMutex<Option<Registration>>,
    contact: sip::typed::Contact,
    // The connection of a TCP or TLS registration. rsipstack cancels it once either side has closed it.
    flow: Option<CancellationToken>,
    health: Mutex<Option<Binding>>,
    diagnostic: Arc<Notify>,
    pub saved: AtomicBool,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.token.cancel();
        if let Some(reg) = self.registration.get_mut().as_mut()
            && let Some(cred) = reg.credential.as_mut()
        {
            cred.password.zeroize();
        }
    }
}
struct Inspector {
    identity: String,
    contact: sip::typed::Contact,
}
impl MessageInspector for Inspector {
    fn before_send(&self, mut msg: SipMessage, _: Option<&SipAddr>) -> SipMessage {
        if let SipMessage::Request(ref mut req) = msg
            && req.method == sip::Method::Register
        {
            // rsipstack owns transaction/authentication. Apply the separately configured AOR
            // and retain our exact Contact instead of adopting a carrier's Via guess.
            for header in req.headers.iter_mut() {
                match header {
                    Header::From(v) => {
                        if let Ok(mut t) = v.typed() {
                            t.uri.auth = Some(sip::Auth {
                                user: self.identity.clone(),
                                password: None,
                            });
                            *header = t.into();
                        }
                    }
                    Header::To(v) => {
                        if let Ok(mut t) = v.typed() {
                            t.uri.auth = Some(sip::Auth {
                                user: self.identity.clone(),
                                password: None,
                            });
                            *header = t.into();
                        }
                    }
                    Header::Contact(_) => *header = self.contact.clone().into(),
                    _ => (),
                }
            }
        }
        msg
    }
    fn after_received(&self, msg: SipMessage, _: Option<&SipAddr>) -> SipMessage {
        msg
    }
}
struct AdmissionFilter {
    ips: Vec<std::net::IpAddr>,
    rate: Mutex<(Instant, u32)>,
}
#[async_trait::async_trait]
impl TransportEventInspector for AdmissionFilter {
    async fn handle(&self, event: TransportEvent) -> Option<TransportEvent> {
        if let TransportEvent::Incoming(ref msg, _, ref from) = event {
            let addr = from.get_socketaddr().ok()?;
            if !self.ips.contains(&addr.ip()) || msg.to_string().len() > 32_768 {
                return None;
            }
            let mut rate = self.rate.lock().ok()?;
            if rate.0.elapsed() > Duration::from_secs(1) {
                *rate = (Instant::now(), 0);
            }
            rate.1 += 1;
            if rate.1 > 64 {
                return None;
            }
        }
        Some(event)
    }
}

async fn connect_from(
    local: SocketAddr,
    remote: SocketAddr,
) -> AppResult<std::io::Result<TcpStream>> {
    let socket = if remote.is_ipv4() {
        TcpSocket::new_v4()
    } else {
        TcpSocket::new_v6()
    }
    .map_err(|_| error("sip_bind"))?;
    // Lets the bind succeed while an earlier flow from this port is in TIME_WAIT. Windows SO_REUSEADDR permits
    // port theft instead, so it stays unset there.
    #[cfg(not(windows))]
    socket.set_reuseaddr(true).map_err(|_| error("sip_bind"))?;
    socket.bind(local).map_err(|_| error("sip_bind"))?;
    Ok(socket.connect(remote).await)
}

impl Session {
    pub async fn open(config: TrunkConfig, password: Option<&str>) -> AppResult<Arc<Self>> {
        let token = CancellationToken::new();
        // Closes what is already open when the attempt fails or is given up.
        let unfinished = token.clone().drop_guard();
        let mut tl = TransportLayer::new(token.child_token());
        let ips = config.trusted_ips.clone();
        tl.set_whitelist(move |ip| {
            let allowed = ips.contains(&ip);
            async move { allowed }
        });
        let mut connection = None;
        let mut flow = None;
        let mut direct_listener = None;
        if config.transport == Transport::Udp {
            let mut attempts = 0;
            let udp = loop {
                let bound = UdpConnection::create_connection(
                    config.bind,
                    Some(config.advertised),
                    Some(token.child_token()),
                )
                .await;
                match bound {
                    Ok(udp) => break udp,
                    // The tasks of a session that has just ended need a moment to release the port.
                    Err(_) if attempts < 10 => {
                        attempts += 1;
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    Err(_) => return Err(error("sip_bind")),
                }
            };
            tl.add_transport(udp.into());
        } else if config.mode == DeliveryMode::Direct {
            direct_listener = Some(
                tokio::net::TcpListener::bind(config.bind)
                    .await
                    .map_err(|_| error("sip_bind"))?,
            );
        }
        if config.mode == DeliveryMode::Registration {
            // The product currently uses an explicit destination port. No redirects or
            // inbound headers can select an alternative probe target.
            let mut addresses = tokio::net::lookup_host((config.registrar.as_str(), config.port))
                .await
                .map_err(|_| error("sip_dns"))?;
            let remote = addresses
                .find(|a| a.is_ipv4() == config.bind.is_ipv4())
                .ok_or_else(|| error("sip_dns"))?;
            if !config.trusted_ips.contains(&remote.ip()) {
                return Err(error("sip_trust"));
            }
            let destination = SipAddr {
                r#type: Some(config.transport.sip()),
                addr: remote.into(),
            };
            tl.outbound = Some(destination.clone());
            if config.transport != Transport::Udp {
                let mut stream = connect_from(config.bind, remote).await?;
                // The system keeps the pair of both addresses reserved for a while after a flow closed. The Contact
                // names the advertised address, so the next flow can start from any port.
                if stream.as_ref().is_err_and(|e| {
                    matches!(e.kind(), ErrorKind::AddrInUse | ErrorKind::AddrNotAvailable)
                }) {
                    let free = SocketAddr::new(config.bind.ip(), 0);
                    stream = connect_from(free, remote).await?;
                }
                let stream = stream.map_err(|_| error("sip_connect"))?;
                let conn = if config.transport == Transport::Tls {
                    use rustls_pki_types::pem::PemObject;
                    let mut roots = rustls::RootCertStore::empty();
                    for cert in rustls_pki_types::CertificateDer::pem_slice_iter(
                        config.tls_ca_pem.as_bytes(),
                    ) {
                        roots
                            .add(cert.map_err(|_| error("sip_tls_ca"))?)
                            .map_err(|_| error("sip_tls_ca"))?;
                    }
                    if roots.is_empty() {
                        return Err(error("sip_tls_ca"));
                    }
                    let tls = rustls::ClientConfig::builder_with_provider(Arc::new(
                        rustls::crypto::aws_lc_rs::default_provider(),
                    ))
                    .with_safe_default_protocol_versions()
                    .map_err(|_| error("sip_tls"))?
                    .with_root_certificates(roots)
                    .with_no_client_auth();
                    let server_name =
                        rustls_pki_types::ServerName::try_from(config.registrar.clone())
                            .map_err(|_| error("sip_tls"))?;
                    let stream = tokio_rustls::TlsConnector::from(Arc::new(tls))
                        .connect(server_name, stream)
                        .await
                        .map_err(|_| error("sip_tls"))?;
                    SipConnection::Tls(
                        TlsConnection::from_client_stream(
                            stream,
                            destination.clone(),
                            Some(token.child_token()),
                        )
                        .await
                        .map_err(|_| error("sip_tls"))?,
                    )
                } else {
                    SipConnection::Tcp(
                        TcpConnection::from_stream(
                            stream,
                            SipAddr {
                                r#type: Some(sip::Transport::Tcp),
                                addr: config.bind.into(),
                            },
                            Some(token.child_token()),
                        )
                        .map_err(|_| error("sip_connect"))?,
                    )
                };
                flow = conn.cancel_token();
                // A registration is silent until its renewal, which can be later than the idle limit of rsipstack.
                tl.set_stream_idle_timeout(Duration::ZERO);
                tl.add_connection(conn.clone());
                // get_via obtains the local flow address from endpoint transports.
                tl.add_transport(conn.clone());
                connection = Some(conn);
            }
        }
        let contact = sip::typed::Contact::parse(&format!(
            "<sip:support-{}@{};transport={}>",
            config.id,
            config.advertised,
            config.transport.sip()
        ))
        .map_err(|_| error("sip_invalid_config"))?;
        let endpoint = Arc::new(
            EndpointBuilder::new()
                .with_user_agent(concat!("Support/", env!("CARGO_PKG_VERSION")))
                .with_transport_layer(tl)
                .with_cancel_token(token.child_token())
                .with_allows(vec![
                    sip::Method::Invite,
                    sip::Method::Ack,
                    sip::Method::Cancel,
                    sip::Method::Bye,
                    sip::Method::Options,
                ])
                .with_inspector(Box::new(Inspector {
                    identity: config.identity.clone(),
                    contact: contact.clone(),
                }))
                .with_transport_inspector(Box::new(AdmissionFilter {
                    ips: config.trusted_ips.clone(),
                    rate: Mutex::new((Instant::now(), 0)),
                }))
                .build(),
        );
        let registration = if config.mode == DeliveryMode::Registration {
            let mut reg = Registration::new(
                endpoint.inner.clone(),
                Some(Credential {
                    username: config.username.clone(),
                    password: password.ok_or_else(|| error("sip_secret"))?.into(),
                    realm: None,
                    auth_username: None,
                }),
            );
            reg.contact = Some(contact.clone());
            Some(reg)
        } else {
            None
        };
        let session = Arc::new(Self {
            config,
            token: token.clone(),
            ending: token.child_token(),
            runtime: Handle::current(),
            claimed: AtomicBool::new(false),
            registration: AsyncMutex::new(registration),
            contact,
            flow,
            health: Mutex::new(None),
            diagnostic: Arc::new(Notify::new()),
            saved: AtomicBool::new(false),
        });
        let mut incoming = endpoint
            .incoming_transactions()
            .map_err(|_| error("sip_internal"))?;
        let cleanup = Arc::downgrade(&session);
        let cleanup_token = session.token.clone();
        tokio::spawn(async move {
            cleanup_token.cancelled().await;
            if let Some(session) = cleanup.upgrade()
                && let Some(mut reg) = session.registration.lock().await.take()
                && let Some(credential) = reg.credential.as_mut()
            {
                credential.password.zeroize();
            }
        });
        let weak = Arc::downgrade(&session);
        tokio::spawn(async move {
            // Keep diagnostics memory-only: an INVITE is rejected after observing it;
            // no ticket, SMTP operation, audio or customer text is produced here.
            loop {
                tokio::select! {
                    _ = token.cancelled() => break,
                    tx = incoming.recv() => {
                        let Some(mut tx) = tx else { break; };
                        let Some(s) = weak.upgrade() else { break; };
                        let diagnostic = !s.saved.load(Ordering::Acquire) && s.config.mode == DeliveryMode::Direct;
                        let called = tx.original.uri.auth.as_ref().map(|a| a.user.as_str());
                        if diagnostic && tx.original.method == sip::Method::Invite && called == Some(s.config.diagnostic_number.as_str()) {
                            s.diagnostic.notify_one();
                        }
                        let response = match tx.original.method {
                            sip::Method::Options => StatusCode::OK,
                            sip::Method::Invite => StatusCode::ServiceUnavailable,
                            sip::Method::Ack => continue,
                            _ => StatusCode::MethodNotAllowed,
                        };
                        let _ = tx.reply(response).await;
                    }
                }
            }
        });
        if let Some(listener) = direct_listener {
            let token = session.token.clone();
            let ips = session.config.trusted_ips.clone();
            // rsipstack 0.7.5+ keeps TransportLayer single-owner (dropping the
            // layer tears down its listeners), so the accept loop reaches it
            // through the endpoint handle instead of cloning the layer.
            let transport = endpoint.inner.clone();
            tokio::spawn(async move {
                // At most 16 trusted connections per minute, not per lifetime: a saved
                // listener must keep accepting carrier reconnects.
                let mut window = (Instant::now(), 0u32);
                loop {
                    tokio::select! {
                        _ = token.cancelled() => break,
                        result = listener.accept() => {
                            let Ok((stream, remote)) = result else {
                                // Transient errors (ECONNABORTED, EMFILE) must not end the listener.
                                tokio::time::sleep(Duration::from_millis(100)).await;
                                continue;
                            };
                            if window.0.elapsed() > Duration::from_secs(60) {
                                window = (Instant::now(), 0);
                            }
                            if !ips.contains(&remote.ip()) || window.1 >= 16 { continue; }
                            window.1 += 1;
                            let Ok(local) = stream.local_addr() else { continue; };
                            if let Ok(conn) = TcpConnection::from_stream(stream, SipAddr { r#type: Some(sip::Transport::Tcp), addr: local.into() }, Some(token.child_token())) { transport.transport_layer.add_connection(conn.into()); }
                        }
                    }
                }
            });
        }
        // The registered transport remains owned by the session after Save.
        drop(connection);
        tokio::spawn(async move {
            endpoint.serve().await;
        });
        unfinished.disarm();
        Ok(session)
    }
    fn registrar(&self) -> AppResult<sip::Uri> {
        sip::Uri::try_from(
            format!(
                "sip:{}:{};transport={}",
                self.config.registrar,
                self.config.port,
                self.config.transport.sip()
            )
            .as_str(),
        )
        .map_err(|_| error("sip_invalid_config"))
    }
    pub async fn check(&self) -> AppResult<()> {
        if self.config.mode == DeliveryMode::Direct {
            self.diagnostic.notified().await;
            return self.bound(90);
        }
        // rsipstack would dial again on its own, without the configured CA and listen address.
        if self.flow_closed() {
            return Err(error("sip_connect"));
        }
        let mut guard = self.registration.lock().await;
        let reg = guard.as_mut().ok_or_else(|| error("sip_internal"))?;
        let uri = self.registrar()?;
        let claimed = self.claimed.swap(true, Ordering::SeqCst);
        let response = tokio::select! {
            // First, so that nothing is sent once the session has ended.
            biased;
            _ = self.ending.cancelled() => return Err(error("sip_cancelled")),
            response = reg.register(uri, Some(self.config.renewal_seconds)) => response.map_err(|_| error("sip_protocol"))?,
        };
        if !matches!(
            response.status_code,
            StatusCode::OK | StatusCode::RequestTimeout
        ) {
            self.claimed.store(claimed, Ordering::SeqCst);
        }
        self.bound(positive_binding(&response, &self.contact)?)
    }
    /// Ends the session at once for the app, and its transport as soon as the provider knows. Otherwise the provider
    /// would send calls here until the binding expires.
    pub fn sign_off(self: Arc<Self>) {
        self.ending.cancel();
        if !self.claimed.load(Ordering::SeqCst) || self.flow_closed() {
            self.token.cancel();
            return;
        }
        let runtime = self.runtime.clone();
        runtime.spawn(async move {
            let _ = tokio::time::timeout(SIGN_OFF_LIMIT, self.unregister()).await;
            self.token.cancel();
        });
    }
    async fn unregister(&self) -> AppResult<()> {
        // A check that is still running gives up its lock because the session is ending.
        let mut guard = self.registration.lock().await;
        let reg = guard.as_mut().ok_or_else(|| error("sip_internal"))?;
        // Zero seconds end only the binding of our own Contact, not those of other devices.
        reg.register(self.registrar()?, Some(0))
            .await
            .map_err(|_| error("sip_protocol"))?;
        Ok(())
    }
    fn bound(&self, seconds: u32) -> AppResult<()> {
        *self.health.lock().map_err(|_| error("sip_internal"))? = Some(Binding::new(seconds));
        Ok(())
    }
    fn flow_closed(&self) -> bool {
        self.flow.as_ref().is_some_and(|flow| flow.is_cancelled())
    }
    fn holds(&self, until: fn(&Binding) -> Instant) -> bool {
        !self.ending.is_cancelled()
            && !self.flow_closed()
            && self
                .health
                .lock()
                .is_ok_and(|binding| binding.as_ref().is_some_and(|b| Instant::now() < until(b)))
    }
    pub fn signaling_healthy(&self) -> bool {
        self.holds(|binding| binding.until)
    }
    pub fn renewal_due(&self) -> bool {
        !self.holds(|binding| binding.renew)
    }
}

pub fn positive_binding(
    response: &sip::Response,
    candidate: &sip::typed::Contact,
) -> AppResult<u32> {
    match response.status_code {
        StatusCode::OK => (),
        StatusCode::Unauthorized
        | StatusCode::ProxyAuthenticationRequired
        | StatusCode::Forbidden => return Err(error("sip_auth")),
        // rsipstack creates this response itself when the registrar never answers.
        StatusCode::RequestTimeout => return Err(error("sip_timeout")),
        _ => return Err(error("sip_rejected")),
    }
    let global = response.headers.iter().find_map(|h| {
        if let Header::Expires(e) = h {
            e.value().parse::<u32>().ok()
        } else {
            None
        }
    });
    let mut matches = Vec::new();
    for header in response.headers.iter() {
        if let Header::Contact(c) = header {
            for contact in sip::typed::Contact::parse_header_list(c.value())
                .map_err(|_| error("sip_binding"))?
            {
                if contact.uri == candidate.uri {
                    matches.push(contact.expires().or(global).unwrap_or(0));
                }
            }
        }
    }
    if matches.len() != 1 || matches[0] == 0 || matches[0] > 86_400 {
        return Err(error("sip_binding"));
    }
    Ok(matches[0])
}
