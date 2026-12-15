/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeMap;
use std::ops::Range;

struct Marker {
    start: usize,
    end: usize,
    line_end: usize,
    closes_fence: bool,
}

impl Marker {
    fn width(&self) -> usize {
        self.end - self.start
    }
}

fn markers(text: &str) -> Vec<Marker> {
    let mut markers = Vec::new();
    let mut at = 0;
    let mut line_start = 0;
    let mut line_end = text.find('\n').unwrap_or(text.len());
    while let Some(head) = text[at..].chars().next() {
        let tail = &text[at..];
        if head == '\\' {
            at += 1 + tail[1..].chars().next().map_or(0, char::len_utf8);
            continue;
        }
        if head != '\x60' {
            at += head.len_utf8();
            continue;
        }
        while at > line_end {
            line_start = line_end + 1;
            line_end = line_start + text[line_start..].find('\n').unwrap_or(text.len() - line_start);
        }
        let end = at + tail.bytes().take_while(|&byte| byte == b'\x60').count();
        let closes_fence = end - at >= 3
            && text[line_start..at].bytes().all(|byte| matches!(byte, b' ' | b'\t'))
            && text[end..line_end].bytes().all(|byte| matches!(byte, b' ' | b'\t' | b'\r'));
        markers.push(Marker { start: at, end, line_end, closes_fence });
        at = end;
    }
    markers
}

pub(crate) fn spans(text: &str) -> Vec<Range<usize>> {
    if !text.contains('\x60') { return Vec::new(); }
    let markers = markers(text);
    let mut next_marker = BTreeMap::<usize, usize>::new();
    let mut next_closing_line = BTreeMap::<usize, usize>::new();
    let mut closings = vec![None; markers.len()];
    for (index, marker) in markers.iter().enumerate().rev() {
        let width = marker.width();
        let next = next_marker.insert(width, index);
        closings[index] = if width < 3 || next.is_some_and(|next| markers[next].start < marker.line_end) {
            next
        } else {
            next_closing_line.get(&width).copied()
        };
        if marker.closes_fence { next_closing_line.insert(width, index); }
    }

    let mut protected = Vec::new();
    let mut index = 0;
    while let Some(opening) = markers.get(index) {
        if let Some(closing) = closings[index] {
            protected.push(opening.start..markers[closing].end);
            index = closing + 1;
        } else if opening.width() >= 3 {
            protected.push(opening.start..text.len());
            break;
        } else {
            index += 1;
        }
    }
    protected
}
