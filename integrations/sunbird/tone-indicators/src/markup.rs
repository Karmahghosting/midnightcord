/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::ops::Range;

const MAX_LINK_PART: usize = 2_048;

fn balanced(text: &str, at: usize, open: u8, close: u8) -> Option<usize> {
    let mut depth = 1;
    let mut escaped = false;
    for (offset, byte) in text.as_bytes()[at + 1..].iter().copied().take(MAX_LINK_PART).enumerate() {
        if matches!(byte, b'\r' | b'\n') { return None; }
        if escaped {
            escaped = false;
        } else if byte == b'\\' {
            escaped = true;
        } else if byte == open {
            depth += 1;
        } else if byte == close {
            depth -= 1;
            if depth == 0 { return Some(at + offset + 2); }
        }
    }
    None
}

fn markdown_link(text: &str, start: usize) -> Option<usize> {
    let end_of_label = balanced(text, start, b'[', b']')?;
    let tail = &text[end_of_label..];
    let destination = tail.trim_start_matches([' ', '\t']);
    destination.starts_with('(').then(|| end_of_label + tail.len() - destination.len())
        .and_then(|at| balanced(text, at, b'(', b')'))
}

fn angle(text: &str, at: usize) -> Option<usize> {
    for (offset, byte) in text.as_bytes()[at + 1..].iter().copied().take(MAX_LINK_PART).enumerate() {
        match byte {
            b'>' => return Some(at + offset + 2),
            b'<' | b'\r' | b'\n' => return None,
            _ => {}
        }
    }
    None
}

fn spoiler_end(text: &str, start: usize) -> usize {
    let mut search = start;
    while let Some(index) = text[search..].find("||") {
        let marker = search + index;
        let escapes = text.as_bytes()[start..marker].iter().rev().take_while(|&&byte| byte == b'\\').count();
        if escapes % 2 == 0 { return marker + 2; }
        search = marker + 1;
    }
    text.len()
}

fn run_length(text: &str) -> usize {
    text.bytes().take_while(|&byte| byte == b'\x60').count()
}

fn code_end(text: &str, start: usize, width: usize) -> Option<usize> {
    let first_line_end = text[start..].find('\n').map_or(text.len(), |index| start + index);
    let mut search = start;
    while let Some(index) = text[search..].find('\x60') {
        let marker = search + index;
        let run = run_length(&text[marker..]);
        let end = marker + run;
        if marker <= first_line_end && run == width {
            return Some(end);
        }
        if width < 3 && marker > first_line_end { return None; }
        if width >= 3 && marker > first_line_end && run >= width {
            let beginning = text[..marker].rfind('\n').map_or(start, |newline| newline + 1);
            if text[beginning..marker].bytes().all(|byte| matches!(byte, b' ' | b'\t')) {
                return Some(end);
            }
        }
        search = end;
    }
    (width >= 3).then_some(text.len())
}

fn is_url(tail: &str) -> bool {
    if [b"www.".as_slice(), b"discord.gg/", b"discord.com/"].into_iter().any(|prefix| {
        tail.as_bytes().get(..prefix.len()).is_some_and(|start| start.eq_ignore_ascii_case(prefix))
    }) {
        return true;
    }
    let scheme = tail.bytes().take(22).take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'.' | b'-')).count();
    tail.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && (1..=21).contains(&scheme) && tail[scheme..].starts_with("://")
}

pub(crate) fn protected_ranges(text: &str) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    let mut at = 0;
    while let Some(head) = text[at..].chars().next() {
        let tail = &text[at..];
        let end = match head {
            '\\' => {
                at += 1 + tail[1..].chars().next().map_or(0, char::len_utf8);
                continue;
            }
            '\x60' => {
                let width = run_length(tail);
                if let Some(end) = code_end(text, at + width, width) {
                    Some(end)
                } else {
                    at += width;
                    continue;
                }
            }
            '|' if tail.starts_with("||") => Some(spoiler_end(text, at + 2)),
            '[' => markdown_link(text, at),
            '<' => angle(text, at),
            head if head.is_ascii_alphabetic()
                && text[..at].chars().next_back().is_none_or(char::is_whitespace) && is_url(tail) =>
            {
                Some(at + tail.find(char::is_whitespace).unwrap_or(tail.len()))
            }
            _ => None,
        };
        if let Some(end) = end {
            ranges.push(at..end);
            at = end;
        } else {
            at += head.len_utf8();
        }
    }
    ranges
}
