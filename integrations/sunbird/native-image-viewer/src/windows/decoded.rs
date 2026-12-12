/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::{ptr, ptr::NonNull};

use windows_core::{IUnknown, Interface};
use windows_sys::Win32::{
    Graphics::GdiPlus::{
        FrameDimensionTime, GdipCreateBitmapFromStream, GdipDisposeImage, GdipGetImageHeight,
        GdipGetImageRawFormat, GdipGetImageWidth, GdipImageForceValidation, GdipImageGetFrameCount,
        GdipImageSelectActiveFrame, GdiplusShutdown, GdiplusStartup, GdiplusStartupInput, GpImage,
        ImageFormatGIF, ImageFormatJPEG, ImageFormatPNG,
    },
    UI::Shell::SHCreateMemStream,
};

use super::status;
use crate::{PixelSize, animation::{Animation, gif_size}, request::inspect};

pub(super) struct GdiPlus(usize);

impl GdiPlus {
    pub(super) fn start() -> Option<Self> {
        let options = GdiplusStartupInput {
            GdiplusVersion: 1,
            SuppressExternalCodecs: 1,
            ..Default::default()
        };
        let mut token = 0;
        // SAFETY: GDI+ writes an initialized token on success. Its worker is managed by the library.
        status(unsafe { GdiplusStartup(&mut token, &options, ptr::null_mut()) }).ok()?;
        Some(Self(token))
    }
}

impl Drop for GdiPlus {
    fn drop(&mut self) {
        // SAFETY: Image borrows this owner and so cannot outlive GDI+.
        unsafe { GdiplusShutdown(self.0) };
    }
}

pub(super) struct Image<'a> {
    pub(super) bitmap: NonNull<GpImage>,
    pub(super) animation: Option<Animation>,
    _gdi: &'a GdiPlus,
    _stream: IUnknown,
    bytes: Vec<u8>,
}

impl<'a> Image<'a> {
    pub(super) fn decode(gdi: &'a GdiPlus, bytes: Vec<u8>, expected: PixelSize, cancelled: impl Fn() -> bool) -> Option<Self> {
        if inspect(&bytes) != Some(expected) {
            return None;
        }
        let animation = if gif_size(&bytes).is_some() {
            Some(Animation::validate(&bytes, expected, &cancelled)?)
        } else {
            None
        };
        if cancelled() {
            return None;
        }
        let length = u32::try_from(bytes.len()).ok()?;
        // SAFETY: The bytes are initialized and will outlive the stream.
        let stream = NonNull::new(unsafe { SHCreateMemStream(bytes.as_ptr(), length) })?;
        // SAFETY: SHCreateMemStream returns an owned IStream. Adopt its IUnknown reference.
        let stream = unsafe { IUnknown::from_raw(stream.as_ptr()) };
        let mut bitmap = ptr::null_mut();
        // SAFETY: The stream stays alive with the bitmap and the caller initialized GDI+.
        status(unsafe { GdipCreateBitmapFromStream(stream.as_raw(), &mut bitmap) }).ok()?;
        let image = Self {
            bitmap: NonNull::new(bitmap)?.cast(),
            animation,
            _gdi: gdi,
            _stream: stream,
            bytes,
        };
        (image.matches(expected) && image.validate_frames(cancelled)).then_some(image)
    }

    fn matches(&self, expected: PixelSize) -> bool {
        let image = self.bitmap.as_ptr();
        let wanted = if self.animation.is_some() {
            ImageFormatGIF
        } else if self.bytes.starts_with(b"\x89PNG") {
            ImageFormatPNG
        } else {
            ImageFormatJPEG
        };
        let (mut width, mut height, mut format) = (0, 0, windows_sys::core::GUID::default());
        // SAFETY: The bitmap and its stream belong to the same GDI+ session.
        unsafe {
            status(GdipGetImageWidth(image, &mut width)).is_ok()
                && status(GdipGetImageHeight(image, &mut height)).is_ok()
                && expected == (PixelSize { width, height })
                && status(GdipGetImageRawFormat(image, &mut format)).is_ok()
                && format.data1 == wanted.data1 && format.data2 == wanted.data2
                && format.data3 == wanted.data3 && format.data4 == wanted.data4
                && status(GdipImageForceValidation(image)).is_ok()
        }
    }

    fn validate_frames(&self, cancelled: impl Fn() -> bool) -> bool {
        let Some(animation) = &self.animation else { return !cancelled() };
        let mut count = 0;
        // SAFETY: The worker owns this live bitmap. A GIF's frames use its time dimension.
        if unsafe { status(GdipImageGetFrameCount(self.bitmap.as_ptr(), &FrameDimensionTime, &mut count)) }.is_err()
            || count != animation.len()
        {
            return false;
        }
        (0..count).all(|frame| {
            !cancelled() && self.select_frame(frame)
                // SAFETY: Validate the active frame of the same owned GDI+ bitmap.
                && unsafe { status(GdipImageForceValidation(self.bitmap.as_ptr())) }.is_ok()
        }) && !cancelled() && self.select_frame(0)
    }

    pub(super) fn select_frame(&self, index: u32) -> bool {
        if self.animation.as_ref().is_none_or(|animation| index >= animation.len()) {
            return false;
        }
        // SAFETY: The worker selects only a validated frame of its own live GDI+ bitmap.
        unsafe { status(GdipImageSelectActiveFrame(self.bitmap.as_ptr(), &FrameDimensionTime, index)) }.is_ok()
    }
}

impl Drop for Image<'_> {
    fn drop(&mut self) {
        // SAFETY: This bitmap is owned and its stream and startup token are still alive.
        unsafe { GdipDisposeImage(self.bitmap.as_ptr()) };
    }
}

#[cfg(test)]
mod tests {
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    use super::*;
    use crate::request::tests::{JPEG, PNG};

    #[test]
    fn decodes_only_the_authorized_png_and_jpeg_bytes_into_an_owned_bitmap() {
        let gdi = GdiPlus::start().unwrap();
        let expected = PixelSize { width: 1, height: 1 };
        for encoded in [PNG, JPEG] {
            let bytes = STANDARD.decode(encoded).unwrap();
            let bitmap = Image::decode(&gdi, bytes.clone(), expected, || false).unwrap();
            assert!(bitmap.matches(expected));
            assert!(Image::decode(&gdi, bytes, PixelSize { width: 2, height: 1 }, || false).is_none());
        }
        assert!(Image::decode(&gdi, b"GIF89a".to_vec(), expected, || false).is_none());
    }

    #[test]
    fn refuses_a_corrupt_gif_frame_and_supports_a_single_frame_without_a_timer() {
        use crate::animation::tests::{damaged_frame, gif_fixture};

        let gdi = GdiPlus::start().unwrap();
        let size = PixelSize { width: 2, height: 1 };
        let mut bytes = gif_fixture((2, 1), &[12, 27], gif::Repeat::Infinite);
        damaged_frame(&mut bytes);
        assert!(Image::decode(&gdi, bytes, size, || false).is_none());

        let bytes = gif_fixture((2, 1), &[12], gif::Repeat::Infinite);
        let image = Image::decode(&gdi, bytes, size, || false).unwrap();
        assert_eq!(image.animation.as_ref().unwrap().position(5_000), (0, None));
    }
}
