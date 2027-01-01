use super::*;
use std::io::{BufRead, BufReader, Write};

fn queued() -> (Store, Delivery, Integrations) {
    let store = Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
    let mut note = store.create_note().unwrap();
    note.text = "Please send a quote.".into();
    let note = store.update_note(note, 0).unwrap();
    let mut ticket = workbench::create_ticket(
        &store,
        workbench::CreateTicket {
            note_id: note.id,
            note_revision: note.revision,
            report_language: "en".into(),
            requests: vec![workbench::IntakeRequest {
                category: "quote_request".into(),
                statement: "Please send a quote.".into(),
                summary: "Synthetic quotation request.".into(),
            }],
        },
    )
    .unwrap();
    ticket.reviewed = true;
    store.save_record("tickets", &ticket.id, &ticket).unwrap();
    let config = Integrations {
        revision: 0,
        smtp: SmtpSettings {
            enabled: true,
            host: "smtp.example.invalid".into(),
            from: "sender@example.invalid".into(),
            ..Default::default()
        },
        departments: vec![workbench::Department {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Synthetic department".into(),
            enabled: true,
            priority: 1,
            categories: vec!["quote_request".into()],
            to: vec!["one@example.invalid".into()],
            cc: vec!["two@example.invalid".into()],
            fallback: false,
        }],
    };
    store
        .save_record("integrations", "default", &config)
        .unwrap();
    queue(&store, &ticket.id, ticket.revision).unwrap();
    let mut jobs = store.records::<Delivery>("deliveries").unwrap();
    assert_eq!(jobs.len(), 2);
    (store, jobs.remove(0), config)
}

// Loopback-only synthetic SMTP peer. No credential lookup, DNS, TLS downgrade in
// production, or real recipient is involved. Exercise Lettre's actual DATA response.
// It serves exactly one connection, so a second one for the message would fail.
fn submit(job: &mut Delivery, completion: Option<&'static str>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let worker = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        socket.write_all(b"220 synthetic.local ESMTP\r\n").unwrap();
        let mut reader = BufReader::new(socket.try_clone().unwrap());
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap() == 0 {
                break;
            }
            if line.starts_with("DATA") {
                socket.write_all(b"354 End with a dot\r\n").unwrap();
                loop {
                    line.clear();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == ".\r\n" {
                        break;
                    }
                }
                if let Some(response) = completion {
                    socket.write_all(response.as_bytes()).unwrap();
                } else {
                    break;
                }
            } else if line.starts_with("QUIT") {
                socket.write_all(b"221 Bye\r\n").unwrap();
                break;
            } else {
                assert!(
                    line.starts_with("EHLO")
                        || line.starts_with("MAIL FROM")
                        || line.starts_with("RCPT TO")
                        || line.starts_with("RSET"),
                    "Unexpected SMTP command"
                );
                socket.write_all(b"250 synthetic.local\r\n").unwrap();
            }
        }
    });
    let message = message(job).unwrap();
    attempt(job, &local(port), &message);
    worker.join().unwrap();
}
fn local(port: u16) -> Connector {
    Connector {
        host: "127.0.0.1".into(),
        port,
        tls: None,
        credentials: None,
    }
}

#[test]
fn recipient_acceptance_without_final_data_acceptance_is_unknown() {
    let (_, mut job, _) = queued();
    job.attempts = 1;
    submit(&mut job, None);
    assert_eq!(job.state, DeliveryState::DeliveryUnknown);
}
#[test]
fn only_final_submission_success_is_marked_submitted() {
    let (_, mut job, _) = queued();
    submit(&mut job, Some("250 Message accepted\r\n"));
    assert_eq!(job.state, DeliveryState::Submitted);
}
#[test]
fn an_address_the_server_cannot_take_is_a_known_failure() {
    let (_, mut job, _) = queued();
    job.recipient = "info@müller.example".into();
    submit(&mut job, Some("250 Message accepted\r\n"));
    assert_eq!(job.state, DeliveryState::Failed);
    assert_eq!(job.error_code.as_deref(), Some("smtp_unsupported"));
}
#[test]
fn an_interrupted_delivery_is_settled_as_soon_as_the_store_allows_it() {
    let full = || Err(AppError::new("storage", "Synthetic full disk."));
    let mut interrupted = false;
    assert!(!settle(&mut interrupted, false, || unreachable!()));
    assert!(!settle(&mut interrupted, true, full));
    // The next rounds have nothing to send, and the delivery still has to be settled.
    assert!(!settle(&mut interrupted, false, full));
    assert!(settle(&mut interrupted, false, || Ok(())));
    assert!(!settle(&mut interrupted, false, || unreachable!()));
}
#[test]
fn explicit_transient_rejections_have_a_bounded_retry_budget() {
    let (_, mut job, _) = queued();
    job.attempts = 1;
    submit(&mut job, Some("450 Temporarily rejected\r\n"));
    assert_eq!(job.state, DeliveryState::Pending);
    assert!(job.next_attempt > now_ms());
    job.attempts = 5;
    submit(&mut job, Some("450 Temporarily rejected\r\n"));
    assert_eq!(job.state, DeliveryState::Failed);
}
#[test]
fn unreachable_servers_retry_automatically_instead_of_delivery_unknown() {
    let (_, mut job, _) = queued();
    job.attempts = 1;
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
    let message = message(&job).unwrap();
    attempt(&mut job, &local(port), &message);
    assert_eq!(job.state, DeliveryState::Pending);
    assert_eq!(job.error_code.as_deref(), Some("smtp_unreachable"));
    assert!(job.next_attempt > now_ms());
}
#[test]
fn permanent_rejection_never_automatically_retries() {
    let (_, mut job, _) = queued();
    submit(&mut job, Some("550 Rejected\r\n"));
    assert_eq!(job.state, DeliveryState::Failed);
}
#[test]
fn recipient_receipts_and_crash_recovery_remain_independent() {
    let (store, mut job, _) = queued();
    assert_eq!(message(&job).unwrap().envelope().to().len(), 1);
    job.state = DeliveryState::Sending;
    store.save_record("deliveries", &job.id, &job).unwrap();
    recover(&store).unwrap();
    let jobs = store.records::<Delivery>("deliveries").unwrap();
    assert_eq!(
        jobs.iter()
            .filter(|item| item.state == DeliveryState::DeliveryUnknown)
            .count(),
        1
    );
    assert_eq!(
        jobs.iter()
            .filter(|item| item.state == DeliveryState::Pending)
            .count(),
        1
    );
}
#[test]
fn revoked_audiences_and_unreviewed_restores_cannot_send() {
    let (store, job, mut config) = queued();
    assert!(authorized(&job, &config));
    config.departments[0].cc.clear();
    assert!(!authorized(&job, &config));
    require_reviewed_intake(&store, &job).unwrap();
    let mut ticket: Ticket = store.record("tickets", &job.ticket_id).unwrap().unwrap();
    ticket.reviewed = false;
    store.save_record("tickets", &ticket.id, &ticket).unwrap();
    assert_eq!(
        require_reviewed_intake(&store, &job).unwrap_err().code,
        "review_required"
    );
}

#[test]
fn oversized_handoffs_cannot_create_unrestorable_delivery_records() {
    let (store, _, _) = queued();
    let mut note = store.create_note().unwrap();
    note.text = "x".repeat(8_000);
    let note = store.update_note(note, 0).unwrap();
    let mut ticket = workbench::create_ticket(
        &store,
        workbench::CreateTicket {
            note_id: note.id.clone(),
            note_revision: note.revision,
            report_language: "en".into(),
            requests: (0..13)
                .map(|_| workbench::IntakeRequest {
                    category: "quote_request".into(),
                    statement: note.text.clone(),
                    summary: "s".repeat(8_000),
                })
                .collect(),
        },
    )
    .unwrap();
    ticket.reviewed = true;
    store.save_record("tickets", &ticket.id, &ticket).unwrap();
    let before = store.records::<Delivery>("deliveries").unwrap().len();
    assert_eq!(
        queue(&store, &ticket.id, ticket.revision).unwrap_err().code,
        "text_limit"
    );
    assert_eq!(
        store.records::<Delivery>("deliveries").unwrap().len(),
        before
    );
    assert!(
        !store
            .record::<Ticket>("tickets", &ticket.id)
            .unwrap()
            .unwrap()
            .queued
    );
}
