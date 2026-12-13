/* Midnightcord port of Vencord MessageLatency by arHSM. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

const ANDROID_OFFSET: i64 = 1_471_228_928;
const ONE_DAY: i64 = 86_400_000;

pub(crate) fn snowflake(value: &str) -> Option<u64> {
    if !(17..=20).contains(&value.len()) || value.starts_with('0') || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

pub(crate) fn format_estimate(
    message: u64, nonce: u64, latency: f64, show_millis: bool, detect_android: bool,
) -> Option<String> {
    let delta = (message >> 22) as i64 - (nonce >> 22) as i64;
    let rounded = if show_millis { delta } else { (delta + 500).div_euclid(1000) * 1000 };
    let use_offset = -rounded >= ANDROID_OFFSET - ONE_DAY;
    let legacy = use_offset && detect_android;
    let corrected = if use_offset { rounded + ANDROID_OFFSET } else { rounded };
    let ms = corrected.unsigned_abs();
    let threshold = if latency.is_finite() && latency >= 0.0 { latency } else { 2.0 };
    if (ms as f64) < threshold * 1000.0 {
        return legacy.then(|| "Ancien client Android probable".to_owned());
    }
    let minutes = ms / 60_000;
    let seconds = (ms / 1000) % 60;
    let remainder = ms % 1000;
    let mut time = if show_millis && remainder != 0 {
        format!("{seconds},{remainder:03}").trim_end_matches('0').to_owned() + " s"
    } else { format!("{seconds} s") };
    if minutes != 0 {
        time = if seconds == 0 && (!show_millis || remainder == 0) { format!("{minutes} min") }
            else { format!("{minutes} min {time}") };
    }
    let label = if corrected < 0 { "Horloge en avance de " } else { "Délai d’envoi estimé de " };
    let hint = if legacy { " · ancien client Android probable" } else { "" };
    Some(format!("{label}{time}{hint}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: u64 = 72_000_000_000;
    fn estimate(ms: i64, threshold: f64, precision: bool, android: bool) -> Option<String> {
        format_estimate(((BASE as i64 + ms) as u64) << 22, BASE << 22, threshold, precision, android)
    }

    #[test]
    fn estimates_delay_and_clock_offset_like_classic_with_optional_precision() {
        assert_eq!(estimate(1499, 2.0, false, false), None);
        assert_eq!(estimate(1500, 2.0, false, false).as_deref(), Some("Délai d’envoi estimé de 2 s"));
        assert_eq!(estimate(-1500, 2.0, false, false), None);
        assert_eq!(estimate(-4220, 2.0, true, false).as_deref(), Some("Horloge en avance de 4,22 s"));
        assert_eq!(estimate(60_002, 2.0, true, false).as_deref(), Some("Délai d’envoi estimé de 1 min 0,002 s"));
    }

    #[test]
    fn legacy_android_hint_respects_the_switch_and_threshold() {
        assert_eq!(estimate(-ANDROID_OFFSET + 300, 2.0, true, true).as_deref(), Some("Ancien client Android probable"));
        assert_eq!(estimate(-ANDROID_OFFSET + 300, 2.0, true, false), None);
        assert_eq!(estimate(-ANDROID_OFFSET + 2500, 2.0, true, true).as_deref(),
            Some("Délai d’envoi estimé de 2,5 s · ancien client Android probable"));
    }

    #[test]
    fn rejects_noncanonical_or_out_of_range_nonces() {
        assert_eq!(snowflake("323456789012345678"), Some(323456789012345678));
        for value in ["1", "023456789012345678", "323456789012345678\n", "+23456789012345678", "18446744073709551616"] {
            assert_eq!(snowflake(value), None);
        }
    }
}
