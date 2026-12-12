/*
 * These entries reuse the cursor files tracked in the Classic repository.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::{ROLES, Size, Style, Variant};

macro_rules! cursor {
    ($directory:expr; $name:literal) => {
        include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../mac/mac/", $directory, $name, ".cur"))
    };
}

macro_rules! roles {
    ($folder:literal, $shadow:literal, $size:literal) => {{
        macro_rules! asset {
            ($name:literal) => {
                cursor!(concat!($folder, "/", $shadow, "/", $size, "/"); $name)
            };
        }
        [
            asset!("Normal"), asset!("Link"), asset!("Link"), asset!("Pan"), asset!("Text"),
            asset!("Move"), asset!("Diagonal Resize 1"), asset!("Diagonal Resize 2"),
            asset!("Vertical Resize"), asset!("Horizontal Resize"), asset!("Unavailable"),
            asset!("Help"), asset!("Precision"), asset!("Alternate"),
        ]
    }};
}

macro_rules! sizes {
    ($folder:literal, $shadow:literal, $size:expr) => {
        match $size {
            Size::Normal => roles!($folder, $shadow, "1. Normal"),
            Size::Large => roles!($folder, $shadow, "2. Large"),
            Size::ExtraLarge => roles!($folder, $shadow, "3. XtraLarge"),
        }
    };
}

pub fn pack(Variant(style, size): Variant) -> [&'static [u8]; ROLES.len()] {
    match style {
        Style::ModernShadow => sizes!("1. Sierra and newer", "2. With Shadow", size),
        Style::ModernNoShadow => sizes!("1. Sierra and newer", "1. No Shadow", size),
        Style::ClassicShadow => sizes!("2. El Capitan and before", "2. With Shadow", size),
        Style::ClassicNoShadow => sizes!("2. El Capitan and before", "1. No Shadow", size),
    }
}
