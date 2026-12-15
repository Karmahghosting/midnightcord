/*
 * Midnightcord port of UnitConverter.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use regex::{Captures, Regex};

const MAX_CONTENT: usize = 8_000;
const MAX_RESULTS: usize = 6;
const QUANTITY: &str = r"[0-9]{1,9}(?:\.[0-9]{1,6})?";
const SPACE: &str = r"[ \t]*";
const METRIC_UNITS: &str = r"kilometers?/h|km/h|kmph|kph|kilometers?|kms?|centimeters?|cm|meters?|m|kilograms?|kilos?|kg|grams?|g|°?c";
const IMPERIAL_UNITS: &str = r"mph|feet|foot|ft|inches|inch|in|pounds?|lbs?|ounces?|ozs?|°?f";
const OPAQUE: &str = concat!(
    r"(?is)\|\|.*?(?:\|\||\z)|\x60{3}.*?(?:\x60{3}|\z)|\x60+[^\x60\r\n]*(?:\x60+|[\r\n]|\z)",
    r"|\b(?:[a-z][a-z0-9+.-]*://|www\.|discord\.(?:gg|com)/)[^\s<>]+|<[^<>\r\n]+>",
);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Units { Metric, Imperial }

pub(crate) struct Converter {
    to_metric: Regex,
    to_imperial: Regex,
    opaque: Regex,
}

pub(crate) fn has_text(text: &str) -> bool {
    text.len() <= MAX_CONTENT * 4
        && !text.trim().is_empty()
        && text.encode_utf16().take(MAX_CONTENT + 1).count() <= MAX_CONTENT
}

impl Converter {
    pub(crate) fn new() -> Result<Self, regex::Error> {
        let scalar = |units: &str| format!(r"(?<amount>-?{QUANTITY}){SPACE}(?<unit>{units})");
        let feet = format!(
            r#"(?<feet>-?{QUANTITY}){SPACE}(?:['′]{SPACE}(?<marked>{QUANTITY})(?:{SPACE}(?:["″]|''))?|(?:feet|foot|ft){SPACE}(?<spelled>{QUANTITY}){SPACE}(?:inches|inch|in))"#
        );
        let pounds = format!(r"(?<pounds>-?{QUANTITY}){SPACE}(?:pounds?|lbs?){SPACE}(?<ounces>{QUANTITY}){SPACE}(?:ounces?|ozs?)");
        Ok(Self {
            to_metric: Regex::new(&format!("(?i){feet}|{pounds}|{}", scalar(IMPERIAL_UNITS)))?,
            to_imperial: Regex::new(&format!("(?i){}", scalar(METRIC_UNITS)))?,
            opaque: Regex::new(OPAQUE)?,
        })
    }

    pub(crate) fn summarize(&self, content: &str, units: Units) -> Vec<String> {
        if !has_text(content) { return Vec::new(); }
        let visible = self.opaque.replace_all(content, " ");
        let matcher = match units {
            Units::Metric => &self.to_metric,
            Units::Imperial => &self.to_imperial,
        };
        let mut results = Vec::new();
        for captures in matcher.captures_iter(&visible) {
            let Some(found) = captures.get(0) else { continue; };
            if !valid_edges(&visible, found.start(), found.end(), captures.name("unit").map(|unit| unit.as_str())) {
                continue;
            }
            let Some(output) = convert(&captures, units) else { continue; };
            let expression = found.as_str().split_ascii_whitespace().collect::<Vec<_>>().join(" ");
            let result = format!("{expression} → {output}");
            if !results.contains(&result) {
                results.push(result);
                if results.len() == MAX_RESULTS { break; }
            }
        }
        results
    }
}

fn valid_edges(text: &str, start: usize, end: usize, unit: Option<&str>) -> bool {
    if text[..start].chars().next_back().is_some_and(|c| {
        c.is_alphanumeric() || matches!(c, '.' | ',' | ':' | '/' | '@' | '+' | '_' | '-')
    }) {
        return false;
    }
    let tail = &text[end..];
    if tail.starts_with(|c: char| c.is_alphanumeric() || c == '_') {
        return false;
    }
    if tail.strip_prefix('/').is_some_and(|split| split.starts_with(|c: char| c.is_alphanumeric() || c == '_')) {
        return false;
    }
    if tail.strip_prefix('^').is_some_and(|exponent| {
        exponent.trim_start_matches(['+', '-']).starts_with(|c: char| c.is_ascii_digit())
    }) {
        return false;
    }
    !unit.is_some_and(|unit| unit.eq_ignore_ascii_case("in")
        && tail.starts_with([' ', '\t'])
        && tail.trim_start_matches([' ', '\t']).starts_with(char::is_alphabetic))
}

fn convert(captures: &Captures<'_>, units: Units) -> Option<String> {
    let number = |name| captures.name(name)?.as_str().parse::<f64>().ok();
    if let Some(feet) = number("feet") {
        let inches = number("marked").or_else(|| number("spelled"))?;
        return Some(format!("{:.2}m", (feet.abs() * 0.3048 + inches * 0.0254).copysign(feet)));
    }
    if let Some(pounds) = number("pounds") {
        let ounces = number("ounces")?;
        return Some(format!("{:.2}kg", (pounds.abs() * 0.45359237 + ounces * 0.028349523125).copysign(pounds)));
    }
    let amount = number("amount")?;
    let unit = captures.name("unit")?.as_str().to_lowercase();
    let (value, label) = match (units, unit.as_str()) {
        (Units::Metric, "f" | "°f") => ((amount - 32.0) * (5.0 / 9.0), "°C"),
        (Units::Metric, "ft" | "foot" | "feet") => (amount / 3.281, "m"),
        (Units::Metric, "in" | "inch" | "inches") => (amount * 2.54, "cm"),
        (Units::Metric, "lb" | "lbs" | "pound" | "pounds") => (amount / 2.205, "kg"),
        (Units::Metric, "oz" | "ozs" | "ounce" | "ounces") => (amount * 28.35, "g"),
        (Units::Metric, "mph") => (amount * 1.609, "km/h"),
        (Units::Imperial, "c" | "°c") => (amount * (9.0 / 5.0) + 32.0, "°F"),
        (Units::Imperial, "cm" | "centimeter" | "centimeters") => (amount / 2.54, "in"),
        (Units::Imperial, "km" | "kms" | "kilometer" | "kilometers") => (amount / 1.609, "mi"),
        (Units::Imperial, "kg" | "kilo" | "kilos" | "kilogram" | "kilograms") => (amount * 2.205, "lb(s)"),
        (Units::Imperial, "g" | "gram" | "grams") => (amount / 28.35, "oz(s)"),
        (Units::Imperial, "kph" | "kmph" | "km/h" | "kilometer/h" | "kilometers/h") => (amount / 1.609, "mph"),
        (Units::Imperial, "m" | "meter" | "meters") => return Some(feet_and_inches(amount)),
        _ => return None,
    };
    Some(format!("{value:.2}{label}"))
}

fn feet_and_inches(meters: f64) -> String {
    let hundredths = (meters.abs() / 0.0254 * 100.0).round() as u64;
    let sign = if meters.is_sign_negative() && hundredths > 0 { "-" } else { "" };
    let (feet, inches) = (hundredths / 1_200, hundredths % 1_200);
    if inches == 0 { return format!("{sign}{feet}ft"); }
    format!("{sign}{feet}ft{:.2}in", inches as f64 / 100.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_existing_conversion_for_mixed_and_compound_units() {
        let converter = Converter::new().unwrap();
        assert_eq!(
            converter.summarize("Il fait 32°F, taille 6 ft 2 in, 1.5 lb 8 oz, largeur 10 in.", Units::Metric),
            ["32°F → 0.00°C", "6 ft 2 in → 1.88m", "1.5 lb 8 oz → 0.91kg", "10 in → 25.40cm"]
        );
        assert_eq!(
            converter.summarize("-40°C; 1 m; 100 km/h; 15 cm; 1 kg.", Units::Imperial),
            ["-40°C → -40.00°F", "1 m → 3ft3.37in", "100 km/h → 62.15mph", "15 cm → 5.91in", "1 kg → 2.21lb(s)"]
        );
        assert_eq!(converter.summarize("5′11″ et -5' 11\"", Units::Metric), ["5′11″ → 1.80m", "-5' 11\" → -1.80m"]);
        assert_eq!(converter.summarize("0.3048 m; -0.3048 m", Units::Imperial), ["0.3048 m → 1ft", "-0.3048 m → -1ft"]);
    }

    #[test]
    fn ignores_hidden_markup_and_ambiguous_measurements() {
        let converter = Converter::new().unwrap();
        let sample = "secret ||41°F|| \x6024°F\x60 \x60\x60\x60\n9°F\n\x60\x60\x60 <custom:8°F> https://example.test/33°F 2 ft private";
        assert_eq!(converter.summarize(sample, Units::Metric), ["2 ft → 0.61m"]);
        assert!(converter.summarize("11°F/h. 10 inside, 2 in town, 5 m/h, 200 Fuzzy, 1 ft², 1 ft^2.", Units::Metric).is_empty());
        assert!(converter.summarize("only ||32°F and 3 ft", Units::Metric).is_empty());
        assert!(converter.summarize("ref_15km, v1.2m, 123456789012345678g", Units::Imperial).is_empty());
    }

    #[test]
    fn limits_results_to_a_small_unique_summary() {
        let converter = Converter::new().unwrap();
        assert!(converter.summarize(&format!("1 m{}", "x".repeat(MAX_CONTENT)), Units::Imperial).is_empty());
        assert_eq!(converter.summarize("1 m 1 m 2 m 3 m 4 m 5 m 6 m 7 m", Units::Imperial).len(), MAX_RESULTS);
    }
}
