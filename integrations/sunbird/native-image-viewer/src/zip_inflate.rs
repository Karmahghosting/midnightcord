/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::panic::{AssertUnwindSafe, catch_unwind};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use miniz_oxide::inflate::{
    TINFLStatus,
    core::{DecompressorOxide, decompress, inflate_flags::TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF},
};

const MAX_COMPRESSED: usize = 32 * 1024;
const MAX_OUTPUT: usize = 24 * 1024;
const MAX_HEADER: usize = b"ZIP1 24576\n".len();
pub(crate) const MAX_REQUEST: usize = MAX_HEADER + MAX_COMPRESSED.div_ceil(3) * 4;
pub(crate) const PREFIX: &[u8] = b"ZIP1 ";

fn inflate_exact(input: &[u8], output: &mut [u8]) -> bool {
    if input.is_empty() || input.len() > MAX_COMPRESSED || output.is_empty() || output.len() > MAX_OUTPUT {
        return false;
    }
    let mut decompressor = Box::<DecompressorOxide>::default();
    let result = catch_unwind(AssertUnwindSafe(|| {
        decompress(&mut decompressor, input, output, 0, TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF)
    }));
    // The raw decoder restores bytes read ahead of the final byte-aligned block.
    matches!(result, Ok((TINFLStatus::Done, consumed, produced)) if consumed == input.len() && produced == output.len())
}

pub(crate) fn reply(request: &[u8]) -> Option<Vec<u8>> {
    if request.len() > MAX_REQUEST { return None; }
    let separator = request.iter().take(MAX_HEADER).position(|&byte| byte == b'\n')?;
    let digits = request[..separator].strip_prefix(PREFIX)?;
    if !matches!(digits.first(), Some(b'1'..=b'9')) || !digits.iter().all(u8::is_ascii_digit) { return None; }
    let expected = std::str::from_utf8(digits).ok()?.parse::<usize>().ok()?;
    if expected > MAX_OUTPUT { return None; }

    let encoded = &request[separator + 1..];
    if encoded.len() < 4 || !encoded.len().is_multiple_of(4) { return None; }
    let padding = encoded.iter().rev().take(3).take_while(|&&byte| byte == b'=').count();
    let packed = encoded.len() / 4 * 3 - padding;
    if padding > 2 || !(1..=MAX_COMPRESSED).contains(&packed) { return None; }
    let mut input = vec![0; packed];
    let mut output = vec![0; expected];
    let valid = matches!(STANDARD.decode_slice(encoded, &mut input), Ok(length) if length == packed)
        && inflate_exact(&input, &mut output);
    input.fill(0);
    let response = if valid {
        let mut response = vec![0; PREFIX.len() + expected.div_ceil(3) * 4];
        response[..PREFIX.len()].copy_from_slice(PREFIX);
        if STANDARD.encode_slice(&output, &mut response[PREFIX.len()..]).is_ok() { Some(response) }
        else { response.fill(0); None }
    } else { None };
    output.fill(0);
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use miniz_oxide::deflate::compress_to_vec;

    #[test]
    fn decodes_a_complete_raw_deflate_stream_into_an_exact_bounded_buffer() {
        let expected = b"Du texte dans une archive.\n".repeat(400);
        for level in [0, 3, 9] {
            let input = compress_to_vec(&expected, level);
            let mut output = vec![0; expected.len()];
            assert!(inflate_exact(&input, &mut output));
            assert_eq!(output, expected);
            assert!(!inflate_exact(&input, &mut output[..expected.len() - 1]));
            assert!(!inflate_exact(&input, &mut vec![0; expected.len() + 1]));
            assert!(!inflate_exact(&input[..input.len() - 1], &mut output));
            assert!(!inflate_exact(&[input.as_slice(), &[0]].concat(), &mut output));
            assert!(!inflate_exact(&[input.as_slice(), input.as_slice()].concat(), &mut output));
        }
        let limit = vec![b'x'; MAX_OUTPUT];
        assert!(inflate_exact(&compress_to_vec(&limit, 3), &mut vec![0; MAX_OUTPUT]));
        assert!(!inflate_exact(&vec![0; MAX_COMPRESSED + 1], &mut [0]));
        assert!(!inflate_exact(&[0], &mut vec![0; MAX_OUTPUT + 1]));
    }

    #[test]
    fn native_wire_requires_bounded_canonical_base64_and_length() {
        let input = b"texte";
        let encoded = STANDARD.encode(compress_to_vec(input, 3));
        let request = format!("ZIP1 {}\n{encoded}", input.len());
        let response = reply(request.as_bytes()).unwrap();
        assert_eq!(STANDARD.decode(response.strip_prefix(PREFIX).unwrap()).unwrap(), input);
        for invalid in [
            format!("ZIP1 0\n{encoded}"), format!("ZIP1 05\n{encoded}"), format!("ZIP1 +5\n{encoded}"),
            format!("ZIP1 24577\n{encoded}"), format!("ZIP2 5\n{encoded}"), format!("ZIP1 6\n{encoded}"),
            "ZIP1 5\na===".to_owned(), "ZIP1 5\nAAAB~".to_owned(), format!("ZIP1 5\n{}", "A".repeat(MAX_REQUEST)),
        ] {
            assert!(reply(invalid.as_bytes()).is_none());
        }
    }
}
