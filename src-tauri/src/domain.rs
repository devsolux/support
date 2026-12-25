use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};

pub const UI_LOCALES: [&str; 8] = ["en", "de", "tr", "es", "fr", "ar", "uk", "ru"];
/// The interface language preference that follows the operating system. It is never a language itself.
pub const AUTOMATIC_LOCALE: &str = "auto";
pub const SPEECH_LANGUAGES: [&str; 45] = [
    "en", "ru", "uk", "es", "fr", "de", "ja", "ko", "pt", "it", "nl", "pl", "cs", "sk", "hu", "ro",
    "bg", "hr", "sr", "sl", "bs", "mk", "el", "tr", "da", "sv", "no", "fi", "et", "lv", "lt", "be",
    "hi", "bn", "ta", "te", "kn", "mr", "id", "ms", "vi", "tl", "ca", "ar", "multi",
];
pub const MAX_TEXT_BYTES: usize = 200_000;
pub const MAX_AI_INPUT_BYTES: usize = 48_000;
pub const MAX_AI_OUTPUT_BYTES: usize = 100_000;
pub const MAX_NOTES: usize = 1_000;
pub const RECORDING_SHORTCUT: &str = "CommandOrControl+Shift+Space";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AiProvider {
    Openai,
    Anthropic,
    Openrouter,
}

impl AiProvider {
    pub const ALL: [Self; 3] = [Self::Openai, Self::Anthropic, Self::Openrouter];
    pub fn id(self) -> &'static str {
        match self {
            Self::Openai => "openai",
            Self::Anthropic => "anthropic",
            Self::Openrouter => "openrouter",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AiSettings {
    pub enabled: bool,
    pub provider: AiProvider,
    pub openai_model: String,
    pub anthropic_model: String,
    pub openrouter_model: String,
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: AiProvider::Openai,
            openai_model: String::new(),
            anthropic_model: String::new(),
            openrouter_model: String::new(),
        }
    }
}

impl AiSettings {
    pub fn selected_model(&self) -> &str {
        match self.provider {
            AiProvider::Openai => &self.openai_model,
            AiProvider::Anthropic => &self.anthropic_model,
            AiProvider::Openrouter => &self.openrouter_model,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub schema_version: u32,
    pub ui_locale: String,
    pub theme: Theme,
    pub speech_language: String,
    pub model_id: Option<String>,
    pub audio_device: Option<String>,
    pub auto_copy: bool,
    pub close_to_tray: bool,
    pub speech_threshold: f32,
    pub ai: AiSettings,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            schema_version: 1,
            ui_locale: AUTOMATIC_LOCALE.into(),
            theme: Theme::System,
            speech_language: "multi".into(),
            model_id: None,
            audio_device: None,
            auto_copy: false,
            close_to_tray: true,
            speech_threshold: 0.008,
            ai: AiSettings::default(),
        }
    }
}

fn valid_locale_preference(value: &str) -> bool {
    value == AUTOMATIC_LOCALE || UI_LOCALES.contains(&value)
}

impl Settings {
    /// Reads saved settings. A language that is absent, unknown, or unreadable means Automatic, because it must not
    /// keep the workspace closed.
    pub fn from_stored(payload: &[u8]) -> serde_json::Result<Self> {
        let mut value: serde_json::Value = serde_json::from_slice(payload)?;
        if let Some(fields) = value.as_object_mut()
            && !fields
                .get("ui_locale")
                .and_then(serde_json::Value::as_str)
                .is_some_and(valid_locale_preference)
        {
            fields.insert("ui_locale".into(), AUTOMATIC_LOCALE.into());
        }
        serde_json::from_value(value)
    }

    pub fn validate(&self) -> AppResult<()> {
        if self.schema_version != 1
            || !valid_locale_preference(&self.ui_locale)
            || !SPEECH_LANGUAGES.contains(&self.speech_language.as_str())
        {
            return Err(AppError::new(
                "invalid_settings",
                "A language or settings version is invalid.",
            ));
        }
        if self
            .model_id
            .as_deref()
            .is_some_and(|id| !valid_model_id(id))
            || self
                .audio_device
                .as_ref()
                .is_some_and(|name| name.is_empty() || name.len() > 512 || name.contains('\0'))
            || !self.speech_threshold.is_finite()
            || !(0.001..=0.1).contains(&self.speech_threshold)
        {
            return Err(AppError::new(
                "invalid_settings",
                "The microphone or speech settings are invalid.",
            ));
        }
        for model in [
            &self.ai.openai_model,
            &self.ai.anthropic_model,
            &self.ai.openrouter_model,
        ] {
            if model.len() > 200 || model.chars().any(|c| c.is_control() || c.is_whitespace()) {
                return Err(AppError::new(
                    "invalid_settings",
                    "Enter a valid provider model identifier without whitespace.",
                ));
            }
        }
        if self.ai.enabled && self.ai.selected_model().is_empty() {
            return Err(AppError::new(
                "model_required",
                "Enter a model identifier for the selected AI provider.",
            ));
        }
        Ok(())
    }
}

pub fn valid_model_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Lowercase hexadecimal encoding used for stored digests and identifiers.
pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(
        String::with_capacity(bytes.len() * 2),
        |mut output, byte| {
            let _ = write!(output, "{byte:02x}");
            output
        },
    )
}

pub fn validate_text(text: &str, limit: usize) -> AppResult<()> {
    if text.len() > limit || text.contains('\0') {
        return Err(AppError::new(
            "text_limit",
            "The text is too long or contains unsupported characters.",
        ));
    }
    Ok(())
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Note {
    pub id: String,
    pub title: String,
    pub text: String,
    pub ai_text: String,
    pub ai_source: Option<String>,
    pub warning: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub archived: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub revision: i64,
}

impl Note {
    pub fn new() -> Self {
        let now = now_ms();
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            title: String::new(),
            text: String::new(),
            ai_text: String::new(),
            ai_source: None,
            warning: None,
            pinned: false,
            archived: false,
            created_at: now,
            updated_at: now,
            revision: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub size_bytes: u64,
    pub multilingual: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AiAction {
    Summarize,
    Improve,
    Translate,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AiRequest {
    pub note_id: String,
    pub revision: i64,
    pub provider: AiProvider,
    pub model: String,
    pub action: AiAction,
    pub target_language: String,
    pub consent: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_offline_and_valid() {
        let settings = Settings::default();
        assert!(!settings.ai.enabled);
        assert!(!settings.auto_copy);
        assert!(settings.validate().is_ok());
    }
    #[test]
    fn interface_and_speech_are_independent() {
        let settings = Settings {
            ui_locale: "de".into(),
            speech_language: "tr".into(),
            ..Default::default()
        };
        assert!(settings.validate().is_ok());
        assert_eq!(settings.ui_locale, "de");
    }
    #[test]
    fn locale_contract_is_exact() {
        assert_eq!(UI_LOCALES.len(), 8);
        assert_eq!(SPEECH_LANGUAGES.len(), 45);
        assert!(!UI_LOCALES.contains(&"multi"));
        assert!(!UI_LOCALES.contains(&AUTOMATIC_LOCALE));
    }
    #[test]
    fn a_new_workspace_follows_the_system_language() {
        assert_eq!(Settings::default().ui_locale, AUTOMATIC_LOCALE);
    }
    #[test]
    fn an_unusable_stored_language_becomes_automatic_and_keeps_the_other_settings() {
        let stored = |language: Option<serde_json::Value>| {
            let mut value = serde_json::to_value(Settings {
                ui_locale: "fr".into(),
                theme: Theme::Dark,
                ..Default::default()
            })
            .unwrap();
            let fields = value.as_object_mut().unwrap();
            match language {
                Some(language) => fields.insert("ui_locale".into(), language),
                None => fields.remove("ui_locale"),
            };
            Settings::from_stored(&serde_json::to_vec(&value).unwrap()).unwrap()
        };
        for unusable in [None, Some("xx".into()), Some("".into()), Some(7.into())] {
            let settings = stored(unusable);
            assert_eq!(settings.ui_locale, AUTOMATIC_LOCALE);
            assert_eq!(settings.theme, Theme::Dark);
            assert!(settings.validate().is_ok());
        }
        for usable in ["en", "ar", AUTOMATIC_LOCALE] {
            assert_eq!(stored(Some(usable.into())).ui_locale, usable);
        }
    }
    #[test]
    fn an_unknown_language_cannot_be_saved() {
        let settings = Settings {
            ui_locale: "xx".into(),
            ..Default::default()
        };
        assert_eq!(settings.validate().unwrap_err().code, "invalid_settings");
    }
    #[test]
    fn traversal_is_not_a_model_id() {
        for id in ["../tiny", "", "base", "C:\\test", "__proto__"] {
            assert!(!valid_model_id(id));
        }
        assert!(valid_model_id(&"a".repeat(64)));
    }
    #[test]
    fn enabled_ai_requires_a_model() {
        let mut settings = Settings::default();
        settings.ai.enabled = true;
        assert!(settings.validate().is_err());
        settings.ai.openai_model = "configured-model".into();
        assert!(settings.validate().is_ok());
    }
    #[test]
    fn settings_reject_non_finite_thresholds() {
        let settings = Settings {
            speech_threshold: f32::NAN,
            ..Default::default()
        };
        assert!(settings.validate().is_err());
    }
    #[test]
    fn digest_hex_matches_stored_identifier_format() {
        use sha2::{Digest, Sha256};
        let id = hex(&Sha256::digest(b"abc"));
        assert_eq!(
            id,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(valid_model_id(&id));
        assert_eq!(hex(&[0x00, 0x0f, 0xff]), "000fff");
    }
    #[test]
    fn text_limits_count_bytes() {
        assert!(validate_text("abcd", 4).is_ok());
        assert!(validate_text("abcde", 4).is_err());
        assert!(validate_text("\0", 4).is_err());
    }
    #[test]
    fn unknown_fields_are_rejected() {
        let mut value = serde_json::to_value(Settings::default()).unwrap();
        value["unexpected"] = true.into();
        assert!(serde_json::from_value::<Settings>(value).is_err());
    }
    #[test]
    fn provider_identifiers_are_exact() {
        assert_eq!(
            AiProvider::ALL.map(AiProvider::id),
            ["openai", "anthropic", "openrouter"]
        );
    }
}
