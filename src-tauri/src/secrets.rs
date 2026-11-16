use crate::{
    domain::AiProvider,
    error::{AppError, AppResult},
};
use aes_gcm::{Aes256Gcm, Key, aead::Generate};
use keyring::Entry;
use zeroize::Zeroizing;

static VAULT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

const SERVICE: &str = "com.support.desktop";

#[cfg(debug_assertions)]
static DEBUG_SERVICE: std::sync::OnceLock<String> = std::sync::OnceLock::new();

#[cfg(all(debug_assertions, feature = "isolated-workspace"))]
pub fn isolate_debug_vault(root: &std::path::Path) {
    use sha2::{Digest, Sha256};
    let service = format!(
        "{SERVICE}.development.{}",
        crate::domain::hex(&Sha256::digest(root.as_os_str().as_encoded_bytes()))
    );
    DEBUG_SERVICE
        .set(service)
        .expect("The development vault must be configured once before startup");
}

fn entry(name: &str) -> AppResult<Entry> {
    #[cfg(debug_assertions)]
    let service = DEBUG_SERVICE.get().map(String::as_str).unwrap_or(SERVICE);
    #[cfg(not(debug_assertions))]
    let service = SERVICE;
    Entry::new(service, name).map_err(|_| vault_error())
}

fn vault_error() -> AppError {
    AppError::new(
        "vault_locked",
        "The system credential store is unavailable. Unlock it and retry.",
    )
}

pub fn encryption_key(sealed_data_exists: bool) -> AppResult<Zeroizing<Vec<u8>>> {
    let _guard = VAULT_LOCK.lock().map_err(|_| vault_error())?;
    let item = entry("local-data-key")?;
    resolve_encryption_key(sealed_data_exists, item.get_secret(), |secret| {
        item.set_secret(secret)
    })
}

fn resolve_encryption_key(
    sealed_data_exists: bool,
    existing: keyring::Result<Vec<u8>>,
    save: impl FnOnce(&[u8]) -> keyring::Result<()>,
) -> AppResult<Zeroizing<Vec<u8>>> {
    match existing {
        Ok(secret) if secret.len() == 32 => Ok(Zeroizing::new(secret)),
        Err(keyring::Error::NoEntry) if !sealed_data_exists => {
            let key = Key::<Aes256Gcm>::try_generate().map_err(AppError::internal)?;
            let secret = Zeroizing::new(key.to_vec());
            save(&secret).map_err(|_| vault_error())?;
            Ok(secret)
        }
        // Never replace a missing key for data it encrypted.
        Err(keyring::Error::NoEntry) => Err(AppError::new(
            "data_key_missing",
            "The encryption key for the local data is missing from the system credential store.",
        )),
        _ => Err(vault_error()),
    }
}

pub fn provider_key(provider: AiProvider) -> AppResult<Zeroizing<String>> {
    let _guard = VAULT_LOCK.lock().map_err(|_| vault_error())?;
    match entry(provider.id())?.get_password() {
        Ok(secret) => Ok(Zeroizing::new(secret)),
        Err(keyring::Error::NoEntry) => Err(AppError::new(
            "key_required",
            "Save a credential for the selected AI provider in Settings.",
        )),
        Err(_) => Err(vault_error()),
    }
}

pub fn save_provider_key(provider: AiProvider, value: String) -> AppResult<()> {
    let _guard = VAULT_LOCK.lock().map_err(|_| vault_error())?;
    let secret = Zeroizing::new(value);
    let trimmed = secret.trim();
    if trimmed.len() < 8
        || trimmed.len() > 4096
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(AppError::new(
            "invalid_key",
            "Enter a valid provider credential.",
        ));
    }
    entry(provider.id())?
        .set_password(trimmed)
        .map_err(|_| vault_error())
}

pub fn remove_provider_key(provider: AiProvider) -> AppResult<()> {
    let _guard = VAULT_LOCK.lock().map_err(|_| vault_error())?;
    match entry(provider.id())?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err(vault_error()),
    }
}

pub fn read_secret(name: &str) -> AppResult<Zeroizing<String>> {
    let _guard = VAULT_LOCK.lock().map_err(|_| vault_error())?;
    match entry(name)?.get_password() {
        Ok(value) => Ok(Zeroizing::new(value)),
        Err(keyring::Error::NoEntry) => Err(AppError::new(
            "key_required",
            "Save the connection credential before using this integration.",
        )),
        Err(_) => Err(vault_error()),
    }
}

pub fn has_secret(name: &str) -> AppResult<bool> {
    match read_secret(name) {
        Ok(_) => Ok(true),
        Err(error) if error.code == "key_required" => Ok(false),
        Err(error) => Err(error),
    }
}

pub fn save_secret(name: &str, value: String) -> AppResult<()> {
    let _guard = VAULT_LOCK.lock().map_err(|_| vault_error())?;
    let value = Zeroizing::new(value);
    if value.is_empty() || value.len() > 4096 || value.contains('\0') {
        return Err(AppError::new(
            "invalid_key",
            "Enter a nonempty credential of at most 4096 bytes.",
        ));
    }
    entry(name)?.set_password(&value).map_err(|_| vault_error())
}

pub fn remove_secret(name: &str) -> AppResult<()> {
    let _guard = VAULT_LOCK.lock().map_err(|_| vault_error())?;
    match entry(name)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err(vault_error()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_missing_existing_key_is_never_replaced() {
        let error = resolve_encryption_key(true, Err(keyring::Error::NoEntry), |_| {
            panic!("Must not overwrite a missing existing key")
        })
        .unwrap_err();
        assert_eq!(error.code, "data_key_missing");
    }
    #[test]
    fn invalid_keys_fail_closed() {
        let error = resolve_encryption_key(true, Ok(vec![0; 12]), |_| {
            panic!("Must not overwrite an invalid key")
        })
        .unwrap_err();
        assert_eq!(error.code, "vault_locked");
    }
    #[test]
    fn failure_to_save_a_new_key_never_returns_a_usable_key() {
        let error = resolve_encryption_key(false, Err(keyring::Error::NoEntry), |_| {
            Err(keyring::Error::NoEntry)
        })
        .unwrap_err();
        assert_eq!(error.code, "vault_locked");
    }
}
