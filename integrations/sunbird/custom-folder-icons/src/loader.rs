/* SPDX-License-Identifier: GPL-3.0-or-later */

// The release and prerelease branches diverged before the folder renderer fix.
// A newer timestamp alone can still identify a build with the old renderer.
// Add a build only after verifying that its source carries the rewritten renderer.
const VERIFIED_RENDERERS: &[(&str, &str)] = &[
    ("2026.12.13.2208", "6e2a14fcb6288cf0721e0b9f6937738ecf33322a"),
    ("2026.12.14.0159", "ab5e874af5b5b13b08611260728f88443260b00f"),
    ("2026.12.14.1313", "5f01ba5b0d9523cd671d34c313409b11dd1d3fb9"),
    ("2026.12.14.1346", "3e0092355b70b517aeffbff0e6503c203622407e"),
    ("2026.12.14.1346", "d6214adabae5fd29ffb29529c409592066103a34"),
    ("2026.12.14.1346", "8b204b12f95f43f31df88ba1938b9b86820bc698"),
    ("2026.12.14.1346", "146b1f94d800d87c1d71ae9c3d06819ee1434cae"),
    ("2026.12.14.1346", "b14e19f9106cf3a853abf31372216549c37bafe6"),
    ("2026.12.14.1346", "2a9a690519c0ab9b2bc2fdf0ac01936ce7027f2e"),
    ("2026.12.14.1346", "3e141dd8a6d4532f1aca337dce9663ade7d245af"),
    ("2026.12.14.1351", "3317fb429cc7577b4db40038a862e60a0e5d6776"),
    // The Midnightcord SDK merge carries the verified upstream renderer.
    // https://github.com/sunbird-tools/sunbird/commit/5f01ba5b0d9523cd671d34c313409b11dd1d3fb9
    ("2026.12.15.1916", "54c68029b6cdd847520a15d21102dbba0cb237ff"),
    ("2026.12.15.1930", "6dcdc7f4433d3c5bbdd255c21eeef6f7eb1d192f"),
    ("2026.12.15.1948", "631177cb4e92f21b5d5033a580f202fd8e5d6a92"),
    ("2026.12.15.1955", "58987648f0a0ce70c18983ee00bc92e3546746a1"),
    ("2026.12.15.2003", "70290b39fa383ee3f9d12beb29a93207d14d60ac"),
    ("2026.12.15.2017", "6644a90c94b7c98162229d009b21c1a801f5ed94"),
    ("2026.12.15.2026", "b968f69ec1cc522dac624470658edc84affae939"),
    ("2026.12.16.1407", "f8de67ffee0f714bda7913290f644d265d625176"),
    ("2026.12.16.1407", "6434a67e8b0d82e91417c259014ab0b359964aa5"),
    ("2026.12.16.1416", "74d7526e703b61c3abab44c74ba118556872c717"),
    ("2026.12.16.1428", "a7c8a55b7c32e6fc9fc51c51425a56550f6de1e6"),
    ("2026.12.16.1444", "f34c379621baba2186eb70a3256de800828a297a"),
    ("2026.12.16.1453", "ff1e57f4ada6c02bcd13d570758283e5ae2e5f78"),
    ("2026.12.16.1501", "d77bc2011521051d52346c03320ec4d20a549291"),
    ("2026.12.16.1509", "b1e040ffc2a6f100bb7d7a3d2fabfb60a156d5bc"),
    ("2026.12.16.1532", "ebe6a9877d66354eb0bc200197cec6334ff5f2cd"),
    ("2026.12.16.1546", "b8f48dc771f948a0ba6e0a6ba5f7f18f475b9c67"),
    ("2026.12.16.1559", "4189ea529e6473f3cf21dd7c55d34ec82f9c9e26"),
    ("2026.12.16.1612", "fefbfa9bffaa18521b4e0062f0d663f3f8760a3f"),
    ("2026.12.16.1648", "05f43ce4298c37a6512a1b17c2fe42b3826dacc5"),
    ("2026.12.16.1719", "7416675a8a69504c0c27f6a9561f5d11b29b06fc"),
    ("2026.12.16.1750", "b2b82d143a7fbcd682dce9ada5149bd1c68c452d"),
    // Same folder_icons renderer and folder_icon locator as b2b82d143a.
    ("2026.12.24.1534", "389460bb5d974b2a92c2cd244d1b9669ecc2cbda"),
    ("2026.12.24.1601", "2505a3f48d746749b659148516ddff7226025aca"),
];

pub(crate) fn supports_folder_icons(version: &str) -> bool {
    // Sunbird 0.8.1 reports the commit's UTC timestamp and Git abbreviation.
    let Some((timestamp, revision)) = version.split_once('-') else { return false };
    let revision = if let Some((revision, run)) = revision.split_once("-pre.") {
        if run.is_empty() || run.len() > 10 || !run.bytes().all(|byte| byte.is_ascii_digit()) {
            return false;
        }
        revision
    } else {
        revision
    };
    revision.len() >= 7 && VERIFIED_RENDERERS.iter().any(|&(built_at, commit)| {
        timestamp == built_at && commit.starts_with(revision)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_verified_upstream_and_midnightcord_sdk_builds() {
        for version in [
            "2026.12.13.2208-6e2a14f",
            "2026.12.14.1313-5f01ba5b0d-pre.2",
            "2026.12.14.1351-3317fb429cc7577b4db40038a862e60a0e5d6776-pre.1234567890",
            "2026.12.15.1916-54c68029b6",
            "2026.12.15.1930-6dcdc7f443",
            "2026.12.15.1948-631177cb4e",
            "2026.12.15.1955-58987648f0",
            "2026.12.15.2003-70290b39fa",
            "2026.12.15.2017-6644a90c94",
            "2026.12.15.2026-b968f69ec1",
            "2026.12.16.1407-f8de67ffee",
            "2026.12.16.1407-6434a67e8b",
            "2026.12.16.1416-74d7526e70",
            "2026.12.16.1428-a7c8a55b7c",
            "2026.12.16.1444-f34c379621",
            "2026.12.16.1453-ff1e57f4ad",
            "2026.12.16.1501-d77bc20115",
            "2026.12.16.1509-b1e040ffc2",
            "2026.12.16.1532-ebe6a9877d",
            "2026.12.16.1546-b8f48dc771",
            "2026.12.16.1559-4189ea529e",
            "2026.12.16.1612-fefbfa9bff",
            "2026.12.16.1648-05f43ce429",
            "2026.12.16.1719-7416675a8a",
            "2026.12.16.1750-b2b82d143a",
            "2026.12.24.1534-389460bb5d",
            "2026.12.24.1601-2505a3f48d",
        ] {
            assert!(supports_folder_icons(version), "{version}");
        }
    }

    #[test]
    fn refuses_older_or_unverified_loaders_even_with_a_newer_timestamp() {
        for version in [
            "",
            "0",
            "0-pre.3",
            "v0.8.4",
            "2026.12.13.2207-6e2a14f",
            "2026.12.15.0340-de41595",
            "2026.12.15.1832-5dce00a",
            "2026.12.14.1313-0000000",
            "2027.01.01.0010-3317fb4",
            "2026.12.24.1534-389460bb5e",
            "2026.12.24.1533-389460bb5d",
            "2026.12.24.1601-2505a3f48e",
        ] {
            assert!(!supports_folder_icons(version), "{version}");
        }
    }

    #[test]
    fn refuses_partial_or_malformed_build_identities() {
        for version in [
            "2026.12.13.2208",
            "2026.12.13.2208-6e2a14",
            "2026.12.13.2208-6e2a14fzz",
            "2026.12.13.2208-6e2a14f-pre.",
            "2026.12.13.2208-6e2a14f-pre.1-extra",
            "2026.12.13.2208-6e2a14f-pre.12345678901",
        ] {
            assert!(!supports_folder_icons(version), "{version}");
        }
    }
}
