use serde::Serialize;

pub type AppResult<T> = Result<T, AppError>;

#[derive(Debug, Clone, Serialize, thiserror::Error)]
#[error("{message}")]
pub struct AppError {
    pub code: &'static str,
    pub message: String,
}

impl AppError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn storage(_: impl std::fmt::Display) -> Self {
        Self::new(
            "storage",
            "Local data could not be read or saved. Check disk space and permissions.",
        )
    }

    pub fn internal(_: impl std::fmt::Display) -> Self {
        Self::new(
            "internal",
            "The operation could not be completed. Please try again.",
        )
    }
}
