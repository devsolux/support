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

// unicode61 reads an unspaced run as one token, so a word inside a Japanese sentence, or a Korean
// noun with its particle, would never match. A zero-width space ends the token and stays invisible.
const BREAK: char = '\u{200b}';

fn unspaced(character: char) -> bool {
    matches!(character,
        '\u{3040}'..='\u{30ff}' | '\u{31f0}'..='\u{31ff}' | '\u{3400}'..='\u{4dbf}'
        | '\u{4e00}'..='\u{9fff}' | '\u{ac00}'..='\u{d7a3}' | '\u{f900}'..='\u{faff}'
        | '\u{ff66}'..='\u{ff9f}' | '\u{20000}'..='\u{3ffff}')
}

fn tokenizable(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    for character in text.chars() {
        if unspaced(character) {
            result.extend([BREAK, character, BREAK]);
        } else {
            result.push(character);
        }
    }
    result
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
        .map(|term| format!("\"{}\"", tokenizable(term).replace('"', "\"\"")))
        .collect();
    if terms.is_empty() {
        return Ok(Vec::new());
    }
    // The search index is memory-only. No decrypted text is written to a disk FTS table.
    let index = Connection::open_in_memory().map_err(AppError::storage)?;
    index.execute_batch("PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE passages USING fts5(document_id UNINDEXED,title,content,source_hash UNINDEXED,tokenize='unicode61');").map_err(AppError::storage)?;
    for document in documents.into_iter().filter(|item| item.scope == scope) {
        let title = tokenizable(&document.title);
        let mut chunk = String::new();
        let mut count = 0;
        for character in document.text.chars() {
            chunk.push(character);
            count += 1;
            if count >= 1_200 && character.is_whitespace() {
                index.execute("INSERT INTO passages(document_id,title,content,source_hash) VALUES(?1,?2,?3,?4)", params![document.id,title,tokenizable(&chunk),document.source_hash]).map_err(AppError::storage)?;
                chunk.clear();
                count = 0;
            }
        }
        if !chunk.is_empty() {
            index.execute("INSERT INTO passages(document_id,title,content,source_hash) VALUES(?1,?2,?3,?4)", params![document.id,title,tokenizable(&chunk),document.source_hash]).map_err(AppError::storage)?;
        }
    }
    let mut statement = index.prepare("SELECT document_id,title,snippet(passages,2,'','', ' … ', 48),source_hash FROM passages WHERE passages MATCH ?1 ORDER BY bm25(passages),document_id LIMIT 12").map_err(AppError::storage)?;
    let results = statement
        .query_map([terms.join(" OR ")], |row| {
            Ok(KnowledgeHit {
                document_id: row.get(0)?,
                title: row.get::<_, String>(1)?.replace(BREAK, ""),
                excerpt: row.get::<_, String>(2)?.replace(BREAK, ""),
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
    #[test]
    fn words_inside_unspaced_japanese_and_korean_text_are_found() {
        let store = Store::open(std::path::Path::new(":memory:"), &[7; 32]).unwrap();
        for (text, language) in [
            ("この請求書は月末までに支払ってください。", "ja"),
            ("청구서를 확인해 주세요.", "ko"),
        ] {
            import(&store, "資料".into(), text.into(), language.into()).unwrap();
        }
        let find = |query| search(store.records("knowledge").unwrap(), query, "private").unwrap();
        let hits = find("請求書");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "資料");
        assert!(hits[0].excerpt.contains("この請求書は"));
        assert_eq!(find("청구서").len(), 1);
        // A phrase still needs adjacent characters in order.
        assert!(find("書求請").is_empty());
    }
}
