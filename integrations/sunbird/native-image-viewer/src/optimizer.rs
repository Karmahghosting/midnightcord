/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::{
    ffi::c_void,
    io::{self, Cursor, Write},
    mem::MaybeUninit,
    sync::atomic::{AtomicBool, Ordering},
};

use image::{DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Limits};
use image::codecs::{jpeg::JpegEncoder, png::PngEncoder};
use libwebp_sys::{
    WEBP_ENCODER_ABI_VERSION, WebPConfig, WebPConfigInitInternal, WebPEncode, WebPPicture,
    WebPPictureFree, WebPPictureImportRGBA, WebPPictureInitInternal, WebPPreset, WebPValidateConfig,
};

use crate::{MAX_IMAGE_PIXELS, PixelSize, request::{jpeg_size, png_size}};

pub(super) const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_SOURCE_EDGE: u32 = 16_384;
const MAX_DESTINATION_EDGE: u32 = 4096;
const MAX_DECODE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_WEBP_CHUNKS: usize = 8192;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Format { Png, Jpeg, Webp }

impl Format {
    pub(super) const fn name(self) -> &'static str {
        match self { Self::Png => "png", Self::Jpeg => "jpeg", Self::Webp => "webp" }
    }

    fn image_format(self) -> ImageFormat {
        match self { Self::Png => ImageFormat::Png, Self::Jpeg => ImageFormat::Jpeg, Self::Webp => ImageFormat::WebP }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Options {
    pub(super) maximum: u32,
    pub(super) format: Format,
    pub(super) quality: u8,
    pub(super) white_background: bool,
}

impl Options {
    pub(super) fn valid(self) -> bool {
        (64..=MAX_DESTINATION_EDGE).contains(&self.maximum) && (10..=100).contains(&self.quality)
    }
}

pub(super) struct Encoded {
    pub(super) bytes: Vec<u8>,
    pub(super) original: PixelSize,
    pub(super) output: PixelSize,
    pub(super) format: Format,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Error { Input, Output, Size, Cancelled }

fn webp_size(bytes: &[u8]) -> Option<PixelSize> {
    let declared = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?) as usize;
    if declared.checked_add(8)? != bytes.len() || bytes.get(8..12)? != b"WEBP" { return None; }
    let mut rest = bytes.get(12..)?;
    let mut canvas = None;
    let mut frame = None;
    for index in 0..MAX_WEBP_CHUNKS {
        if rest.is_empty() { break; }
        let name = rest.get(..4)?;
        let len = u32::from_le_bytes(rest.get(4..8)?.try_into().ok()?) as usize;
        let end = 8usize.checked_add(len)?;
        let data = rest.get(8..end)?;
        rest = rest.get(end.checked_add(len % 2)?..)?;
        match name {
            b"VP8X" if index == 0 && data.len() == 10 && data[0] & 2 == 0 => {
                let edge = |offset| 1 + u32::from_le_bytes([data[offset], data[offset + 1], data[offset + 2], 0]);
                canvas = Some(PixelSize { width: edge(4), height: edge(7) });
            }
            b"VP8X" | b"ANIM" | b"ANMF" => return None,
            b"VP8 " if frame.is_none() && data.len() >= 10 && data[0] & 1 == 0 && data[3..6] == [0x9d, 1, 0x2a] => {
                let edge = |offset| u32::from(u16::from_le_bytes([data[offset], data[offset + 1]]) & 0x3fff);
                frame = Some(PixelSize { width: edge(6), height: edge(8) });
            }
            b"VP8L" if frame.is_none() && data.len() >= 5 && data[0] == 0x2f && data[4] >> 5 == 0 => {
                let packed = u32::from_le_bytes(data[1..5].try_into().ok()?);
                frame = Some(PixelSize { width: (packed & 0x3fff) + 1, height: ((packed >> 14) & 0x3fff) + 1 });
            }
            b"VP8 " | b"VP8L" => return None,
            _ => {}
        }
    }
    let frame = frame?;
    (rest.is_empty() && canvas.is_none_or(|canvas| canvas == frame)).then_some(frame)
}

pub(super) fn inspect(bytes: &[u8]) -> Result<(Format, PixelSize), Error> {
    if bytes.len() > MAX_BYTES { return Err(Error::Size); }
    let (format, size) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        (Format::Png, png_size(bytes))
    } else if bytes.starts_with(b"\xff\xd8") && bytes.ends_with(b"\xff\xd9") {
        (Format::Jpeg, jpeg_size(bytes))
    } else if bytes.starts_with(b"RIFF") {
        (Format::Webp, webp_size(bytes))
    } else {
        return Err(Error::Input);
    };
    let size = size.ok_or(Error::Input)?;
    if !size.within(MAX_SOURCE_EDGE) || size.area() > MAX_IMAGE_PIXELS { return Err(Error::Size); }
    Ok((format, size))
}

fn planned_size(input: PixelSize, maximum: u32) -> PixelSize {
    let edge = input.width.max(input.height);
    if edge <= maximum { return input; }
    let scale = |x: u32| ((x * maximum + edge / 2) / edge).max(1);
    PixelSize { width: scale(input.width), height: scale(input.height) }
}

fn check(cancelled: &AtomicBool) -> Result<(), Error> {
    if cancelled.load(Ordering::Acquire) { Err(Error::Cancelled) } else { Ok(()) }
}

fn area_sample(data: &[u8], from: PixelSize, to: PixelSize, cancelled: &AtomicBool) -> Result<Vec<u8>, Error> {
    let mut result = Vec::new();
    result.try_reserve_exact(to.area() as usize * 4).map_err(|_| Error::Size)?;
    let total = from.area();
    // Sample the area of each output pixel without an intermediate floating-point
    // image. Weight RGB by opacity so transparent source pixels do not tint edges.
    for y in 0..to.height {
        check(cancelled)?;
        let (top, bottom) = (y * from.height, (y + 1) * from.height);
        for x in 0..to.width {
            let (left, right) = (x * from.width, (x + 1) * from.width);
            let mut channels = [0u64; 3];
            let mut opacity = 0u64;
            for sy in top / to.height..bottom.div_ceil(to.height) {
                let height = bottom.min((sy + 1) * to.height) - top.max(sy * to.height);
                for sx in left / to.width..right.div_ceil(to.width) {
                    let width = right.min((sx + 1) * to.width) - left.max(sx * to.width);
                    let offset = (sy * from.width + sx) as usize * 4;
                    let alpha = u64::from(height * width) * u64::from(data[offset + 3]);
                    opacity += alpha;
                    for (value, &component) in channels.iter_mut().zip(&data[offset..offset + 3]) {
                        *value += alpha * u64::from(component);
                    }
                }
            }
            if opacity == 0 {
                result.extend_from_slice(&[0; 4]);
            } else {
                result.extend(channels.map(|value| ((value + opacity / 2) / opacity) as u8));
                result.push(((opacity + total / 2) / total) as u8);
            }
        }
    }
    Ok(result)
}

fn jpeg_pixels(rgba: &[u8], white: bool, cancelled: &AtomicBool) -> Result<Vec<u8>, Error> {
    let mut result = Vec::new();
    result.try_reserve_exact(rgba.len() / 4 * 3).map_err(|_| Error::Size)?;
    let background = if white { 255 } else { 0 };
    for portion in rgba.chunks(64 * 1024) {
        check(cancelled)?;
        for pixel in portion.chunks_exact(4) {
            let alpha = u16::from(pixel[3]);
            result.extend(pixel[..3].iter().map(|&component| {
                ((u16::from(component) * alpha + background * (255 - alpha) + 127) / 255) as u8
            }));
        }
    }
    Ok(result)
}

struct Budget<'a> {
    bytes: Vec<u8>,
    cancelled: &'a AtomicBool,
    too_large: bool,
}

impl Write for Budget<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.cancelled.load(Ordering::Acquire) { return Err(io::Error::other("cancelled")); }
        let Some(next) = self.bytes.len().checked_add(data.len()).filter(|&next| next <= MAX_BYTES) else {
            self.too_large = true;
            return Err(io::Error::other("output size"));
        };
        if next > self.bytes.capacity() {
            let capacity = next.max(self.bytes.capacity().saturating_mul(2)).min(MAX_BYTES);
            self.bytes.try_reserve_exact(capacity - self.bytes.len()).map_err(io::Error::other)?;
        }
        self.bytes.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> { Ok(()) }
}

struct WebpPicture(WebPPicture);

impl Drop for WebpPicture {
    fn drop(&mut self) {
        // SAFETY: Initialization succeeded, and this value uniquely owns the picture.
        unsafe { WebPPictureFree(&raw mut self.0) };
    }
}

unsafe extern "C" fn write_webp(data: *const u8, len: usize, picture: *const WebPPicture) -> i32 {
    if len == 0 { return 1; }
    if data.is_null() || picture.is_null() { return 0; }
    // SAFETY: libwebp passes a readable output chunk and the picture held by
    // encode_webp. The writer is called serially during encoding.
    unsafe {
        let Some(output) = (*picture).custom_ptr.cast::<Budget<'_>>().as_mut() else { return 0; };
        if len > MAX_BYTES {
            output.too_large = true;
            return 0;
        }
        i32::from(output.write_all(std::slice::from_raw_parts(data, len)).is_ok())
    }
}

unsafe extern "C" fn webp_progress(_: i32, picture: *const WebPPicture) -> i32 {
    if picture.is_null() { return 0; }
    // SAFETY: The caller stores the live cancellation flag in user_data until WebPEncode returns.
    unsafe {
        i32::from((*picture).user_data.cast::<AtomicBool>().as_ref()
            .is_some_and(|cancelled| !cancelled.load(Ordering::Acquire)))
    }
}

fn encode_webp(pixels: &[u8], size: PixelSize, quality: u8, output: &mut Budget<'_>) -> bool {
    let mut config = MaybeUninit::<WebPConfig>::uninit();
    let mut picture = MaybeUninit::<WebPPicture>::uninit();
    // SAFETY: The respective init functions fully initialize the out-pointers
    // on success. A single thread runs the bounded writer and progress callbacks.
    unsafe {
        if WebPConfigInitInternal(config.as_mut_ptr(), WebPPreset::WEBP_PRESET_DEFAULT, f32::from(quality),
            WEBP_ENCODER_ABI_VERSION as i32) == 0
            || WebPPictureInitInternal(picture.as_mut_ptr(), WEBP_ENCODER_ABI_VERSION as i32) == 0
        {
            return false;
        }
        let mut config = config.assume_init();
        config.method = 3;
        config.thread_level = 0;
        config.low_memory = 1;
        let mut picture = WebpPicture(picture.assume_init());
        picture.0.width = size.width as i32;
        picture.0.height = size.height as i32;
        picture.0.writer = Some(write_webp);
        picture.0.progress_hook = Some(webp_progress);
        picture.0.user_data = (output.cancelled as *const AtomicBool).cast_mut().cast::<c_void>();
        picture.0.custom_ptr = (output as *mut Budget<'_>).cast::<c_void>();
        WebPValidateConfig(&raw const config) != 0
            && WebPPictureImportRGBA(&raw mut picture.0, pixels.as_ptr(), picture.0.width * 4) != 0
            && WebPEncode(&raw const config, &raw mut picture.0) != 0
    }
}

pub(super) fn encode(bytes: Vec<u8>, options: Options, cancelled: &AtomicBool) -> Result<Encoded, Error> {
    check(cancelled)?;
    if !options.valid() { return Err(Error::Input); }
    let (kind, declared) = inspect(&bytes)?;
    let mut reader = ImageReader::with_format(Cursor::new(&bytes), kind.image_format());
    let mut limits = Limits::default();
    limits.max_image_width = Some(declared.width);
    limits.max_image_height = Some(declared.height);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|_| Error::Input)?;
    if decoder.dimensions() != (declared.width, declared.height) || decoder.total_bytes() > MAX_DECODE_BYTES {
        return Err(Error::Size);
    }
    let orientation = decoder.orientation().map_err(|_| Error::Input)?;
    let decoded = DynamicImage::from_decoder(decoder).map_err(|_| Error::Input)?;
    drop(bytes);
    check(cancelled)?;
    let mut oriented = DynamicImage::ImageRgba8(decoded.into_rgba8());
    oriented.apply_orientation(orientation);
    let original = PixelSize { width: oriented.width(), height: oriented.height() };
    let output = planned_size(original, options.maximum);
    let data = oriented.into_rgba8().into_raw();
    let data = if output == original { data } else { area_sample(&data, original, output, cancelled)? };
    check(cancelled)?;
    let mut result = Budget { bytes: Vec::new(), cancelled, too_large: false };
    let success = match options.format {
        Format::Png => PngEncoder::new(&mut result).write_image(&data, output.width, output.height, ExtendedColorType::Rgba8).is_ok(),
        Format::Jpeg => {
            let rgb = jpeg_pixels(&data, options.white_background, cancelled)?;
            JpegEncoder::new_with_quality(&mut result, options.quality)
                .encode(&rgb, output.width, output.height, ExtendedColorType::Rgb8).is_ok()
        }
        Format::Webp => encode_webp(&data, output, options.quality, &mut result),
    };
    check(cancelled)?;
    if result.too_large { return Err(Error::Size); }
    if !success || inspect(&result.bytes) != Ok((options.format, output)) { return Err(Error::Output); }
    Ok(Encoded { bytes: result.bytes, original, output, format: options.format })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn fixture(width: u32, height: u32, pixel: impl Fn(u32, u32) -> [u8; 4]) -> Vec<u8> {
        let rgba = (0..height).flat_map(|y| {
            let pixel = &pixel;
            (0..width).flat_map(move |x| pixel(x, y))
        }).collect::<Vec<_>>();
        let mut bytes = Vec::new();
        PngEncoder::new(&mut bytes).write_image(&rgba, width, height, ExtendedColorType::Rgba8).unwrap();
        bytes
    }

    fn options(format: Format, quality: u8, white_background: bool) -> Options {
        Options { maximum: 64, format, quality, white_background }
    }

    #[test]
    fn encodes_all_three_formats_with_resize_and_preserves_or_flattens_alpha() {
        let original = fixture(128, 16, |x, _| if x < 64 { [4, 20, 230, 0] } else { [210, 100, 54, 255] });
        for format in [Format::Png, Format::Jpeg, Format::Webp] {
            let result = encode(original.clone(), options(format, 85, true), &AtomicBool::new(false)).unwrap();
            assert_eq!(result.original, PixelSize { width: 128, height: 16 });
            assert_eq!(result.output, PixelSize { width: 64, height: 8 });
            assert_eq!(inspect(&result.bytes), Ok((format, result.output)));
            let rgba = image::load_from_memory(&result.bytes).unwrap().to_rgba8();
            if format == Format::Jpeg {
                assert!(rgba.get_pixel(0, 0).0.into_iter().all(|color| color >= 250));
            } else {
                assert_eq!(rgba.get_pixel(0, 0).0[3], 0);
                assert_eq!(rgba.get_pixel(63, 0).0[3], 255);
            }
        }
        let black = encode(original, options(Format::Jpeg, 85, false), &AtomicBool::new(false)).unwrap();
        assert_eq!(image::load_from_memory(&black.bytes).unwrap().to_rgb8().get_pixel(0, 0).0, [0; 3]);
    }

    #[test]
    fn webp_and_jpeg_quality_change_the_actual_lossy_output() {
        let bytes = fixture(64, 64, |x, y| {
            let noise = (x.wrapping_mul(3_757) ^ y.wrapping_mul(112_867)).wrapping_mul(13_711) as u16;
            [noise as u8, (noise >> 8) as u8, (noise >> 3) as u8, 255]
        });
        for format in [Format::Jpeg, Format::Webp] {
            let low = encode(bytes.clone(), options(format, 10, true), &AtomicBool::new(false)).unwrap();
            let high = encode(bytes.clone(), options(format, 95, true), &AtomicBool::new(false)).unwrap();
            assert!(high.bytes.len() > low.bytes.len(), "{format:?}");
            assert_ne!(high.bytes, low.bytes);
        }
    }

    #[test]
    fn applies_exif_orientation_before_encoding_a_fresh_copy() {
        let png = fixture(16, 8, |_, _| [240, 150, 70, 255]);
        let jpeg = encode(png, options(Format::Jpeg, 95, true), &AtomicBool::new(false)).unwrap().bytes;
        let exif = b"Exif\0\0II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
        let mut tagged = jpeg[..2].to_vec();
        tagged.extend_from_slice(&[0xff, 0xe1]);
        tagged.extend_from_slice(&((exif.len() + 2) as u16).to_be_bytes());
        tagged.extend_from_slice(exif);
        tagged.extend_from_slice(&jpeg[2..]);
        let rotated = encode(tagged, options(Format::Jpeg, 95, true), &AtomicBool::new(false)).unwrap();
        assert_eq!(rotated.original, PixelSize { width: 8, height: 16 });
        assert_eq!(rotated.output, rotated.original);
        assert!(!rotated.bytes.windows(6).any(|window| window == b"Exif\0\0"));
    }

    #[test]
    fn rejects_animation_corruption_and_oversized_sources_before_decode() {
        let bytes = fixture(1, 1, |_, _| [3, 5, 7, 255]);
        let mut animated_png = bytes.clone();
        animated_png[37..41].copy_from_slice(b"acTL");
        assert_eq!(inspect(&animated_png), Err(Error::Input));
        let mut large = bytes.clone();
        large[16..20].copy_from_slice(&16_385u32.to_be_bytes());
        assert_eq!(inspect(&large), Err(Error::Size));
        let mut corrupt = bytes.clone();
        corrupt[29] ^= 0x80;
        assert!(matches!(encode(corrupt, options(Format::Png, 85, true), &AtomicBool::new(false)), Err(Error::Input)));
        let mut webp = encode(bytes.clone(), options(Format::Webp, 85, true), &AtomicBool::new(false)).unwrap().bytes;
        webp.extend_from_slice(b"ANIM\0\0\0\0");
        let length = (webp.len() - 8) as u32;
        webp[4..8].copy_from_slice(&length.to_le_bytes());
        assert_eq!(inspect(&webp), Err(Error::Input));
        assert_eq!(inspect(&vec![0; MAX_BYTES + 1]), Err(Error::Size));
        assert!(matches!(encode(bytes, options(Format::Png, 85, true), &AtomicBool::new(true)), Err(Error::Cancelled)));
        let stopped = AtomicBool::new(false);
        let mut writer = Budget { bytes: vec![0; MAX_BYTES], cancelled: &stopped, too_large: false };
        assert!(writer.write_all(&[1]).is_err());
        assert!(writer.too_large);
    }
}
