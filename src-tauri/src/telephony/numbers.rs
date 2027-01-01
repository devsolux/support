use super::model::{TelephonySettings, error};
use crate::{
    domain::{SPEECH_LANGUAGES, UI_LOCALES},
    error::AppResult,
};
use phonenumber::{Metadata, Mode, country, metadata::DATABASE};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const MAX_NUMBERS: usize = 500;
pub const MAX_IMPORT: usize = 100;

pub fn normalize(input: &str, region: Option<&str>) -> AppResult<String> {
    let input = input.trim();
    if input.is_empty()
        || input.len() > 80
        || !input
            .bytes()
            .all(|b| b.is_ascii_digit() || b"+ ()-".contains(&b))
        || input.chars().filter(|c| *c == '+').count() > 1
        || (input.contains('+') && !input.starts_with('+'))
    {
        return Err(error("phone_syntax"));
    }
    let mut depth = 0;
    for c in input.chars() {
        if c == '(' {
            depth += 1;
            if depth > 1 {
                return Err(error("phone_syntax"));
            }
        }
        if c == ')' {
            depth -= 1;
            if depth < 0 {
                return Err(error("phone_syntax"));
            }
        }
    }
    if depth != 0 {
        return Err(error("phone_syntax"));
    }
    let region = region
        .filter(|v| !v.is_empty())
        .map(|value| {
            if value.len() != 2 || !value.bytes().all(|b| b.is_ascii_uppercase()) {
                return Err(error("phone_region"));
            }
            value
                .parse::<country::Id>()
                .map_err(|_| error("phone_region"))
        })
        .transpose()?;
    if !input.starts_with('+') && region.is_none() {
        return Err(error("phone_region"));
    }
    complete(input, region)
}

/// The numbering plan decides which digits belong to the number. The parser of the crate removes leading digits that
/// equal the calling code or a trunk prefix even where they are part of it, as in the Italian mobile number 392 123 4567,
/// and it applies the trunk prefix of the region to numbers of other countries.
fn complete(input: &str, region: Option<country::Id>) -> AppResult<String> {
    let digits: String = input.chars().filter(char::is_ascii_digit).collect();
    let international = input.starts_with('+');
    let (plans, national) = if international {
        (1..digits.len().min(4))
            .find_map(|length| {
                let (code, national) = digits.split_at(length);
                Some((DATABASE.by_code(&code.parse::<u16>().ok()?)?, national))
            })
            .unwrap_or_default()
    } else {
        let plan = region.and_then(|region| DATABASE.by_id(region.as_ref()));
        (plan.into_iter().collect(), digits.as_str())
    };
    let find = |number: fn(&Metadata, &str) -> Option<String>| {
        plans.iter().find_map(|plan| {
            let number = number(plan, national)?;
            let canonical = format!("+{}{number}", plan.country_code());
            (canonical.len() <= 16 && is_assigned(plan, &number)).then_some(canonical)
        })
    };
    let written = || find(|_, digits| Some(digits.into()));
    let trunk = || find(|plan, digits| Some(digits.strip_prefix(plan.national_prefix()?)?.into()));
    // Without a trunk prefix a national number is complete as it is written. With one, digits that start like the
    // calling code are more likely an international number whose plus sign is missing.
    let has_trunk = plans.iter().any(|plan| plan.national_prefix().is_some());
    let found = if international || !has_trunk {
        written().or_else(trunk)
    } else {
        trunk()
    };
    found.map_or_else(
        || parsed(input, region.filter(|_| !international)).or_else(|e| written().ok_or(e)),
        Ok,
    )
}

fn is_assigned(plan: &Metadata, national: &str) -> bool {
    let types = plan.descriptors();
    // The patterns have no end of their own, so a match has to reach the last digit.
    let covers = |descriptor: &phonenumber::metadata::Descriptor| {
        descriptor.is_match(national)
            && descriptor
                .national_number()
                .find(national)
                .is_some_and(|found| found.start() == 0 && found.end() == national.len())
    };
    covers(types.general())
        && [
            types.fixed_line(),
            types.mobile(),
            types.toll_free(),
            types.premium_rate(),
            types.shared_cost(),
            types.personal_number(),
            types.voip(),
            types.pager(),
            types.uan(),
            types.voicemail(),
        ]
        .into_iter()
        .flatten()
        .any(covers)
}

fn parsed(input: &str, region: Option<country::Id>) -> AppResult<String> {
    let number = phonenumber::parse(region, input).map_err(|e| match e {
        phonenumber::ParseError::TooShortAfterIdd
        | phonenumber::ParseError::TooShortNsn
        | phonenumber::ParseError::TooLong => error("phone_length"),
        phonenumber::ParseError::InvalidCountryCode => error("phone_metadata_unknown"),
        _ => error("phone_syntax"),
    })?;
    let canonical = number.format().mode(Mode::E164).to_string();
    if number.extension().is_some()
        || !canonical.starts_with('+')
        || canonical.len() > 16
        || !canonical[1..].bytes().all(|b| b.is_ascii_digit())
    {
        return Err(error("phone_length"));
    }
    // phonenumber::PhoneNumber::metadata loses significant leading zeros in 0.3.10.
    // Use the metadata for the calling code for length checks; is_valid uses the
    // complete national representation and selects the correct numbering plan.
    let metadata = DATABASE
        .by_code(&number.country().code())
        .ok_or_else(|| error("phone_metadata_unknown"))?;
    let length = number.national().to_string().len() as u16;
    if !metadata.iter().any(|m| {
        let lengths = m.descriptors().general().possible_length();
        lengths.is_empty() || lengths.contains(&length)
    }) {
        return Err(error("phone_length"));
    }
    if !number.is_valid() {
        return Err(error("phone_metadata_invalid"));
    }
    Ok(canonical)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PhoneEdit {
    pub id: String,
    pub input: String,
    pub region: String,
    pub extension: String,
    pub trunk_id: String,
    pub provider_id: String,
    pub label: String,
    pub timezone: String,
    pub speech_language: String,
    pub report_language: String,
    pub greeting: String,
    pub enabled: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PhoneNumber {
    pub schema_version: u32,
    pub edit: PhoneEdit,
    pub e164: String,
    pub validated_at: i64,
    pub observed_at: Option<i64>,
}
impl PhoneEdit {
    pub fn validate(mut self, settings: &TelephonySettings) -> AppResult<PhoneNumber> {
        let e164 = normalize(&self.input, Some(&self.region))?;
        if uuid::Uuid::parse_str(&self.id).is_err()
            || self.label.len() > 100
            || self.provider_id.len() > 128
            || self.extension.len() > 12
            || !self.extension.bytes().all(|b| b.is_ascii_digit())
            || self.timezone.len() > 80
            || self.timezone.parse::<chrono_tz::Tz>().is_err()
            || !SPEECH_LANGUAGES.contains(&self.speech_language.as_str())
            || !UI_LOCALES.contains(&self.report_language.as_str())
            || self.greeting.is_empty()
            || self.greeting.len() > 2000
            || [&self.label, &self.provider_id]
                .iter()
                .any(|s| s.chars().any(char::is_control))
            // The greeting field is multi-line.
            || self.greeting.chars().any(|c| c.is_control() && c != '\n')
        {
            return Err(error("phone_fields"));
        }
        let trunk = settings
            .trunks
            .iter()
            .find(|t| t.config.id == self.trunk_id && t.checked_at > 0)
            .ok_or_else(|| error("phone_trunk"))?;
        for other in &settings.numbers {
            if other.edit.id == self.id {
                continue;
            }
            // Uniqueness includes disabled candidates to prevent ambiguity on later activation.
            if other.e164 == e164
                || (!self.provider_id.is_empty()
                    && other.edit.trunk_id == self.trunk_id
                    && other.edit.provider_id == self.provider_id)
            {
                return Err(error("phone_conflict"));
            }
        }
        if self.enabled {
            return Err(error("sip_voice_unavailable"));
        }
        self.trunk_id = trunk.config.id.clone();
        let observed_at = settings
            .numbers
            .iter()
            .find(|n| n.edit == self && n.e164 == e164)
            .and_then(|n| n.observed_at);
        Ok(PhoneNumber {
            schema_version: 1,
            edit: self,
            e164,
            validated_at: crate::domain::now_ms(),
            observed_at,
        })
    }
}
#[derive(Serialize)]
pub struct ImportRow {
    pub row: usize,
    pub number: Option<PhoneNumber>,
    pub error: Option<String>,
}
#[derive(Serialize)]
pub struct ImportPreview {
    pub revision: u64,
    pub rows: Vec<ImportRow>,
}

pub fn preview(input: &str, settings: &TelephonySettings) -> AppResult<ImportPreview> {
    if input.len() > 256_000 {
        return Err(error("phone_import_limit"));
    }
    let edits: Vec<PhoneEdit> =
        serde_json::from_str(input).map_err(|_| error("phone_import_format"))?;
    if edits.is_empty()
        || edits.len() > MAX_IMPORT
        || settings.numbers.len() + edits.len() > MAX_NUMBERS
    {
        return Err(error("phone_import_limit"));
    }
    let mut seen = HashSet::new();
    let mut candidate = settings.clone();
    let rows = edits
        .into_iter()
        .enumerate()
        .map(|(row, edit)| {
            let result = if edit.enabled
                || settings.numbers.iter().any(|n| n.edit.id == edit.id)
                || !seen.insert(edit.id.clone())
                || [&edit.label, &edit.provider_id, &edit.greeting]
                    .iter()
                    .any(|v| v.starts_with(['=', '@', '+', '-']))
            {
                Err(error("phone_import_format"))
            } else {
                edit.validate(&candidate)
            };
            match result {
                Ok(number) => {
                    candidate.numbers.push(number.clone());
                    ImportRow {
                        row: row + 1,
                        number: Some(number),
                        error: None,
                    }
                }
                Err(e) => ImportRow {
                    row: row + 1,
                    number: None,
                    error: Some(e.code.into()),
                },
            }
        })
        .collect();
    Ok(ImportPreview {
        revision: settings.revision,
        rows,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn national_region_and_significant_zero() {
        assert_eq!(normalize("030 123456", Some("DE")).unwrap(), "+4930123456");
        assert_eq!(
            normalize("+39 02 3661 8300", None).unwrap(),
            "+390236618300"
        );
        assert_eq!(
            normalize("(202) 555-0123", Some("US")).unwrap(),
            "+12025550123"
        );
        assert_eq!(
            normalize("030 123456", None).unwrap_err().code,
            "phone_region"
        );
    }
    #[test]
    fn a_parsing_region_never_changes_an_international_number() {
        for (input, region, expected) in [
            ("+49 1512 3456789", "US", "+4915123456789"),
            ("+84 1900 123456", "US", "+841900123456"),
            ("+39 02 3661 8300", "DE", "+390236618300"),
            ("+44 (0)121 234 5678", "US", "+441212345678"),
            ("+1 202 555 0123", "RU", "+12025550123"),
        ] {
            assert_eq!(normalize(input, Some(region)).unwrap(), expected, "{input}");
        }
    }
    #[test]
    fn digits_that_look_like_a_prefix_stay_in_the_number() {
        for (input, region, expected) in [
            ("392 123 4567", Some("IT"), "+393921234567"),
            ("45 20 12 34", Some("DK"), "+4545201234"),
            ("47 12 34 56", Some("NO"), "+4747123456"),
            ("48 331 23 45", Some("PL"), "+48483312345"),
            ("812 123 45 67", Some("RU"), "+78121234567"),
            ("8 812 123 45 67", Some("RU"), "+78121234567"),
            ("+7 812 123 45 67", None, "+78121234567"),
            ("+7 800 123 45 67", None, "+78001234567"),
            // A calling code without its plus sign, and a prefix that the crate has to rewrite.
            ("49 711 118259", Some("DE"), "+49711118259"),
            ("0343 15-555-1212", Some("AR"), "+5493435551212"),
        ] {
            assert_eq!(normalize(input, region).unwrap(), expected, "{input}");
        }
    }
    #[test]
    fn the_examples_of_the_numbering_plans_are_accepted() {
        for region in [
            "AT", "CH", "DE", "ES", "FR", "GB", "HU", "IT", "RU", "TR", "UA",
        ] {
            let plan = DATABASE.by_id(region).unwrap();
            let types = plan.descriptors();
            for example in [types.fixed_line(), types.mobile()] {
                let example = example.and_then(|kind| kind.example()).unwrap();
                let expected = format!("+{}{example}", plan.country_code());
                let national = format!("{}{example}", plan.national_prefix().unwrap_or_default());
                for (input, region) in [(&expected, "US"), (&national, region)] {
                    assert_eq!(normalize(input, Some(region)).unwrap(), expected, "{input}");
                }
            }
        }
    }
    #[test]
    fn complete_input_only() {
        for input in [
            "Call +12025550123",
            "=+12025550123",
            "+1-800-FLOWERS",
            "+12025550123 ext 12",
            "+1\n2025550123",
            "++12025550123",
            "+1(2025550123",
            "123",
        ] {
            assert!(normalize(input, None).is_err(), "{input}");
        }
        assert!(normalize("+999123456789", None).is_err());
        assert!(normalize("+12025550123111111", None).is_err());
    }
}
