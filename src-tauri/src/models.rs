use crate::{
    domain::{ModelInfo, valid_model_id},
    error::{AppError, AppResult},
};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    mem::DropGuard,
    path::{Path, PathBuf},
};
use whisper_rs::{WhisperContext, WhisperContextParameters};

const MAX_MODEL_BYTES: u64 = 4_000_000_000;

pub fn model_path(root: &Path, id: &str) -> AppResult<PathBuf> {
    if !valid_model_id(id) {
        return Err(AppError::new(
            "invalid_model",
            "The selected speech model is invalid.",
        ));
    }
    Ok(root.join("models").join(format!("{id}.bin")))
}

pub fn verified_model_path(root: &Path, id: &str) -> AppResult<PathBuf> {
    let path = model_path(root, id)?;
    let metadata = fs::symlink_metadata(&path).map_err(|_| {
        AppError::new(
            "invalid_model",
            "The selected model is missing. Import it again.",
        )
    })?;
    if !metadata.is_file() || !(1_000_000..=MAX_MODEL_BYTES).contains(&metadata.len()) {
        return Err(AppError::new(
            "invalid_model",
            "The selected model file is invalid.",
        ));
    }
    let mut input = File::open(&path).map_err(AppError::storage)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    let mut total = 0_u64;
    loop {
        let size = input.read(&mut buffer).map_err(AppError::storage)?;
        if size == 0 {
            break;
        }
        total += size as u64;
        if total > MAX_MODEL_BYTES {
            return Err(AppError::new(
                "invalid_model",
                "The model exceeds its size limit.",
            ));
        }
        hash.update(&buffer[..size]);
    }
    if crate::domain::hex(&hash.finalize()) != id {
        return Err(AppError::new(
            "invalid_model",
            "The speech model checksum changed. Reimport the original model.",
        ));
    }
    Ok(path)
}

pub fn import(root: &Path, source: &Path) -> AppResult<ModelInfo> {
    let mut input = File::open(source).map_err(AppError::storage)?;
    let metadata = input.metadata().map_err(AppError::storage)?;
    if !metadata.is_file() || !(1_000_000..=MAX_MODEL_BYTES).contains(&metadata.len()) {
        return Err(AppError::new(
            "invalid_model",
            "Choose a Whisper GGML .bin model between 1 MB and 4 GB.",
        ));
    }
    let directory = root.join("models");
    fs::create_dir_all(&directory).map_err(AppError::storage)?;
    // Removes the partial copy on every exit path. After the rename there is nothing to remove.
    let pending = DropGuard::new(
        directory.join(format!("{}.part", uuid::Uuid::new_v4())),
        |path| {
            let _ = fs::remove_file(path);
        },
    );
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(pending.as_path())
        .map_err(AppError::storage)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    let mut total = 0_u64;
    loop {
        let size = input.read(&mut buffer).map_err(AppError::storage)?;
        if size == 0 {
            break;
        }
        total += size as u64;
        if total > MAX_MODEL_BYTES {
            return Err(AppError::new(
                "invalid_model",
                "The speech model exceeds the size limit.",
            ));
        }
        hash.update(&buffer[..size]);
        output
            .write_all(&buffer[..size])
            .map_err(AppError::storage)?;
    }
    output.sync_all().map_err(AppError::storage)?;
    drop(output);
    // Loading verifies the actual model format before publishing it to the application.
    let mut parameters = WhisperContextParameters::default();
    parameters.use_gpu(false);
    let context = WhisperContext::new_with_params(pending.as_path(), parameters).map_err(|_| {
        AppError::new(
            "invalid_model",
            "The selected file is not a compatible Whisper GGML model.",
        )
    })?;
    let multilingual = context.is_multilingual();
    drop(context);
    let id = crate::domain::hex(&hash.finalize());
    let target = model_path(root, &id)?;
    if target.exists() && verified_model_path(root, &id).is_err() {
        // A newly validated copy may repair a corrupted installed model.
        fs::remove_file(&target).map_err(AppError::storage)?;
    }
    if !target.exists() {
        fs::rename(pending.as_path(), &target).map_err(AppError::storage)?;
    }
    let name: String = source
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("Whisper model")
        .chars()
        .filter(|character| !character.is_control())
        .take(160)
        .collect();
    Ok(ModelInfo {
        id,
        name,
        size_bytes: total,
        multilingual,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn model_path_cannot_escape_data_directory() {
        assert!(model_path(Path::new("/data"), "../../elsewhere").is_err());
        assert_eq!(
            model_path(Path::new("/data"), &"a".repeat(64)).unwrap(),
            Path::new("/data/models").join(format!("{}.bin", "a".repeat(64)))
        );
    }
    #[test]
    fn tiny_files_are_rejected_before_model_loading() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("invalid.bin");
        fs::write(&path, b"not a model").unwrap();
        assert_eq!(import(dir.path(), &path).unwrap_err().code, "invalid_model");
    }
}
