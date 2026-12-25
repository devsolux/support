use crate::domain::UI_LOCALES;
use icu_locale_core::Locale;
use std::{collections::BTreeMap, sync::LazyLock};

static MESSAGES: LazyLock<BTreeMap<&str, serde_json::Value>> = LazyLock::new(|| {
    [
        ("en", include_str!("../../src/locales/en.json")),
        ("de", include_str!("../../src/locales/de.json")),
        ("tr", include_str!("../../src/locales/tr.json")),
        ("es", include_str!("../../src/locales/es.json")),
        ("fr", include_str!("../../src/locales/fr.json")),
        ("ar", include_str!("../../src/locales/ar.json")),
        ("uk", include_str!("../../src/locales/uk.json")),
        ("ru", include_str!("../../src/locales/ru.json")),
    ]
    .map(|(locale, source)| {
        let messages = serde_json::from_str(source).expect("Bundled Support dictionary is invalid");
        (locale, messages)
    })
    .into()
});

pub fn text(locale: &str, key: &str) -> String {
    [locale, "en"]
        .into_iter()
        .find_map(|locale| MESSAGES.get(locale)?.get(key)?.as_str())
        .unwrap_or(key)
        .to_owned()
}

/// The interface language for a stored preference, with the languages this computer prefers now.
pub fn language(preference: &str) -> &'static str {
    resolve(preference, sys_locale::get_locales())
}

/// The only rule for the interface language. A supported choice wins. Everything else is Automatic: the first
/// supported language in the user's order, and English when there is none. Regions and scripts do not matter.
fn resolve(preference: &str, preferred: impl IntoIterator<Item = String>) -> &'static str {
    let supported = |language: &str| UI_LOCALES.into_iter().find(|value| *value == language);
    supported(preference)
        .or_else(|| {
            preferred
                .into_iter()
                .find_map(|tag| supported(Locale::try_from_str(&tag).ok()?.id.language.as_str()))
        })
        .unwrap_or("en")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::AUTOMATIC_LOCALE;

    fn automatic(preferred: &[&str]) -> &'static str {
        resolve(AUTOMATIC_LOCALE, preferred.iter().map(ToString::to_string))
    }

    #[test]
    fn automatic_takes_the_first_supported_language_in_the_users_order() {
        assert_eq!(automatic(&["it-IT", "de-AT", "fr-FR"]), "de");
        assert_eq!(automatic(&["es-MX"]), "es");
        assert_eq!(automatic(&["ar-EG"]), "ar");
        assert_eq!(automatic(&["pt-BR", "en-GB", "tr-TR"]), "en");
        assert_eq!(automatic(&["zh-Hant-TW", "FR-ca"]), "fr");
        assert_eq!(automatic(&["uk-Cyrl-UA"]), "uk");
        assert_eq!(automatic(&["de-DE-u-co-phonebk"]), "de");
    }

    #[test]
    fn missing_unsupported_and_malformed_languages_fall_back_to_english() {
        assert_eq!(automatic(&[]), "en");
        assert_eq!(automatic(&["ja-JP", "it"]), "en");
        assert_eq!(
            automatic(&["", "C", "POSIX", "de--AT", "français", "auto"]),
            "en"
        );
        assert_eq!(automatic(&["", "C", "tr-TR"]), "tr");
        // A longer code is another language, not a variant of a supported one.
        assert_eq!(automatic(&["est-EE", "frr-DE"]), "en");
    }

    #[test]
    fn an_explicit_choice_wins_and_an_invalid_one_is_automatic() {
        let german = || ["de-DE".to_owned()];
        assert_eq!(resolve("en", german()), "en");
        assert_eq!(resolve("fr", german()), "fr");
        for invalid in ["", "xx", "DE", "multi", AUTOMATIC_LOCALE] {
            assert_eq!(resolve(invalid, ["tr-TR".to_owned()]), "tr");
        }
    }

    #[test]
    fn every_interface_language_has_its_own_dictionary() {
        assert_eq!(MESSAGES.len(), UI_LOCALES.len());
        for locale in UI_LOCALES {
            assert!(MESSAGES.contains_key(locale), "{locale}");
        }
        assert_eq!(text("ar", "settings"), "الإعدادات");
        assert_eq!(text("xx", "settings"), "Settings");
        assert_eq!(text("ar", "no_such_key"), "no_such_key");
    }
}
