/* SPDX-License-Identifier: GPL-3.0-or-later */

// Accept exactly one Discord custom emoji, never a mention, URL or arbitrary
// draft fragment. Identity follows the snowflake even after an emoji rename.
pub(crate) fn parse(text: &str) -> Option<(&str, u64)> {
    let fields = text.strip_prefix("<:").or_else(|| text.strip_prefix("<a:"))?;
    let (name, id) = fields.strip_suffix('>')?.split_once(':')?;
    if !(2..=32).contains(&name.len()) || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || !(17..=20).contains(&id.len()) || id.starts_with('0') || !id.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some((name, id.parse().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consumes_exactly_one_valid_emoji() {
        assert_eq!(parse("<a:cat_1:123456789012345678>"), Some(("cat_1", 123456789012345678)));
        assert_eq!(parse("<:Cat:18446744073709551615>"), Some(("Cat", u64::MAX)));
        for invalid in [
            "<:cat:18446744073709551616>", "<:cat:023456789012345678>", "<:x:123456789012345678>",
            "<@123456789012345678>", "<:cat:123456789012345678>extra", "<:hi:@everyone>",
            "<:hello world:123456789012345678>", "<a:cat:123456789012345678>\n", "<:cat:123>",
            "<:cat:123456789012345678><:dog:123456789012345679>",
        ] {
            assert_eq!(parse(invalid), None);
        }
    }
}
