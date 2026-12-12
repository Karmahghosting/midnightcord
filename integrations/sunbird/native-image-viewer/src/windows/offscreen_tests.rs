/* SPDX-License-Identifier: GPL-3.0-or-later */

use super::*;
use crate::{PixelSize, Point, Settings};
use windows_sys::Win32::Graphics::GdiPlus::{
    GdipBitmapGetPixel, GdipBitmapSetPixel, GdipCreateBitmapFromScan0, GdipDeleteGraphics,
    GdipDisposeImage, GdipGetImageGraphicsContext, GdipGraphicsClear, GdiplusShutdown,
    GdiplusStartup, GdiplusStartupInput, GpBitmap,
};

const WIDTH: i32 = 100;
const HEIGHT: i32 = 100;
const ARGB_32_BPP: i32 = 0x0026_200a;
const RED: u32 = 0xffff_0000;
const BLUE: u32 = 0xff00_00ff;
const GREEN: u32 = 0xff00_ff00;

struct GdiPlus(usize);

impl GdiPlus {
    fn start() -> Self {
        let options = GdiplusStartupInput {
            GdiplusVersion: 1,
            SuppressExternalCodecs: 1,
            ..Default::default()
        };
        let mut token = 0;
        // SAFETY: Startup writes to the initialized token and owns its background thread.
        status(unsafe { GdiplusStartup(&mut token, &options, ptr::null_mut()) }).unwrap();
        Self(token)
    }
}

impl Drop for GdiPlus {
    fn drop(&mut self) {
        // SAFETY: All GDI+ objects in the test are dropped before this token.
        unsafe { GdiplusShutdown(self.0) };
    }
}

struct Bitmap(NonNull<GpBitmap>);

impl Bitmap {
    fn new() -> Self {
        let mut bitmap = ptr::null_mut();
        // SAFETY: A null scan buffer asks GDI+ to allocate its own owned bitmap.
        status(unsafe {
            GdipCreateBitmapFromScan0(WIDTH, HEIGHT, 0, ARGB_32_BPP, ptr::null(), &mut bitmap)
        }).unwrap();
        Self(NonNull::new(bitmap).unwrap())
    }

    fn image(&self) -> NonNull<GpImage> {
        self.0.cast()
    }

    fn fill(&self, color: u32) {
        let graphics = self.graphics();
        // SAFETY: This bitmap has no concurrent graphics context.
        status(unsafe { GdipGraphicsClear(graphics.handle.as_ptr(), color) }).unwrap();
    }

    fn set(&self, x: i32, y: i32, color: u32) {
        // SAFETY: This bitmap has no concurrent graphics context.
        status(unsafe { GdipBitmapSetPixel(self.0.as_ptr(), x, y, color) }).unwrap();
    }

    fn get(&self, x: i32, y: i32) -> u32 {
        let mut color = 0;
        // SAFETY: This bitmap has no concurrent graphics context.
        status(unsafe { GdipBitmapGetPixel(self.0.as_ptr(), x, y, &mut color) }).unwrap();
        color
    }

    fn graphics(&self) -> Graphics<'_> {
        let mut graphics = ptr::null_mut();
        // SAFETY: This creates a graphics context for an in-memory bitmap only.
        status(unsafe { GdipGetImageGraphicsContext(self.image().as_ptr(), &mut graphics) }).unwrap();
        Graphics { handle: NonNull::new(graphics).unwrap(), _bitmap: self }
    }
}

impl Drop for Bitmap {
    fn drop(&mut self) {
        // SAFETY: This image is owned and any associated graphics has gone out of scope.
        unsafe { GdipDisposeImage(self.image().as_ptr()) };
    }
}

struct Graphics<'a> {
    handle: NonNull<GpGraphics>,
    _bitmap: &'a Bitmap,
}

impl Drop for Graphics<'_> {
    fn drop(&mut self) {
        // SAFETY: This context is owned and its bitmap remains borrowed through this drop.
        unsafe { GdipDeleteGraphics(self.handle.as_ptr()) };
    }
}

#[test]
fn renders_the_real_crop_with_a_circular_or_square_clip_in_memory() {
    let _gdi = GdiPlus::start();
    let source = Bitmap::new();
    source.fill(BLUE);
    for y in 0..HEIGHT {
        for x in 60..70 {
            source.set(x, y, RED);
        }
    }

    let target = Bitmap::new();
    let size = PixelSize { width: WIDTH as u32, height: HEIGHT as u32 };
    let cursor = Point { x: 50.0, y: 50.0 };
    for (shape, corner) in [(LensShape::Circle, BLUE), (LensShape::Square, RED)] {
        let settings = Settings { shape, sampling: Sampling::NearestNeighbor, ..Settings::default() };
        let mut viewer = Viewer::new(size, size, settings).unwrap();
        assert!(viewer.press_pointer(cursor));
        {
            let graphics = target.graphics();
            // SAFETY: The graphics borrow a distinct in-memory target. The source matches the viewer.
            unsafe { paint(graphics.handle, source.image(), &viewer) }.unwrap();
        }
        assert_eq!(target.get(75, 50), RED, "the lens magnifies the source stripe");
        assert_eq!(target.get(85, 95), corner, "the lens applies its actual mask");

        viewer.revoke();
        target.fill(GREEN);
        {
            let graphics = target.graphics();
            // SAFETY: Both bitmaps are live. The revoked viewer makes no GDI+ draw calls.
            unsafe { paint(graphics.handle, source.image(), &viewer) }.unwrap();
        }
        assert_eq!(target.get(75, 50), GREEN);
    }
}
