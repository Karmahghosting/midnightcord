/* SPDX-License-Identifier: GPL-3.0-or-later */

pub const MIN_ID: u64 = 10_000_000_000_000_000;

// Classic's @intrnl/xxhash64 over the decimal snowflake, seed 0. Decimal
// u64s are at most 20 bytes, so XXH64 only needs its short-input path.
// See ../NOTICE for attribution.
fn hash(id: u64) -> u64 {
    const P1: u64 = 11_400_714_785_074_694_791;
    const P2: u64 = 14_029_467_366_897_019_727;
    const P3: u64 = 1_609_587_929_392_839_161;
    const P4: u64 = 9_650_029_242_287_828_579;
    const P5: u64 = 2_870_177_450_012_600_261;
    let text = id.to_string();
    let mut value = P5 + text.len() as u64;
    let mut bytes = text.as_bytes();
    while let Some((chunk, rest)) = bytes.split_first_chunk::<8>() {
        value ^= u64::from_le_bytes(*chunk).wrapping_mul(P2).rotate_left(31).wrapping_mul(P1);
        value = value.rotate_left(27).wrapping_mul(P1).wrapping_add(P4);
        bytes = rest;
    }
    if let Some((chunk, rest)) = bytes.split_first_chunk::<4>() {
        value ^= u64::from(u32::from_le_bytes(*chunk)).wrapping_mul(P1);
        value = value.rotate_left(23).wrapping_mul(P2).wrapping_add(P3);
        bytes = rest;
    }
    for &byte in bytes {
        value ^= u64::from(byte).wrapping_mul(P5);
        value = value.rotate_left(11).wrapping_mul(P1);
    }
    value = (value ^ (value >> 33)).wrapping_mul(P2);
    value = (value ^ (value >> 29)).wrapping_mul(P3);
    value ^ (value >> 32)
}

fn hue(id: u64) -> u16 { (hash(id) % 360) as u16 }

fn contrast(own: u16, other: u16) -> u16 {
    let distance = own.abs_diff(other);
    if distance.min(360 - distance) < 70 { (other + 180) % 360 } else { other }
}

// CSS hsl(hue, 100%, lightness) converted to Sunbird's opaque ARGB.
fn argb(hue: u16, lightness: f64) -> u32 {
    let l = if lightness.is_finite() { lightness.clamp(0.0, 100.0) / 100.0 } else { 0.7 };
    let channel = |offset: f64| {
        let k = (offset + f64::from(hue) / 30.0) % 12.0;
        let amount = (k - 3.0).min(9.0 - k).clamp(-1.0, 1.0);
        ((l - l.min(1.0 - l) * amount) * 255.0).round() as u32
    };
    0xff00_0000 | (channel(0.0) << 16) | (channel(8.0) << 8) | channel(4.0)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Context {
    Private,
    Server,
    NoRoleColor,
}

pub fn tint(
    owner: u64,
    author: u64,
    context: Context,
    lightness: f64,
    private_only: bool,
    preserve: bool,
) -> Option<u32> {
    if author < MIN_ID || owner < MIN_ID
        || (private_only && context != Context::Private)
        || (preserve && context == Context::Server)
    {
        return None;
    }
    let mut angle = hue(author);
    if context == Context::Private && owner != author {
        angle = contrast(hue(owner), angle);
    }
    Some(argb(angle, lightness))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_ids_match_the_classic_javascript_hash() {
        for (id, expected) in [
            (10_000_000_000_000_000, 8_141_403_724_227_056_783),
            (111_111_111_111_111_111, 12_440_472_006_187_599_207),
            (1_111_111_111_111_111_111, 18_031_204_100_269_206_980),
            (u64::MAX, 10_169_004_184_322_079_815),
        ] {
            assert_eq!(hash(id), expected);
        }
    }

    #[test]
    fn direct_message_shift_is_circular_strict_and_excludes_self() {
        assert_eq!(contrast(350, 8), 188);
        assert_eq!(contrast(5, 295), 295);
        assert_eq!(contrast(10, 79), 259);
        assert_eq!(contrast(10, 80), 80);
        let owner = MIN_ID + 1;
        assert_eq!(tint(owner, owner, Context::Private, 70.0, false, true), Some(argb(12, 70.0)));
        assert_eq!(tint(owner, owner + 1, Context::Private, 70.0, false, true), Some(argb(230, 70.0)));
        assert_eq!(tint(owner, owner + 1, Context::NoRoleColor, 70.0, false, true), Some(argb(50, 70.0)));
    }

    #[test]
    fn preserve_is_conservative_and_private_only_never_colors_guilds() {
        let paint = |context, private, preserve| tint(MIN_ID, MIN_ID + 1, context, 70.0, private, preserve);
        assert!(paint(Context::Private, true, true).is_some());
        assert!(paint(Context::Server, false, true).is_none());
        assert!(paint(Context::Server, false, false).is_some());
        assert!(paint(Context::NoRoleColor, false, true).is_some());
        assert!(paint(Context::NoRoleColor, true, false).is_none());
        assert!(tint(0, MIN_ID, Context::Private, 50.0, false, false).is_none());
    }

    #[test]
    fn hsl_and_out_of_range_lightness() {
        assert_eq!(argb(0, 50.0), 0xffff0000);
        assert_eq!(argb(120, 50.0), 0xff00ff00);
        assert_eq!(argb(240, 50.0), 0xff0000ff);
        assert_eq!(argb(180, 70.0), 0xff66ffff);
        assert_eq!(argb(0, f64::NAN), argb(0, 70.0));
        assert_eq!(argb(60, -1.0), 0xff000000);
        assert_eq!(argb(60, 101.0), 0xffffffff);
    }
}
