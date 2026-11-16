use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, SocketAddr};

pub const MAX_TRUNKS: usize = 16;
pub const PROFILE_VERSION: u32 = 1;

pub fn error(code: &'static str) -> AppError {
    AppError::new(
        code,
        "Telephony operation rejected. See the localized diagnostic code.",
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryMode {
    Registration,
    Direct,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Transport {
    Udp,
    Tcp,
    Tls,
}
impl Transport {
    pub fn sip(self) -> rsipstack::sip::Transport {
        match self {
            Self::Udp => rsipstack::sip::Transport::Udp,
            Self::Tcp => rsipstack::sip::Transport::Tcp,
            Self::Tls => rsipstack::sip::Transport::Tls,
        }
    }
}
#[derive(Clone, Serialize)]
pub struct ProviderProfile {
    pub id: &'static str,
    pub product: &'static str,
    pub version: u32,
    pub mode: DeliveryMode,
    pub transports: Vec<Transport>,
    pub source: &'static str,
    pub check_available: bool,
}
// Product facts are deliberately distinct from interoperability qualification.
// No registrar, credential, or source address is inferred from the brand.
pub fn profiles() -> Vec<ProviderProfile> {
    vec![
        ProviderProfile {
            id: "easybell-sip-trunk",
            product: "Easybell SIP Trunk",
            version: PROFILE_VERSION,
            mode: DeliveryMode::Registration,
            transports: vec![Transport::Udp, Transport::Tcp, Transport::Tls],
            source: "https://www.easybell.de/hilfe/ergebnis/voip-experteneinstellungen/",
            check_available: true,
        },
        ProviderProfile {
            id: "sipgate-trunking",
            product: "sipgate trunking",
            version: PROFILE_VERSION,
            mode: DeliveryMode::Registration,
            transports: vec![Transport::Udp],
            source: "https://help.sipgate.de/trunking/wie-konfiguriere-ich-asterisk-fuer-sipgate-trunking",
            check_available: true,
        },
        ProviderProfile {
            id: "placetel-sip-trunking",
            product: "Placetel SIP-Trunking",
            version: PROFILE_VERSION,
            mode: DeliveryMode::Registration,
            transports: vec![Transport::Udp],
            source: "https://www.placetel.de/hilfe/sip-trunking/anbindung-mit-asterisk-pjsip",
            check_available: true,
        },
        ProviderProfile {
            id: "nfon-nconnect-voice",
            product: "NFON Nconnect Voice",
            version: PROFILE_VERSION,
            mode: DeliveryMode::Registration,
            transports: vec![],
            source: "https://www.nfon.com/en/help-center/",
            check_available: false,
        },
        ProviderProfile {
            id: "twilio-elastic",
            product: "Twilio Elastic SIP Trunking · Origination",
            version: PROFILE_VERSION,
            mode: DeliveryMode::Direct,
            transports: vec![Transport::Udp, Transport::Tcp],
            source: "https://www.twilio.com/docs/sip-trunking",
            check_available: true,
        },
    ]
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrunkConfig {
    pub id: String,
    pub name: String,
    pub profile_id: String,
    pub profile_version: u32,
    pub mode: DeliveryMode,
    pub transport: Transport,
    pub registrar: String,
    pub port: u16,
    pub identity: String,
    pub username: String,
    pub bind: SocketAddr,
    pub advertised: SocketAddr,
    pub renewal_seconds: u32,
    pub trusted_ips: Vec<IpAddr>,
    pub tls_ca_pem: String,
    pub diagnostic_number: String,
    pub enabled: bool,
}

impl TrunkConfig {
    pub fn normalized(mut self) -> AppResult<Self> {
        self.name = self.name.trim().to_string();
        self.registrar = self.registrar.trim().to_ascii_lowercase();
        if uuid::Uuid::parse_str(&self.id).is_err()
            || self.name.is_empty()
            || self.name.len() > 100
            || self.name.chars().any(char::is_control)
            || self.profile_version != PROFILE_VERSION
            || self.port == 0
            || self.bind.port() == 0
            || self.advertised.port() == 0
            || self.advertised.ip().is_unspecified()
            || self.advertised.ip().is_multicast()
            || self.bind.ip().is_multicast()
            || self.bind.is_ipv4() != self.advertised.is_ipv4()
            || !(60..=3600).contains(&self.renewal_seconds)
            || self.trusted_ips.is_empty()
            || self.trusted_ips.len() > 64
            || self
                .trusted_ips
                .iter()
                .any(|ip| ip.is_unspecified() || ip.is_multicast())
            || self.tls_ca_pem.len() > 128_000
        {
            return Err(error("sip_invalid_config"));
        }
        self.trusted_ips.sort();
        self.trusted_ips.dedup();
        let profile = profiles()
            .into_iter()
            .find(|p| p.id == self.profile_id)
            .ok_or_else(|| error("sip_profile"))?;
        if !profile.check_available {
            return Err(error("sip_profile_unreviewed"));
        }
        if self.mode != profile.mode || !profile.transports.contains(&self.transport) {
            return Err(error("sip_transport"));
        }
        if self.transport == Transport::Tls {
            if !self.tls_ca_pem.contains("-----BEGIN CERTIFICATE-----")
                || self.tls_ca_pem.contains("PRIVATE KEY")
            {
                return Err(error("sip_tls_ca"));
            }
            // TLS connections use a retained outbound flow; there is no unverified TLS listener.
            if self.mode == DeliveryMode::Direct {
                return Err(error("sip_transport"));
            }
        } else if !self.tls_ca_pem.is_empty() {
            return Err(error("sip_tls_ca"));
        }
        if self.mode == DeliveryMode::Registration {
            if !valid_host(&self.registrar)
                || !valid_user(&self.identity)
                || !valid_user(&self.username)
            {
                return Err(error("sip_invalid_config"));
            }
        } else if !self.registrar.is_empty()
            || !self.identity.is_empty()
            || !self.username.is_empty()
        {
            return Err(error("sip_invalid_config"));
        }
        if self.mode == DeliveryMode::Direct {
            self.diagnostic_number = super::numbers::normalize(&self.diagnostic_number, None)?;
        } else if !self.diagnostic_number.is_empty() {
            return Err(error("sip_invalid_config"));
        }
        Ok(self)
    }
    pub fn account_key(&self) -> String {
        format!("{}:{}:{}", self.registrar, self.port, self.username)
    }
}
fn valid_user(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+._-".contains(&b))
}
fn valid_host(value: &str) -> bool {
    if value.parse::<IpAddr>().is_ok() {
        return true;
    }
    !value.is_empty()
        && value.len() <= 253
        && value.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum SecretEdit {
    Keep,
    Replace { value: String },
    Clear,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SavedTrunk {
    pub config: TrunkConfig,
    pub checked_at: i64,
    pub secret_ref: Option<String>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TelephonySettings {
    pub revision: u64,
    pub trunks: Vec<SavedTrunk>,
    pub numbers: Vec<super::numbers::PhoneNumber>,
    pub commits: Vec<CommitResult>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommitResult {
    pub request_id: String,
    pub trunk_id: String,
    pub revision: u64,
}

impl crate::storage::Store {
    pub fn telephony(&self) -> AppResult<TelephonySettings> {
        Ok(self.record("settings", "telephony-v1")?.unwrap_or_default())
    }
    pub(crate) fn save_telephony(&self, value: &TelephonySettings) -> AppResult<()> {
        self.save_record("settings", "telephony-v1", value)
    }
}

#[cfg(test)]
pub fn fixture() -> TrunkConfig {
    TrunkConfig {
        id: uuid::Uuid::new_v4().to_string(),
        name: "Test trunk".into(),
        profile_id: "easybell-sip-trunk".into(),
        profile_version: 1,
        mode: DeliveryMode::Registration,
        transport: Transport::Udp,
        registrar: "127.0.0.1".into(),
        port: 5060,
        identity: "test".into(),
        username: "test".into(),
        bind: "127.0.0.1:5062".parse().unwrap(),
        advertised: "127.0.0.1:5062".parse().unwrap(),
        renewal_seconds: 60,
        trusted_ips: vec!["127.0.0.1".parse().unwrap()],
        tls_ca_pem: String::new(),
        diagnostic_number: String::new(),
        enabled: true,
    }
}
