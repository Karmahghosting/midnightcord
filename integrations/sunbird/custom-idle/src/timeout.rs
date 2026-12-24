/* SPDX-License-Identifier: GPL-3.0-or-later */

pub const DEFAULT: u16 = 10;

// The Windows host can extend Discord's ten-minute delay, or suppress the
// automatic transition entirely. A partial edit must never turn it off.
pub fn apply<T>(
    held: &mut Option<(u16, T)>,
    value: f64,
    acquire: impl FnOnce(&str) -> Result<T, &'static str>,
) -> Result<(), &'static str> {
    if value != 0.0 && (!(f64::from(DEFAULT)..=60.0).contains(&value) || value.fract() != 0.0) {
        return Err("Indique un nombre entier de 10 à 60 minutes ou 0 pour désactiver le passage automatique.");
    }
    let minutes = value as u16;
    if minutes == DEFAULT {
        *held = None;
    } else if held.as_ref().is_none_or(|(current, _)| *current != minutes) {
        // Take the new setting first. An unsupported host keeps the old hold.
        let next = acquire(&format!("idle-timeout-{minutes}"))?;
        *held = Some((minutes, next));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_releases_the_hold_and_only_zero_disables_idle() {
        let mut current = None;
        let mut requests = Vec::new();
        for value in [10.0, 11.0, 11.0, 60.0, 0.0, 0.0, 10.0] {
            apply(&mut current, value, |key| { requests.push(key.to_owned()); Ok(()) }).unwrap();
        }
        assert_eq!(requests, ["idle-timeout-11", "idle-timeout-60", "idle-timeout-0"]);
        assert!(current.is_none());
    }

    #[test]
    fn bad_or_unsupported_durations_leave_the_previous_timer_untouched() {
        let mut current = Some((25, "previous"));
        for value in [-1.0, 0.1, 1.0, 9.0, 10.5, 61.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert!(apply(&mut current, value, |_| panic!("unexpected native call")).is_err());
            assert_eq!(current, Some((25, "previous")));
        }
        assert_eq!(apply(&mut current, 30.0, |_| Err("unsupported")), Err("unsupported"));
        assert_eq!(current, Some((25, "previous")));
    }

    #[test]
    fn every_supported_minute_is_forwarded_without_rounding() {
        let mut current = None;
        for minutes in 11..=60 {
            apply(&mut current, f64::from(minutes), |key| Ok(key.to_owned())).unwrap();
            assert_eq!(current, Some((minutes, format!("idle-timeout-{minutes}"))));
        }
    }
}
