/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::ops::Range;

use crate::code_spans;

const MAX_MESSAGE_LENGTH: usize = 32_000;
const TAB_WIDTH: usize = 4;
const LINE_BREAKS: [char; 4] = ['\n', '\r', '\u{2028}', '\u{2029}'];

fn body_range(code: &str) -> Option<Range<usize>> {
    let opening_width = code.bytes().take_while(|&byte| byte == b'\x60').count();
    let closing_width = code.bytes().rev().take_while(|&byte| byte == b'\x60').count();
    if opening_width < 3 || opening_width != closing_width {
        return None;
    }
    let body_start = code.find('\n')? + 1;
    let closing_start = code.len() - closing_width;
    let closing_line = code[..closing_start].rfind('\n')? + 1;
    let padding = code.get(closing_line..closing_start)?;
    if closing_line < body_start || !padding.bytes().all(|byte| matches!(byte, b' ' | b'\t')) {
        return None;
    }
    Some(body_start..closing_line)
}

fn indentation(line: &str) -> (usize, usize) {
    line.bytes().take_while(|&byte| matches!(byte, b' ' | b'\t'))
        .fold((0, 0), |(bytes, spaces), byte| {
            (bytes + 1, spaces + if byte == b'\t' { TAB_WIDTH } else { 1 })
        })
}

fn unindent(body: &str) -> Option<String> {
    let least = body.split_inclusive(LINE_BREAKS).filter_map(|line| {
        let (prefix, spaces) = indentation(line);
        line[prefix..].chars().next()
            // ECMAScript's \s includes the BOM and excludes NEXT LINE.
            .filter(|&ch| ch == '\u{85}' || (!ch.is_whitespace() && ch != '\u{feff}'))
            .map(|_| spaces)
    }).min().unwrap_or(0);
    if least == 0 && !body.contains('\t') { return None; }

    let mut rewritten = String::with_capacity(body.len());
    for line in body.split_inclusive(LINE_BREAKS) {
        let (prefix, spaces) = indentation(line);
        // Keep short runs on blank lines, matching the Classic formatter.
        let remaining = spaces.checked_sub(least).unwrap_or(spaces);
        rewritten.extend(std::iter::repeat_n(' ', remaining));
        let content = &line[prefix..];
        if content.contains('\t') {
            for ch in content.chars() {
                if ch == '\t' {
                    rewritten.extend(std::iter::repeat_n(' ', TAB_WIDTH));
                } else {
                    rewritten.push(ch);
                }
            }
        } else {
            rewritten.push_str(content);
        }
    }
    (rewritten != body).then_some(rewritten)
}

pub(crate) fn unindent_message(text: &str) -> Option<String> {
    if !text.contains("\x60\x60\x60") || text.len() > MAX_MESSAGE_LENGTH * 3 || text.encode_utf16().count() > MAX_MESSAGE_LENGTH {
        return None;
    }
    let mut output = String::new();
    let mut previous = 0;
    for region in code_spans::spans(text) {
        let Some(body) = body_range(&text[region.clone()]) else { continue; };
        let start = region.start + body.start;
        let end = region.start + body.end;
        let Some(body) = unindent(&text[start..end]) else { continue; };
        if output.is_empty() { output.reserve(text.len()); }
        output.push_str(&text[previous..start]);
        output.push_str(&body);
        previous = end;
    }
    if previous == 0 { return None; }
    output.push_str(&text[previous..]);
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::{MAX_MESSAGE_LENGTH, unindent_message};

    #[test]
    fn trims_common_indent_in_complete_fences_and_preserves_surrounding_text() {
        let input = "intro \t texte\n\x60\x60\x60rust\n    fn main() {\n        demo();\n    }\n\x60\x60\x60\nfin";
        let expected = "intro \t texte\n\x60\x60\x60rust\nfn main() {\n    demo();\n}\n\x60\x60\x60\nfin";
        assert_eq!(unindent_message(input).as_deref(), Some(expected));
    }

    #[test]
    fn preserves_crlf_and_fence_padding_and_expands_tabs_like_classic() {
        let input = "\x60\x60\x60\x60js\r\n\tconst a = '\x60\x60\x60';\r\n\t  log(a,\t2);\r\n  \x60\x60\x60\x60\r\n";
        let expected = "\x60\x60\x60\x60js\r\nconst a = '\x60\x60\x60';\r\n  log(a,    2);\r\n  \x60\x60\x60\x60\r\n";
        assert_eq!(unindent_message(input).as_deref(), Some(expected));
        let input = "\x60\x60\x60\n\u{00a0}level\n  \u{6587}\n \n\x60\x60\x60";
        let expected = "\x60\x60\x60\n\u{00a0}level\n\u{6587}\n \n\x60\x60\x60";
        assert_eq!(unindent_message(input).as_deref(), Some(expected));
    }

    #[test]
    fn changes_all_complete_blocks_while_preserving_inline_and_incomplete_code() {
        let input = concat!(
            "\x60\x60\x60 inline \x60\x60\x60\n",
            "\x60\x60\x60\n  first\n\x60\x60\x60\n",
            "\x60\x60\x60py\n    deuxième\n\x60\x60\x60\n",
            "\x60\x60\x60\n  incomplete"
        );
        let expected = concat!(
            "\x60\x60\x60 inline \x60\x60\x60\n",
            "\x60\x60\x60\nfirst\n\x60\x60\x60\n",
            "\x60\x60\x60py\ndeuxième\n\x60\x60\x60\n",
            "\x60\x60\x60\n  incomplete"
        );
        assert_eq!(unindent_message(input).as_deref(), Some(expected));
        for original in [
            "\x60\x60\x60\nno indentation\n  intended\n\x60\x60\x60",
            "\x60\x60\x60\n\x60\x60\x60",
            "\x60\x60\x60\n  still incomplete",
            "\\\x60\x60\x60 and literal",
            "notes \x60\x60 inline \x60\x60",
        ] {
            assert_eq!(unindent_message(original), None, "{original}");
        }
        let oversized = format!("\x60\x60\x60\n    x\n\x60\x60\x60{}", " ".repeat(MAX_MESSAGE_LENGTH));
        assert_eq!(unindent_message(&oversized), None);
    }

    #[test]
    fn matches_the_javascript_line_boundaries_and_stops_after_one_pass() {
        let input = "\x60\x60\x60\n  first\u{2028} second\u{2029}   third\r fourth\n\x60\x60\x60";
        let expected = "\x60\x60\x60\n first\u{2028}second\u{2029}  third\rfourth\n\x60\x60\x60";
        let first = unindent_message(input).unwrap();
        assert_eq!(first, expected);
        assert_eq!(unindent_message(&first), None);
        let next_line = "\x60\x60\x60\n\u{85}zero\n  leading spaces\n\x60\x60\x60";
        assert_eq!(unindent_message(next_line), None);
    }
}
