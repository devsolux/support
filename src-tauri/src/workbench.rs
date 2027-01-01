use crate::{
    domain::{Note, UI_LOCALES, now_ms, validate_text},
    error::{AppError, AppResult},
    storage::Store,
};
use serde::{Deserialize, Serialize};

pub const INTENTS: [&str; 8] = [
    "information_request",
    "quote_request",
    "booking_request",
    "order_request",
    "complaint",
    "technical_support",
    "callback_request",
    "other",
];
pub const MAX_RECORDS: usize = 1_000;

pub fn next_revision(value: i64) -> AppResult<i64> {
    if !(0..9_007_199_254_740_991).contains(&value) {
        return Err(limit_error());
    }
    Ok(value + 1)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TicketStatus {
    InProgress,
    #[default]
    Open,
    Resolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryState {
    Pending,
    Sending,
    Submitted,
    DeliveryUnknown,
    Failed,
    Held,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IntakeRequest {
    pub category: String,
    pub statement: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewEvent {
    pub at: i64,
    pub action: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ticket {
    pub id: String,
    pub note_id: String,
    pub note_revision: i64,
    pub title: String,
    pub transcript: String,
    pub requests: Vec<IntakeRequest>,
    pub report_language: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub revision: i64,
    pub reviewed: bool,
    pub review_reasons: Vec<String>,
    pub history: Vec<ReviewEvent>,
    pub queued: bool,
    pub status: TicketStatus,
}

impl Ticket {
    pub fn projected_status(&self, deliveries: &[Delivery]) -> TicketStatus {
        let states: Vec<_> = deliveries
            .iter()
            .filter(|item| item.ticket_id == self.id)
            .map(|item| item.state)
            .collect();
        project_status(
            self.reviewed,
            !self.review_reasons.is_empty(),
            self.queued,
            &states,
        )
    }
}

pub fn project_status(
    reviewed: bool,
    blocking_review: bool,
    queued: bool,
    states: &[DeliveryState],
) -> TicketStatus {
    use DeliveryState::*;
    if !reviewed
        || blocking_review
        || states
            .iter()
            .any(|state| matches!(state, Failed | Held | DeliveryUnknown | Cancelled))
    {
        return TicketStatus::Open;
    }
    if !queued
        || states.is_empty()
        || states
            .iter()
            .any(|state| matches!(state, Pending | Sending))
    {
        return TicketStatus::InProgress;
    }
    TicketStatus::Resolved
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateTicket {
    pub note_id: String,
    pub note_revision: i64,
    pub requests: Vec<IntakeRequest>,
    pub report_language: String,
}

pub fn create_ticket(store: &Store, input: CreateTicket) -> AppResult<Ticket> {
    let note = store.note(&input.note_id)?;
    if note.revision != input.note_revision {
        return Err(AppError::new(
            "conflict",
            "The source note changed. Review its latest text.",
        ));
    }
    if store.records::<Ticket>("tickets")?.len() >= MAX_RECORDS {
        return Err(limit_error());
    }
    validate_requests(&note, &input.requests)?;
    if !UI_LOCALES.contains(&input.report_language.as_str()) {
        return Err(AppError::new(
            "invalid_language",
            "Select a supported report language.",
        ));
    }
    let now = now_ms();
    let ticket = Ticket {
        id: uuid::Uuid::new_v4().to_string(),
        note_id: note.id,
        note_revision: note.revision,
        title: note.title,
        transcript: note.text,
        requests: input.requests,
        report_language: input.report_language,
        created_at: now,
        updated_at: now,
        revision: 0,
        reviewed: false,
        review_reasons: note.warning.into_iter().collect(),
        history: vec![ReviewEvent {
            at: now,
            action: "created".into(),
            reason: "Text intake created by the local operator.".into(),
        }],
        queued: false,
        status: TicketStatus::Open,
    };
    store.insert_record("tickets", &ticket.id, &ticket)?;
    Ok(ticket)
}

fn validate_requests(note: &Note, requests: &[IntakeRequest]) -> AppResult<()> {
    if requests.is_empty() || requests.len() > 20 || note.text.trim().is_empty() {
        return Err(AppError::new(
            "invalid_report",
            "Provide one to twenty evidence-backed requests.",
        ));
    }
    for request in requests {
        validate_text(&request.statement, 8_000)?;
        validate_text(&request.summary, 8_000)?;
        if !INTENTS.contains(&request.category.as_str())
            || request.statement.trim().is_empty()
            || request.summary.trim().is_empty()
            || !note.text.contains(request.statement.as_str())
        {
            return Err(AppError::new(
                "invalid_report",
                "Each request needs an exact source quotation, a summary, and an allowed category.",
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SmtpSecurity {
    Tls,
    Starttls,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SmtpSettings {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub security: SmtpSecurity,
    pub username: String,
    pub from: String,
}
impl Default for SmtpSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            host: String::new(),
            port: 465,
            security: SmtpSecurity::Tls,
            username: String::new(),
            from: String::new(),
        }
    }
}
impl SmtpSettings {
    pub fn validate(&self) -> AppResult<()> {
        let invalid = || {
            AppError::new(
                "invalid_smtp",
                "Enter a valid SMTP hostname, port, and username.",
            )
        };
        // The page checks these limits for an unused account too, so a restored one has to meet them.
        if self.port == 0
            || self.username.len() > 320
            || self.username.chars().any(char::is_control)
        {
            return Err(invalid());
        }
        if !self.enabled && self.host.is_empty() && self.from.is_empty() {
            return Ok(());
        }
        if self.host.is_empty()
            || self.host.len() > 253
            || self
                .host
                .chars()
                .any(|c| !(c.is_ascii_alphanumeric() || c == '.' || c == '-'))
        {
            return Err(invalid());
        }
        validate_address(&self.from)?;
        Ok(())
    }
    pub fn same_account(&self, other: &Self) -> bool {
        self.host == other.host
            && self.port == other.port
            && self.security == other.security
            && self.username == other.username
            && self.from == other.from
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Department {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub priority: u32,
    pub categories: Vec<String>,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub fallback: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Integrations {
    pub revision: i64,
    pub smtp: SmtpSettings,
    pub departments: Vec<Department>,
}

pub fn validate_address(value: &str) -> AppResult<()> {
    if value.is_empty()
        || value.len() > 320
        || value.chars().any(|c| c.is_control() || c.is_whitespace())
        || value.parse::<lettre::Address>().is_err()
    {
        return Err(AppError::new(
            "invalid_address",
            "Enter a mailbox address without display names or control characters.",
        ));
    }
    Ok(())
}

impl Integrations {
    pub fn validate(&self) -> AppResult<()> {
        self.smtp.validate()?;
        if !(0..9_007_199_254_740_991).contains(&self.revision) || self.departments.len() > 50 {
            return Err(limit_error());
        }
        let mut ids = std::collections::HashSet::new();
        for department in &self.departments {
            if uuid::Uuid::parse_str(&department.id).is_err()
                || !ids.insert(&department.id)
                || department.name.trim().is_empty()
                || department.name.len() > 120
                || department.name.chars().any(char::is_control)
                || department.to.is_empty()
                || department.to.len() + department.cc.len() > 30
                || department.categories.len() > INTENTS.len()
                || department
                    .categories
                    .iter()
                    .any(|category| !INTENTS.contains(&category.as_str()))
            {
                return Err(AppError::new(
                    "invalid_route",
                    "Check department identity, categories, and recipients.",
                ));
            }
            let mut audience = std::collections::HashSet::new();
            for recipient in department.to.iter().chain(&department.cc) {
                validate_address(recipient)?;
                let (local, domain) = recipient
                    .rsplit_once('@')
                    .ok_or_else(|| AppError::new("invalid_address", "Enter a mailbox address."))?;
                // Domain names are case-insensitive; mailbox local parts are preserved.
                if !audience.insert(format!("{local}@{}", domain.to_ascii_lowercase())) {
                    return Err(AppError::new(
                        "invalid_route",
                        "A recipient may appear only once in a department audience.",
                    ));
                }
            }
        }
        for (index, left) in self
            .departments
            .iter()
            .enumerate()
            .filter(|(_, item)| item.enabled)
        {
            for right in self
                .departments
                .iter()
                .skip(index + 1)
                .filter(|item| item.enabled)
            {
                if (left.fallback && right.fallback)
                    || (left.priority == right.priority
                        && left
                            .categories
                            .iter()
                            .any(|category| right.categories.contains(category)))
                {
                    return Err(AppError::new(
                        "routing_conflict",
                        "Enabled rules must have unambiguous priorities and one review fallback.",
                    ));
                }
            }
        }
        Ok(())
    }
    pub fn destination(&self, category: &str) -> Option<&Department> {
        self.departments
            .iter()
            .filter(|item| item.enabled && item.categories.iter().any(|value| value == category))
            .min_by_key(|item| item.priority)
            .or_else(|| {
                self.departments
                    .iter()
                    .find(|item| item.enabled && item.fallback)
            })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Delivery {
    pub id: String,
    pub ticket_id: String,
    pub department_id: String,
    pub department: String,
    pub recipient: String,
    pub recipient_kind: String,
    pub state: DeliveryState,
    pub attempts: u32,
    pub next_attempt: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub message_id: String,
    pub error_code: Option<String>,
    pub smtp: SmtpSettings,
    pub audience_to: Vec<String>,
    pub audience_cc: Vec<String>,
    pub subject: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KnowledgeDocument {
    pub id: String,
    pub title: String,
    pub text: String,
    pub language: String,
    pub scope: String,
    pub source_hash: String,
    pub created_at: i64,
    pub version: u32,
}

#[derive(Serialize)]
pub struct WorkbenchSnapshot {
    pub revision: i64,
    pub tickets: Vec<Ticket>,
    pub deliveries: Vec<Delivery>,
    pub documents: Vec<KnowledgeDocument>,
    pub integrations: Integrations,
    pub smtp_credential: String,
}

pub fn integrations(store: &Store) -> AppResult<Integrations> {
    Ok(store.record("integrations", "default")?.unwrap_or_default())
}
pub fn snapshot(store: &Store) -> AppResult<WorkbenchSnapshot> {
    let deliveries: Vec<Delivery> = store.records("deliveries")?;
    let mut tickets: Vec<Ticket> = store.records("tickets")?;
    for ticket in &mut tickets {
        ticket.status = ticket.projected_status(&deliveries);
    }
    tickets.sort_by_key(|ticket| std::cmp::Reverse(ticket.updated_at));
    let smtp_credential =
        store.credential_status(&crate::handoff::secret_name(&integrations(store)?.smtp))?;
    Ok(WorkbenchSnapshot {
        revision: store.workbench_revision()?,
        tickets,
        deliveries,
        documents: store.records("knowledge")?,
        integrations: integrations(store)?,
        smtp_credential: smtp_credential.into(),
    })
}

pub fn limit_error() -> AppError {
    AppError::new(
        "workspace_limit",
        "The local workspace capacity has been reached. Export data and remove unneeded records.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_unused_smtp_account_keeps_the_limits_of_the_page() {
        let valid = |change: fn(&mut SmtpSettings)| {
            let mut settings = SmtpSettings::default();
            change(&mut settings);
            settings.validate().is_ok()
        };
        assert!(valid(|_| ()));
        assert!(!valid(|settings| settings.port = 0));
        assert!(!valid(|settings| settings.username = "a".repeat(321)));
        assert!(!valid(|settings| settings.username = "a\nb".into()));
    }
    #[test]
    fn unresolved_review_wins_over_successful_handoff() {
        assert_eq!(
            project_status(true, true, true, &[DeliveryState::Submitted]),
            TicketStatus::Open
        );
    }
    #[test]
    fn only_known_success_resolves_a_ticket() {
        for state in [
            DeliveryState::Pending,
            DeliveryState::Sending,
            DeliveryState::Failed,
            DeliveryState::DeliveryUnknown,
            DeliveryState::Held,
            DeliveryState::Cancelled,
        ] {
            assert_ne!(
                project_status(true, false, true, &[state]),
                TicketStatus::Resolved
            );
        }
        assert_eq!(
            project_status(true, false, true, &[DeliveryState::Submitted]),
            TicketStatus::Resolved
        );
        assert_eq!(
            project_status(true, false, true, &[]),
            TicketStatus::InProgress
        );
    }
    #[test]
    fn evidence_must_be_a_real_source_quote() {
        let mut note = Note::new();
        note.text = "Do not book anything. Please send a quote.".into();
        let valid = IntakeRequest {
            category: "quote_request".into(),
            statement: "Please send a quote.".into(),
            summary: "Quotation requested.".into(),
        };
        assert!(validate_requests(&note, std::slice::from_ref(&valid)).is_ok());
        let invalid = IntakeRequest {
            statement: "Book a table".into(),
            ..valid
        };
        assert!(validate_requests(&note, &[invalid]).is_err());
    }
    #[test]
    fn headers_cannot_be_injected_into_a_mailbox() {
        assert!(validate_address("help@example.com\r\nBcc: attacker@example.com").is_err());
        assert!(validate_address("Support <help@example.com>").is_err());
        assert!(validate_address("Support@example.com").is_ok());
    }
    #[test]
    fn disabled_smtp_needs_no_account() {
        assert!(SmtpSettings::default().validate().is_ok());
    }
    #[test]
    fn hostnames_do_not_accept_urls() {
        let settings = SmtpSettings {
            host: "https://smtp.example.com/path".into(),
            from: "staff@example.com".into(),
            ..Default::default()
        };
        assert!(settings.validate().is_err());
    }
}
