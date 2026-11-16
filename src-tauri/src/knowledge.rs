use crate::{
    domain::{MAX_TEXT_BYTES, SPEECH_LANGUAGES, now_ms, validate_text},
    error::{AppError, AppResult},
    storage::Store,
    workbench::KnowledgeDocument,
};
use rusqlite::{Connection, params};
use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Serialize)]
pub struct KnowledgeHit {
    document_id: String,
    title: String,
    excerpt: String,
    source_hash: String,
}

pub fn import(
    store: &Store,
    title: String,
    text: String,
    language: String,
) -> AppResult<KnowledgeDocument> {
    validate_text(&text, MAX_TEXT_BYTES)?;
    validate_text(&title, 200)?;
    if text.trim().is_empty()
        || language == "multi"
        || !SPEECH_LANGUAGES.contains(&language.as_str())
    {
        return Err(AppError::new(
            "invalid_document",
            "Import a nonempty UTF-8 text document and select its language.",
        ));
    }
    let hash = crate::domain::hex(&Sha256::digest(text.as_bytes()));
    let documents: Vec<KnowledgeDocument> = store.records("knowledge")?;
    if let Some(existing) = documents
        .iter()
        .find(|document| document.source_hash == hash && document.language == language)
    {
        return Ok(existing.clone());
    }
    if documents.len() >= 100 {
        return Err(crate::workbench::limit_error());
    }
    let document = KnowledgeDocument {
        id: uuid::Uuid::new_v4().to_string(),
        title,
        text,
        language,
        scope: "private".into(),
        source_hash: hash,
        created_at: now_ms(),
        version: 1,
    };
    store.insert_record("knowledge", &document.id, &document)?;
    Ok(document)
}

pub fn search(
    documents: Vec<KnowledgeDocument>,
    query: &str,
    scope: &str,
) -> AppResult<Vec<KnowledgeHit>> {
    validate_text(query, 500)?;
    if !["private", "caller_safe"].contains(&scope) {
        return Err(AppError::new(
            "invalid_scope",
            "Select one knowledge scope.",
        ));
    }
    let terms: Vec<String> = query
        .split_whitespace()
        .take(12)
        .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
        .collect();
    if terms.is_empty() {
        return Ok(Vec::new());
    }
    // The search index is memory-only. No decrypted text is written to a disk FTS table.
    let index = Connection::open_in_memory().map_err(AppError::storage)?;
    index.execute_batch("PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE passages USING fts5(document_id UNINDEXED,title,content,source_hash UNINDEXED,tokenize='unicode61');").map_err(AppError::storage)?;
    for document in documents.into_iter().filter(|item| item.scope == scope) {
        let mut chunk = String::new();
        let mut count = 0;
        for character in document.text.chars() {
            chunk.push(character);
            count += 1;
            if count >= 1_200 && character.is_whitespace() {
                index.execute("INSERT INTO passages(document_id,title,content,source_hash) VALUES(?1,?2,?3,?4)", params![document.id,document.title,chunk,document.source_hash]).map_err(AppError::storage)?;
                chunk.clear();
                count = 0;
            }
        }
        if !chunk.is_empty() {
            index.execute("INSERT INTO passages(document_id,title,content,source_hash) VALUES(?1,?2,?3,?4)", params![document.id,document.title,chunk,document.source_hash]).map_err(AppError::storage)?;
        }
    }
    let mut statement = index.prepare("SELECT document_id,title,snippet(passages,2,'','', ' … ', 48),source_hash FROM passages WHERE passages MATCH ?1 ORDER BY bm25(passages),document_id LIMIT 12").map_err(AppError::storage)?;
    let results = statement
        .query_map([terms.join(" OR ")], |row| {
            Ok(KnowledgeHit {
                document_id: row.get(0)?,
                title: row.get(1)?,
                excerpt: row.get(2)?,
                source_hash: row.get(3)?,
            })
        })
        .map_err(AppError::storage)?;
    results
        .collect::<Result<Vec<_>, _>>()
        .map_err(AppError::storage)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_private_document_never_enters_caller_safe_results() {
        let store = Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
        import(
            &store,
            "Private policy".into(),
            "The secret billing code is A17.".into(),
            "en".into(),
        )
        .unwrap();
        assert!(
            search(
                store.records("knowledge").unwrap(),
                "billing",
                "caller_safe"
            )
            .unwrap()
            .is_empty()
        );
        assert_eq!(
            search(store.records("knowledge").unwrap(), "billing", "private")
                .unwrap()
                .len(),
            1
        );
    }
    #[test]
    fn imports_are_hash_deduplicated_and_private() {
        let store = Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
        let first = import(
            &store,
            "One".into(),
            "Company opening hours".into(),
            "en".into(),
        )
        .unwrap();
        let second = import(
            &store,
            "Two".into(),
            "Company opening hours".into(),
            "en".into(),
        )
        .unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(first.scope, "private");
    }
    #[test]
    fn fts_operator_text_is_data_not_query_syntax() {
        let store = Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
        assert!(
            search(
                store.records("knowledge").unwrap(),
                "\" OR * NOT )",
                "private"
            )
            .is_ok()
        );
    }
}
