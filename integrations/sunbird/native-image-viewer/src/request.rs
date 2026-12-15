/* SPDX-License-Identifier: GPL-3.0-or-later */

use base64::{Engine as _, engine::general_purpose::STANDARD};

use crate::{LensShape, MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS, PixelSize, Sampling, Settings};
use crate::animation::gif_size;

const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_HEADER: usize = 96;
pub(super) const MAX_REQUEST: usize = MAX_HEADER + 1 + MAX_BYTES.div_ceil(3) * 4;
const MAX_SEGMENTS: usize = 8_192;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

pub(super) struct Request {
    pub image: Vec<u8>,
    pub size: PixelSize,
    pub settings: Settings,
}

fn number(value: &str, min: f64, max: f64) -> Option<f64> {
    let n: f64 = value.parse().ok()?;
    (min..=max).contains(&n).then_some(n)
}

pub(super) fn parse(bytes: &[u8]) -> Option<Request> {
    if bytes.len() > MAX_REQUEST {
        return None;
    }
    let end = bytes.iter().take(MAX_HEADER + 1).position(|&b| b == b'\n')?;
    let header = std::str::from_utf8(&bytes[..end]).ok()?;
    let mut fields = header.split(' ');
    if fields.next()? != "IZ1" {
        return None;
    }
    let zoom = number(fields.next()?, 1.0, 50.0)?;
    let diameter = number(fields.next()?, 50.0, 1_000.0)?;
    let speed = number(fields.next()?, 0.1, 5.0)?;
    let flags: u8 = fields.next()?.parse().ok()?;
    if flags > 15 || fields.next().is_some() {
        return None;
    }
    let image = STANDARD.decode(&bytes[end + 1..]).ok()?;
    let size = inspect(&image)?;
    let settings = Settings {
        zoom,
        diameter,
        speed,
        invert_wheel: flags & 1 != 0,
        save_zoom_values: flags & 2 != 0,
        shape: if flags & 4 == 0 { LensShape::Circle } else { LensShape::Square },
        sampling: if flags & 8 == 0 { Sampling::Smooth } else { Sampling::NearestNeighbor },
    };
    Some(Request { image, size, settings })
}

pub(super) fn inspect(bytes: &[u8]) -> Option<PixelSize> {
    if bytes.len() > MAX_BYTES {
        return None;
    }
    let size = if bytes.starts_with(PNG_SIGNATURE) {
        png_size(bytes)?
    } else if bytes.starts_with(b"\xff\xd8") && bytes.ends_with(b"\xff\xd9") {
        jpeg_size(bytes)?
    } else {
        gif_size(bytes)?
    };
    (size.within(MAX_IMAGE_EDGE) && size.area() <= MAX_IMAGE_PIXELS).then_some(size)
}

pub(super) fn png_size(bytes: &[u8]) -> Option<PixelSize> {
    let mut rest = bytes.get(PNG_SIGNATURE.len()..)?;
    let mut size = None;
    let mut has_data = false;
    for index in 0..MAX_SEGMENTS {
        let length = u32::from_be_bytes(rest.get(..4)?.try_into().ok()?) as usize;
        let name = rest.get(4..8)?;
        let payload = rest.get(8..8usize.checked_add(length)?)?;
        rest = rest.get(12usize.checked_add(length)?..)?;
        if index == 0 && name != b"IHDR" {
            return None;
        }
        match name {
            b"IHDR" if index == 0 && length == 13 => {
                size = Some(PixelSize {
                    width: u32::from_be_bytes(payload[..4].try_into().ok()?),
                    height: u32::from_be_bytes(payload[4..8].try_into().ok()?),
                });
            }
            b"IHDR" | b"acTL" | b"fcTL" | b"fdAT" => return None,
            b"IDAT" => has_data |= length != 0,
            b"IEND" if length == 0 && has_data && rest.is_empty() => return size,
            b"IEND" => return None,
            _ => {}
        }
    }
    None
}

pub(super) fn jpeg_size(bytes: &[u8]) -> Option<PixelSize> {
    let mut rest = bytes.get(2..bytes.len() - 2)?;
    let mut size = None;
    for _ in 0..MAX_SEGMENTS {
        let marker = rest.iter().position(|&byte| byte != 0xff)?;
        if marker == 0 {
            return None;
        }
        let code = rest[marker];
        rest = rest.get(marker + 1..)?;
        if code == 0 || code == 0xd8 || code == 0xd9 {
            return None;
        }
        let length = usize::from(u16::from_be_bytes(rest.get(..2)?.try_into().ok()?));
        let segment = rest.get(2..length)?;
        rest = rest.get(length..)?;
        match code {
            0xc0..=0xc2 if size.is_none() && segment.len() >= 6 => {
                size = Some(PixelSize {
                    height: u32::from(u16::from_be_bytes(segment[1..3].try_into().ok()?)),
                    width: u32::from(u16::from_be_bytes(segment[3..5].try_into().ok()?)),
                });
            }
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf => return None,
            0xe2 if segment.starts_with(b"MPF\0") => return None,
            0xda if !rest.is_empty() => return size,
            0xda => return None,
            _ => {}
        }
    }
    None
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=";
    pub(crate) const JPEG: &str = "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==";

    #[test]
    fn only_accepts_the_bounded_versioned_binary_envelope() {
        let request = parse(format!("IZ1 2.5 100 0.5 13\n{PNG}").as_bytes()).unwrap();
        assert_eq!(request.size, PixelSize { width: 1, height: 1 });
        assert_eq!(request.settings.zoom, 2.5);
        assert!(request.settings.invert_wheel);
        assert!(!request.settings.save_zoom_values);
        assert_eq!(request.settings.shape, LensShape::Square);
        assert_eq!(request.settings.sampling, Sampling::NearestNeighbor);
        for invalid in [
            format!("IZ2 2 100 0.5 3\n{PNG}"),
            format!("IZ1 NaN 100 0.5 3\n{PNG}"),
            format!("IZ1 51 100 0.5 3\n{PNG}"),
            format!("IZ1 2 100 0.5 16\n{PNG}"),
            format!("IZ1 2 100 0.5 3\n{PNG}\n"),
            "https://cdn.discordapp.com/image.png".into(),
            "IZ1 2 100 0.5 3\nC:\\Users\\image.png".into(),
        ] {
            assert!(parse(invalid.as_bytes()).is_none());
        }
        assert!(parse(&vec![b'A'; MAX_REQUEST + 1]).is_none());
    }

    #[test]
    fn checks_png_and_jpeg_without_asking_a_codec_to_open_an_unbounded_source() {
        let jpeg = STANDARD.decode(JPEG).unwrap();
        assert_eq!(inspect(&jpeg), Some(PixelSize { width: 1, height: 1 }));
        assert!(inspect(&jpeg[..jpeg.len() - 2]).is_none());
        let mut png = STANDARD.decode(PNG).unwrap();
        let mut animated = png.clone();
        animated[37..41].copy_from_slice(b"acTL");
        assert!(inspect(&animated).is_none());
        png[16..20].copy_from_slice(&8_193u32.to_be_bytes());
        assert!(inspect(&png).is_none());
        assert!(inspect(b"GIF89a\x01\x00\x01\x00").is_none());
    }
}
