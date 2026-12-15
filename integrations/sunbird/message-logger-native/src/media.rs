/* SPDX-License-Identifier: GPL-3.0-or-later */

/// Verified inventory flags. A zero mask is a verified empty inventory,
/// and an absent mask leaves the inventory unknown.
#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Deserialize, serde::Serialize)]
#[serde(try_from = "u8", into = "u8")]
pub(crate) struct MediaMask(u8);

impl MediaMask {
    pub(crate) const ATTACHMENT: u8 = 1;
    pub(crate) const IMAGE: u8 = 2;
    pub(crate) const VIDEO: u8 = 4;
    pub(crate) const EMBED: u8 = 8;
    const ALL: u8 = Self::ATTACHMENT | Self::IMAGE | Self::VIDEO | Self::EMBED;

    pub(crate) fn from_bits(value: u8) -> Option<Self> {
        (value == 0 || (value <= Self::ALL && value & (Self::ATTACHMENT | Self::EMBED) != 0))
            .then_some(Self(value))
    }

    pub(crate) fn bits(self) -> u8 { self.0 }

    pub(crate) fn contains(self, kind: u8) -> bool { self.bits() & kind == kind }
}

impl TryFrom<u8> for MediaMask {
    type Error = &'static str;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        Self::from_bits(value).ok_or("invalid message media inventory")
    }
}

impl From<MediaMask> for u8 {
    fn from(mask: MediaMask) -> Self { mask.bits() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_known_empty_inventory_or_a_supported_media_combination_round_trips() {
        for value in 0..=u8::MAX {
            let allowed = matches!(value, 0 | 1 | 3 | 5 | 7..=15);
            assert_eq!(MediaMask::from_bits(value).is_some(), allowed, "{value}");
            let decoded = serde_json::from_str::<MediaMask>(&value.to_string());
            assert_eq!(decoded.is_ok(), allowed, "{value}");
            if let Ok(mask) = decoded {
                assert_eq!(serde_json::to_string(&mask).unwrap(), value.to_string());
            }
        }
        let mixed = MediaMask::from_bits(MediaMask::EMBED | MediaMask::IMAGE | MediaMask::VIDEO).unwrap();
        assert!(mixed.contains(MediaMask::IMAGE | MediaMask::VIDEO));
        assert!(!mixed.contains(MediaMask::ATTACHMENT));
    }
}
