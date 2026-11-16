use std::sync::LazyLock;

static MESSAGES: LazyLock<[serde_json::Value; 7]> = LazyLock::new(|| {
    [
        include_str!("../../src/locales/en.json"),
        include_str!("../../src/locales/de.json"),
        include_str!("../../src/locales/tr.json"),
        include_str!("../../src/locales/es.json"),
        include_str!("../../src/locales/fr.json"),
        include_str!("../../src/locales/uk.json"),
        include_str!("../../src/locales/ru.json"),
    ]
    .map(|source| serde_json::from_str(source).expect("Bundled Support dictionary is invalid"))
});

pub fn text(locale: &str, key: &str) -> String {
    let index = crate::domain::UI_LOCALES
        .iter()
        .position(|value| *value == locale)
        .unwrap_or(0);
    MESSAGES[index]
        .get(key)
        .and_then(serde_json::Value::as_str)
        .or_else(|| MESSAGES[0].get(key).and_then(serde_json::Value::as_str))
        .unwrap_or(key)
        .to_owned()
}
