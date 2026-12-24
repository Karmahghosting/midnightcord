/* Midnightcord port of RoleColorEverywhere by KingFish, lewisakura, AutumnVN, Kyuuhachi and jamesbt365.
 * SPDX-License-Identifier: GPL-3.0-or-later */

#![cfg(any(test, target_arch = "wasm32"))]

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");

const PLACES: [&str; 5] = [
    "role-color-mentions",
    "role-color-member-list",
    "role-color-voice-users",
    "role-color-reactors",
    "role-color-poll-voters",
];

// Each renderer is independent. A missing poll renderer must not remove
// working mention colors. Dropping a hold restores the host's own behavior.
fn reconcile<T, E>(
    held: &mut [Option<T>; PLACES.len()],
    enabled: [bool; PLACES.len()],
    mut take: impl FnMut(&str) -> Result<T, E>,
) -> Vec<&'static str> {
    let mut unavailable = Vec::new();
    for ((slot, on), name) in held.iter_mut().zip(enabled).zip(PLACES) {
        if !on {
            *slot = None;
        } else if slot.is_none() {
            match take(name) {
                Ok(handle) => *slot = Some(handle),
                Err(_) => unavailable.push(name),
            }
        }
    }
    unavailable
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_combination_claims_only_its_own_renderers() {
        for mask in 0..32 {
            let mut held = std::array::from_fn(|_| None);
            let enabled = std::array::from_fn(|i| mask & (1 << i) != 0);
            assert!(reconcile(&mut held, enabled, |key| Ok::<_, ()>(key.to_string())).is_empty());
            for (i, slot) in held.iter().enumerate() {
                assert_eq!(slot.as_deref(), enabled[i].then_some(PLACES[i]));
            }
            assert!(reconcile::<_, ()>(&mut held, enabled, |_| panic!("duplicate hold")).is_empty());
            reconcile::<_, ()>(&mut held, [false; 5], |_| panic!("disabled"));
            assert!(held.iter().all(Option::is_none));
        }
    }

    #[test]
    fn a_missing_renderer_can_recover_without_replacing_others() {
        let mut held = [None; 5];
        let failures = reconcile(&mut held, [true; 5], |key| {
            if key == "role-color-reactors" { Err(()) } else { Ok(1) }
        });
        assert_eq!(failures, ["role-color-reactors"]);
        assert_eq!(held, [Some(1), Some(1), Some(1), None, Some(1)]);
        reconcile(&mut held, [true, false, true, true, true], |_| Ok::<_, ()>(2));
        assert_eq!(held, [Some(1), None, Some(1), Some(2), Some(1)]);
    }
}
