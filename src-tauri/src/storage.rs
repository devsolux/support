use crate::{
    domain::{MAX_NOTES, MAX_TEXT_BYTES, ModelInfo, Note, Settings, now_ms, validate_text},
    error::{AppError, AppResult},
};
use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, Generate, KeyInit, Payload},
};
use rusqlite::{Connection, OptionalExtension, params};
use std::{cell::OnceCell, collections::BTreeSet, path::Path, time::Duration};
use zeroize::Zeroizing;

/// Supplies the data key, and is told whether sealed rows already depend on it.
type KeySource = Box<dyn Fn(bool) -> AppResult<Zeroizing<Vec<u8>>> + Send>;

pub struct Store {
    db: Connection,
    key: KeySource,
    // Loaded by the first sealed read or write, so an empty workspace never opens the
    // credential store. A failed load stays unset and is retried by the next operation.
    cipher: OnceCell<Aes256Gcm>,
}

impl Store {
    #[cfg(test)]
    pub fn open(path: &Path, key: &[u8]) -> AppResult<Self> {
        let key = key.to_vec();
        Self::open_deferred(path, move |_| Ok(Zeroizing::new(key.clone())))
    }

    pub fn open_deferred(
        path: &Path,
        key: impl Fn(bool) -> AppResult<Zeroizing<Vec<u8>>> + Send + 'static,
    ) -> AppResult<Self> {
        let db = Connection::open(path).map_err(AppError::storage)?;
        db.busy_timeout(Duration::from_secs(5))
            .map_err(AppError::storage)?;
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(AppError::storage)?;
        if version > 2 {
            return Err(AppError::new(
                "schema_newer",
                "This workspace requires a newer Support version.",
            ));
        }
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
             PRAGMA secure_delete=ON;
             CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), payload BLOB NOT NULL);
             CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL, payload BLOB NOT NULL);
             CREATE TABLE IF NOT EXISTS models (id TEXT PRIMARY KEY, name TEXT NOT NULL, size_bytes INTEGER NOT NULL, multilingual INTEGER NOT NULL);")
            .map_err(AppError::storage)?;
        db.execute_batch("BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS records (namespace TEXT NOT NULL, id TEXT NOT NULL, payload BLOB NOT NULL, PRIMARY KEY(namespace,id));
            CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
            INSERT OR IGNORE INTO metadata(name,value) VALUES('workbench_revision',0);
            PRAGMA user_version=2; COMMIT;").map_err(AppError::storage)?;
        let store = Self {
            db,
            key: Box::new(key),
            cipher: OnceCell::new(),
        };
        // With no sealed rows there is no earlier credential to look up.
        if !store.holds_sealed_data()? {
            store.set_credentials_indexed()?;
        }
        Ok(store)
    }

    #[cfg(test)]
    pub fn forget_credential_index(&self) {
        self.db
            .execute("DELETE FROM metadata WHERE name='credential_index'", [])
            .unwrap();
    }

    fn holds_sealed_data(&self) -> AppResult<bool> {
        self.db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM settings) OR EXISTS(SELECT 1 FROM notes)
                 OR EXISTS(SELECT 1 FROM records)",
                [],
                |row| row.get(0),
            )
            .map_err(AppError::storage)
    }

    fn cipher(&self) -> AppResult<&Aes256Gcm> {
        if let Some(cipher) = self.cipher.get() {
            return Ok(cipher);
        }
        let key = (self.key)(self.holds_sealed_data()?)?;
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(AppError::internal)?;
        Ok(self.cipher.get_or_init(|| cipher))
    }

    pub fn credentials_indexed(&self) -> AppResult<bool> {
        self.db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM metadata WHERE name='credential_index')",
                [],
                |row| row.get(0),
            )
            .map_err(AppError::storage)
    }

    pub fn set_credentials_indexed(&self) -> AppResult<()> {
        self.db
            .execute(
                "INSERT OR IGNORE INTO metadata(name,value) VALUES('credential_index',1)",
                [],
            )
            .map_err(AppError::storage)?;
        Ok(())
    }

    /// Reports a credential from the sealed index. Showing a status must never read a secret,
    /// because each read can raise an operating system prompt.
    pub fn credential_status(&self, name: &str) -> AppResult<&'static str> {
        if !self.credentials_indexed()? {
            return Ok("locked");
        }
        Ok(if self.saved_credentials()?.contains(name) {
            "saved"
        } else {
            "missing"
        })
    }

    // Record identifiers are stored in the clear and an SMTP secret name digests the account, so
    // the names stay together inside one sealed payload.
    pub fn saved_credentials(&self) -> AppResult<BTreeSet<String>> {
        Ok(self.record("credentials", "index")?.unwrap_or_default())
    }

    pub fn note_credential(&self, name: &str, saved: bool) -> AppResult<()> {
        let mut names = self.saved_credentials()?;
        let changed = if saved {
            names.insert(name.to_owned())
        } else {
            names.remove(name)
        };
        if changed {
            self.save_record("credentials", "index", &names)?;
        }
        Ok(())
    }

    pub(crate) fn seal(&self, context: &str, value: &[u8]) -> AppResult<Vec<u8>> {
        let nonce = Nonce::try_generate().map_err(AppError::internal)?;
        let encrypted = self
            .cipher()?
            .encrypt(
                &nonce,
                Payload {
                    msg: value,
                    aad: context.as_bytes(),
                },
            )
            .map_err(|_| AppError::new("encryption", "The local data could not be encrypted."))?;
        let mut payload = Vec::with_capacity(12 + encrypted.len());
        payload.extend_from_slice(&nonce);
        payload.extend(encrypted);
        Ok(payload)
    }

    pub(crate) fn unseal(&self, context: &str, payload: &[u8]) -> AppResult<Vec<u8>> {
        if payload.len() < 28 {
            return Err(AppError::new(
                "data_corrupt",
                "An encrypted record is incomplete.",
            ));
        }
        let nonce = Nonce::try_from(&payload[..12]).map_err(AppError::internal)?;
        self.cipher()?
            .decrypt(
                &nonce,
                Payload {
                    msg: &payload[12..],
                    aad: context.as_bytes(),
                },
            )
            .map_err(|_| {
                AppError::new(
                    "data_corrupt",
                    "A local record could not be decrypted. Its contents have not been replaced.",
                )
            })
    }

    pub fn settings(&self) -> AppResult<Settings> {
        let payload: Option<Vec<u8>> = self
            .db
            .query_row("SELECT payload FROM settings WHERE id=1", [], |row| {
                row.get(0)
            })
            .optional()
            .map_err(AppError::storage)?;
        match payload {
            None => Ok(Settings::default()),
            Some(payload) => {
                let value = Settings::from_stored(&self.unseal("settings:1", &payload)?)
                    .map_err(AppError::storage)?;
                value.validate()?;
                Ok(value)
            }
        }
    }

    pub fn save_settings(&self, settings: &Settings) -> AppResult<()> {
        settings.validate()?;
        let payload = self.seal(
            "settings:1",
            &serde_json::to_vec(settings).map_err(AppError::internal)?,
        )?;
        self.db.execute("INSERT INTO settings(id,payload) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload", [payload])
            .map_err(AppError::storage)?;
        Ok(())
    }

    pub fn create_note(&self) -> AppResult<Note> {
        let count: usize = self
            .db
            .query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))
            .map_err(AppError::storage)?;
        if count >= MAX_NOTES {
            return Err(AppError::new(
                "history_full",
                "The local note limit has been reached. Export and delete notes before creating another.",
            ));
        }
        let note = Note::new();
        let payload = self.seal(
            &note.id,
            &serde_json::to_vec(&note).map_err(AppError::internal)?,
        )?;
        self.db
            .execute(
                "INSERT INTO notes(id,updated_at,revision,payload) VALUES(?1,?2,?3,?4)",
                params![note.id, note.updated_at, note.revision, payload],
            )
            .map_err(AppError::storage)?;
        Ok(note)
    }

    pub fn note(&self, id: &str) -> AppResult<Note> {
        let payload: Option<Vec<u8>> = self
            .db
            .query_row("SELECT payload FROM notes WHERE id=?1", [id], |row| {
                row.get(0)
            })
            .optional()
            .map_err(AppError::storage)?;
        let payload =
            payload.ok_or_else(|| AppError::new("note_missing", "The note no longer exists."))?;
        serde_json::from_slice(&self.unseal(id, &payload)?).map_err(AppError::storage)
    }

    pub fn notes(&self) -> AppResult<Vec<Note>> {
        let mut statement = self
            .db
            .prepare("SELECT id,payload FROM notes ORDER BY updated_at DESC, id ASC LIMIT 1000")
            .map_err(AppError::storage)?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
            })
            .map_err(AppError::storage)?;
        let mut notes = Vec::new();
        for row in rows {
            let (id, payload) = row.map_err(AppError::storage)?;
            notes.push(
                serde_json::from_slice(&self.unseal(&id, &payload)?).map_err(AppError::storage)?,
            );
        }
        Ok(notes)
    }

    pub fn update_note(&self, mut note: Note, expected_revision: i64) -> AppResult<Note> {
        validate_text(&note.text, MAX_TEXT_BYTES)?;
        validate_text(&note.ai_text, crate::domain::MAX_AI_OUTPUT_BYTES)?;
        validate_text(&note.title, 200)?;
        note.updated_at = now_ms();
        // The page cannot read a larger number, and one such note would keep the whole workspace closed.
        note.revision = crate::workbench::next_revision(expected_revision)
            .map_err(|_| AppError::new("conflict", "The note revision is invalid."))?;
        let payload = self.seal(
            &note.id,
            &serde_json::to_vec(&note).map_err(AppError::internal)?,
        )?;
        let changed = self
            .db
            .execute(
                "UPDATE notes SET updated_at=?1,revision=?2,payload=?3 WHERE id=?4 AND revision=?5",
                params![
                    note.updated_at,
                    note.revision,
                    payload,
                    note.id,
                    expected_revision
                ],
            )
            .map_err(AppError::storage)?;
        if changed != 1 {
            return Err(AppError::new(
                "conflict",
                "This note changed while you were editing. Reload it before saving.",
            ));
        }
        Ok(note)
    }

    pub fn delete_note(&self, id: &str) -> AppResult<()> {
        self.db
            .execute("DELETE FROM notes WHERE id=?1", [id])
            .map_err(AppError::storage)?;
        Ok(())
    }

    pub fn transaction<T>(&self, operation: impl FnOnce(&Self) -> AppResult<T>) -> AppResult<T> {
        let transaction = self.db.unchecked_transaction().map_err(AppError::storage)?;
        let result = operation(self)?;
        transaction.commit().map_err(AppError::storage)?;
        Ok(result)
    }

    pub fn workbench_revision(&self) -> AppResult<i64> {
        self.db
            .query_row(
                "SELECT value FROM metadata WHERE name='workbench_revision'",
                [],
                |row| row.get(0),
            )
            .map_err(AppError::storage)
    }

    fn changed(&self) -> AppResult<()> {
        let changed = self.db.execute("UPDATE metadata SET value=value+1 WHERE name='workbench_revision' AND value < 9007199254740991", []).map_err(AppError::storage)?;
        if changed != 1 {
            return Err(crate::workbench::limit_error());
        }
        Ok(())
    }

    fn write_record(&self, operation: impl FnOnce(&Self) -> AppResult<()>) -> AppResult<()> {
        // A record and its event revision must commit together, including outside a larger workflow.
        if self.db.is_autocommit() {
            self.transaction(operation)
        } else {
            operation(self)
        }
    }

    pub fn record<T: serde::de::DeserializeOwned>(
        &self,
        namespace: &str,
        id: &str,
    ) -> AppResult<Option<T>> {
        let payload: Option<Vec<u8>> = self
            .db
            .query_row(
                "SELECT payload FROM records WHERE namespace=?1 AND id=?2",
                params![namespace, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(AppError::storage)?;
        payload
            .map(|value| {
                serde_json::from_slice(&self.unseal(&format!("{namespace}:{id}"), &value)?)
                    .map_err(AppError::storage)
            })
            .transpose()
    }

    pub fn records<T: serde::de::DeserializeOwned>(&self, namespace: &str) -> AppResult<Vec<T>> {
        let mut query = self
            .db
            .prepare("SELECT id,payload FROM records WHERE namespace=?1 ORDER BY id LIMIT 1001")
            .map_err(AppError::storage)?;
        let rows = query
            .query_map([namespace], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?))
            })
            .map_err(AppError::storage)?;
        let mut values = Vec::new();
        for row in rows {
            let (id, payload) = row.map_err(AppError::storage)?;
            values.push(
                serde_json::from_slice(&self.unseal(&format!("{namespace}:{id}"), &payload)?)
                    .map_err(AppError::storage)?,
            );
        }
        if values.len() > crate::workbench::MAX_RECORDS {
            return Err(crate::workbench::limit_error());
        }
        Ok(values)
    }

    pub fn record_ids(&self, namespace: &str) -> AppResult<Vec<String>> {
        let mut query = self
            .db
            .prepare("SELECT id FROM records WHERE namespace=?1 ORDER BY id")
            .map_err(AppError::storage)?;
        query
            .query_map([namespace], |row| row.get::<_, String>(0))
            .map_err(AppError::storage)?
            .collect::<Result<_, _>>()
            .map_err(AppError::storage)
    }

    pub fn insert_record<T: serde::Serialize>(
        &self,
        namespace: &str,
        id: &str,
        value: &T,
    ) -> AppResult<()> {
        let payload = self.seal(
            &format!("{namespace}:{id}"),
            &serde_json::to_vec(value).map_err(AppError::internal)?,
        )?;
        self.write_record(|store| {
            store
                .db
                .execute(
                    "INSERT INTO records(namespace,id,payload) VALUES(?1,?2,?3)",
                    params![namespace, id, payload],
                )
                .map_err(AppError::storage)?;
            store.changed()
        })
    }

    pub fn save_record<T: serde::Serialize>(
        &self,
        namespace: &str,
        id: &str,
        value: &T,
    ) -> AppResult<()> {
        let payload = self.seal(
            &format!("{namespace}:{id}"),
            &serde_json::to_vec(value).map_err(AppError::internal)?,
        )?;
        self.write_record(|store| {
        store.db.execute("INSERT INTO records(namespace,id,payload) VALUES(?1,?2,?3) ON CONFLICT(namespace,id) DO UPDATE SET payload=excluded.payload",params![namespace,id,payload]).map_err(AppError::storage)?;
        store.changed()
        })
    }

    pub fn remove_record(&self, namespace: &str, id: &str) -> AppResult<()> {
        self.write_record(|store| {
            store
                .db
                .execute(
                    "DELETE FROM records WHERE namespace=?1 AND id=?2",
                    params![namespace, id],
                )
                .map_err(AppError::storage)?;
            store.changed()
        })
    }

    pub fn import_note(&self, note: &Note) -> AppResult<bool> {
        let exists: bool = self
            .db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM notes WHERE id=?1)",
                [&note.id],
                |row| row.get(0),
            )
            .map_err(AppError::storage)?;
        if exists {
            return Ok(false);
        }
        let count: usize = self
            .db
            .query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))
            .map_err(AppError::storage)?;
        if count >= MAX_NOTES {
            return Err(crate::workbench::limit_error());
        }
        validate_text(&note.text, MAX_TEXT_BYTES)?;
        validate_text(&note.title, 200)?;
        validate_text(&note.ai_text, crate::domain::MAX_AI_OUTPUT_BYTES)?;
        if uuid::Uuid::parse_str(&note.id).is_err()
            || !(0..9_007_199_254_740_991).contains(&note.revision)
        {
            return Err(AppError::new(
                "invalid_backup",
                "A backup record has an invalid identity.",
            ));
        }
        let payload = self.seal(
            &note.id,
            &serde_json::to_vec(note).map_err(AppError::internal)?,
        )?;
        let inserted = self
            .db
            .execute(
                "INSERT OR IGNORE INTO notes(id,updated_at,revision,payload) VALUES(?1,?2,?3,?4)",
                params![note.id, note.updated_at, note.revision, payload],
            )
            .map_err(AppError::storage)?;
        Ok(inserted == 1)
    }

    pub fn models(&self) -> AppResult<Vec<ModelInfo>> {
        let mut stmt = self
            .db
            .prepare("SELECT id,name,size_bytes,multilingual FROM models ORDER BY name")
            .map_err(AppError::storage)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(ModelInfo {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    size_bytes: r.get(2)?,
                    multilingual: r.get(3)?,
                })
            })
            .map_err(AppError::storage)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(AppError::storage)
    }

    pub fn save_model(&self, model: &ModelInfo) -> AppResult<()> {
        self.db.execute("INSERT OR REPLACE INTO models(id,name,size_bytes,multilingual) VALUES(?1,?2,?3,?4)",
            params![model.id, model.name, model.size_bytes, model.multilingual]).map_err(AppError::storage)?;
        Ok(())
    }

    pub fn delete_model(&self, id: &str) -> AppResult<()> {
        self.db
            .execute("DELETE FROM models WHERE id=?1", [id])
            .map_err(AppError::storage)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn store() -> Store {
        Store::open(Path::new(":memory:"), &[7; 32]).unwrap()
    }
    #[test]
    fn note_roundtrip() {
        let db = store();
        let n = db.create_note().unwrap();
        assert_eq!(db.note(&n.id).unwrap(), n);
    }
    #[test]
    fn a_note_revision_stays_readable_for_the_page() {
        const LAST: i64 = 9_007_199_254_740_991;
        let db = store();
        let note = Note {
            id: uuid::Uuid::new_v4().to_string(),
            revision: LAST - 1,
            ..store().create_note().unwrap()
        };
        assert!(db.import_note(&note).unwrap());
        let last = db.update_note(note, LAST - 1).unwrap();
        assert_eq!(last.revision, LAST);
        assert_eq!(
            db.update_note(last.clone(), LAST).unwrap_err().code,
            "conflict"
        );
        assert_eq!(db.note(&last.id).unwrap().revision, LAST);
    }
    #[test]
    fn stale_writes_are_rejected() {
        let db = store();
        let mut n = db.create_note().unwrap();
        n.text = "First edit".into();
        db.update_note(n.clone(), 0).unwrap();
        assert!(db.update_note(n, 0).is_err());
    }
    #[test]
    fn title_and_body_are_encrypted() {
        let db = store();
        let mut n = db.create_note().unwrap();
        n.text = "sensitive-example".into();
        n.title = "private-title".into();
        let n = db.update_note(n, 0).unwrap();
        let raw: Vec<u8> = db
            .db
            .query_row("SELECT payload FROM notes WHERE id=?1", [&n.id], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains("sensitive-example"));
        assert_eq!(db.note(&n.id).unwrap().text, "sensitive-example");
    }
    #[test]
    fn ciphertext_cannot_move_between_records() {
        let db = store();
        let sealed = db.seal("one", b"private").unwrap();
        assert!(db.unseal("two", &sealed).is_err());
    }
    #[test]
    fn corrupted_payload_is_not_overwritten() {
        let db = store();
        let mut payload = db.seal("one", b"private").unwrap();
        payload[14] ^= 1;
        assert!(db.unseal("one", &payload).is_err());
        assert!(db.unseal("one", &[0; 8]).is_err());
    }
    #[test]
    fn encryption_uses_fresh_nonces() {
        let db = store();
        assert_ne!(
            db.seal("one", b"private").unwrap(),
            db.seal("one", b"private").unwrap()
        );
    }
    #[test]
    fn settings_roundtrip() {
        let db = store();
        let settings = Settings {
            ui_locale: "tr".into(),
            ..Default::default()
        };
        db.save_settings(&settings).unwrap();
        assert_eq!(db.settings().unwrap().ui_locale, "tr");
    }
    #[test]
    fn an_invalid_stored_language_opens_as_automatic_and_a_rejected_save_changes_nothing() {
        let db = store();
        let mut value = serde_json::to_value(Settings::default()).unwrap();
        value["ui_locale"] = "xx".into();
        let payload = db
            .seal("settings:1", &serde_json::to_vec(&value).unwrap())
            .unwrap();
        db.db
            .execute("INSERT INTO settings(id,payload) VALUES(1,?1)", [payload])
            .unwrap();
        assert_eq!(db.settings().unwrap().ui_locale, "auto");
        let choice = |ui_locale: &str| Settings {
            ui_locale: ui_locale.into(),
            ..Default::default()
        };
        db.save_settings(&choice("en")).unwrap();
        assert!(db.save_settings(&choice("xx")).is_err());
        assert_eq!(db.settings().unwrap().ui_locale, "en");
        db.save_settings(&choice("auto")).unwrap();
        assert_eq!(db.settings().unwrap().ui_locale, "auto");
    }
    #[test]
    fn persisted_notes_survive_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("support.sqlite3");
        let id = {
            let db = Store::open(&path, &[7; 32]).unwrap();
            db.create_note().unwrap().id
        };
        let db = Store::open(&path, &[7; 32]).unwrap();
        assert_eq!(db.note(&id).unwrap().id, id);
        let db = Store::open(&path, &[8; 32]).unwrap();
        assert!(db.note(&id).is_err());
    }
    #[test]
    fn deleting_note_removes_it() {
        let db = store();
        let n = db.create_note().unwrap();
        db.delete_note(&n.id).unwrap();
        assert!(db.note(&n.id).is_err());
    }
    #[test]
    fn record_and_event_revision_commit_atomically() {
        let db = store();
        db.db.execute_batch("CREATE TRIGGER reject_revision BEFORE UPDATE ON metadata BEGIN SELECT RAISE(ABORT, 'injected failure'); END;").unwrap();
        assert!(db.insert_record("test", "one", &"value").is_err());
        assert!(db.record::<String>("test", "one").unwrap().is_none());
        assert_eq!(db.workbench_revision().unwrap(), 0);
    }
    #[test]
    fn transaction_rolls_back_all_records_and_revisions() {
        let db = store();
        let result: AppResult<()> = db.transaction(|db| {
            db.insert_record("test", "one", &"value")?;
            Err(AppError::new("injected", "Injected test failure."))
        });
        assert!(result.is_err());
        assert!(db.record::<String>("test", "one").unwrap().is_none());
        assert_eq!(db.workbench_revision().unwrap(), 0);
    }
    #[test]
    fn newer_schema_is_rejected_before_creating_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("future.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch("PRAGMA user_version=99;").unwrap();
        drop(connection);
        assert!(Store::open(&path, &[7; 32]).is_err());
        let connection = Connection::open(&path).unwrap();
        let count: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name='notes'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
    }
    #[test]
    fn restoring_existing_note_at_capacity_is_idempotent() {
        let db = store();
        let first = db.create_note().unwrap();
        db.transaction(|db| {
            for _ in 1..MAX_NOTES {
                db.create_note()?;
            }
            Ok(())
        })
        .unwrap();
        assert!(!db.import_note(&first).unwrap());
        assert_eq!(db.notes().unwrap().len(), MAX_NOTES);
    }

    fn locked() -> AppResult<Zeroizing<Vec<u8>>> {
        Err(AppError::new("vault_locked", "Synthetic locked store."))
    }
    fn fixed_key() -> AppResult<Zeroizing<Vec<u8>>> {
        Ok(Zeroizing::new(vec![7; 32]))
    }
    #[test]
    fn an_empty_workspace_reads_without_the_data_key() {
        let db = Store::open_deferred(Path::new(":memory:"), |_| {
            panic!("Nothing sealed exists, so no read may load the key")
        })
        .unwrap();
        assert!(db.settings().is_ok());
        assert!(db.notes().unwrap().is_empty());
        assert!(db.records::<bool>("tickets").unwrap().is_empty());
        assert_eq!(db.credential_status("openai").unwrap(), "missing");
        db.note_credential("openai", false).unwrap();
    }
    #[test]
    fn the_first_save_loads_the_key_once_and_reports_no_sealed_data() {
        let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = requests.clone();
        let db = Store::open_deferred(Path::new(":memory:"), move |sealed| {
            seen.lock().unwrap().push(sealed);
            fixed_key()
        })
        .unwrap();
        db.create_note().unwrap();
        db.create_note().unwrap();
        assert_eq!(*requests.lock().unwrap(), [false]);
    }
    #[test]
    fn a_locked_first_save_writes_nothing_and_can_be_retried() {
        let unlocked = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let state = unlocked.clone();
        let db = Store::open_deferred(Path::new(":memory:"), move |_| {
            if state.load(std::sync::atomic::Ordering::Relaxed) {
                fixed_key()
            } else {
                locked()
            }
        })
        .unwrap();
        assert_eq!(db.create_note().unwrap_err().code, "vault_locked");
        assert_eq!(
            db.save_settings(&Settings::default()).unwrap_err().code,
            "vault_locked"
        );
        assert!(!db.holds_sealed_data().unwrap());
        unlocked.store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(db.create_note().is_ok());
    }
    #[test]
    fn sealed_data_asks_for_its_key_and_fails_closed_when_locked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("support.sqlite3");
        Store::open(&path, &[7; 32]).unwrap().create_note().unwrap();
        let db = Store::open_deferred(&path, |sealed| {
            assert!(sealed);
            locked()
        })
        .unwrap();
        assert_eq!(db.notes().unwrap_err().code, "vault_locked");
    }
    #[test]
    fn a_database_with_no_sealed_rows_accepts_a_replacement_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("support.sqlite3");
        drop(Store::open(&path, &[7; 32]).unwrap());
        let db = Store::open_deferred(&path, |sealed| {
            assert!(!sealed, "An existing file alone must not imply a lost key");
            fixed_key()
        })
        .unwrap();
        assert!(db.create_note().is_ok());
    }
    #[test]
    fn credential_status_follows_the_index_and_seals_every_name() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("support.sqlite3");
        let db = Store::open(&path, &[7; 32]).unwrap();
        db.note_credential("smtp-account-digest", true).unwrap();
        db.note_credential("openai", true).unwrap();
        assert_eq!(db.credential_status("openai").unwrap(), "saved");
        assert_eq!(db.credential_status("anthropic").unwrap(), "missing");
        db.note_credential("openai", false).unwrap();
        assert_eq!(db.credential_status("openai").unwrap(), "missing");
        assert_eq!(
            db.credential_status("smtp-account-digest").unwrap(),
            "saved"
        );
        drop(db);
        let raw = Connection::open(&path)
            .unwrap()
            .query_row(
                "SELECT group_concat(namespace || id || hex(payload)) FROM records",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        assert!(!raw.contains("smtp-account-digest"));
        assert!(!raw.contains(&crate::domain::hex(b"smtp-account-digest")));
    }
}
