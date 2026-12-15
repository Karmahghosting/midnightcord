/* SPDX-License-Identifier: GPL-3.0-or-later */

//! Paint helpers for a window owned by the caller, or an in-memory bitmap.

use std::{ptr, ptr::NonNull};

use windows_sys::Win32::Graphics::GdiPlus::{
    CombineModeIntersect, FillModeAlternate, GdipAddPathEllipse, GdipCreatePath, GdipDeletePath,
    GdipDrawImageRectRect, GdipGetImageHeight, GdipGetImageWidth, GdipRestoreGraphics,
    GdipSaveGraphics, GdipSetClipPath, GdipSetClipRect, GdipSetInterpolationMode, GpGraphics,
    GpImage, InterpolationModeHighQualityBicubic, InterpolationModeNearestNeighbor, InvalidParameter,
    Ok as GDIP_OK, Status, UnitPixel,
};

use crate::{DrawImage, LensShape, Rect, Sampling, Viewer};

#[cfg(target_arch = "x86_64")]
mod abi;
#[cfg(target_arch = "x86_64")]
mod decoded;
#[cfg(target_arch = "x86_64")]
mod optimizer_abi;
#[cfg(target_arch = "x86_64")]
mod window;

fn status(code: Status) -> Result<(), Status> {
    if code == GDIP_OK { Ok(()) } else { Err(code) }
}

/// Draws the fitted image and then its magnified crop, restoring the caller's
/// clip and interpolation after both. The caller repaints the background
/// before each draw. A revoked or minimized viewer draws nothing.
///
/// # Safety
///
/// The caller must initialize GDI+, and both pointers must hold live GDI+ objects
/// on the calling thread. The graphics target must be distinct from the bitmap.
/// The image must be the same authorized attachment used to create the viewer.
/// The graphics must use physical client pixels with no world transform applied.
pub unsafe fn paint(
    graphics: NonNull<GpGraphics>,
    image: NonNull<GpImage>,
    viewer: &Viewer,
) -> Result<(), Status> {
    let Some(plan) = viewer.paint_plan() else {
        return Ok(());
    };
    let graphics = graphics.as_ptr();
    let image = image.as_ptr();
    let mut width = 0;
    let mut height = 0;
    // SAFETY: The graphics and source handles are borrowed for this call under
    // the documented preconditions. GDI+ copies the clip applied from the path.
    unsafe {
        status(GdipGetImageWidth(image, &mut width))?;
        status(GdipGetImageHeight(image, &mut height))?;
        if f64::from(width) != plan.base.source.width || f64::from(height) != plan.base.source.height {
            return Err(InvalidParameter);
        }

        let mut saved = 0;
        status(GdipSaveGraphics(graphics, &mut saved))?;
        let painted = (|| {
            status(clip_rect(graphics, plan.viewport))?;
            status(GdipSetInterpolationMode(graphics, InterpolationModeHighQualityBicubic))?;
            status(draw_image(graphics, image, plan.base))?;
            if let Some(lens) = plan.lens {
                status(match lens.shape {
                    LensShape::Circle => clip_circle(graphics, lens.mask),
                    LensShape::Square => clip_rect(graphics, lens.mask),
                })?;
                let interpolation = match lens.sampling {
                    Sampling::Smooth => InterpolationModeHighQualityBicubic,
                    Sampling::NearestNeighbor => InterpolationModeNearestNeighbor,
                };
                status(GdipSetInterpolationMode(graphics, interpolation))?;
                status(draw_image(graphics, image, lens.image))?;
            }
            Ok(())
        })();
        let restored = status(GdipRestoreGraphics(graphics, saved));
        painted.and(restored)
    }
}

unsafe fn clip_rect(graphics: *mut GpGraphics, rect: Rect) -> Status {
    // SAFETY: The caller owns a valid graphics object and pixel coordinates.
    unsafe {
        GdipSetClipRect(
            graphics, rect.x as f32, rect.y as f32,
            rect.width as f32, rect.height as f32, CombineModeIntersect,
        )
    }
}

unsafe fn clip_circle(graphics: *mut GpGraphics, rect: Rect) -> Status {
    let mut path = ptr::null_mut();
    // SAFETY: The graphics object is live, and the path stays alive until after
    // GDI+ has applied its clip.
    unsafe {
        let created = GdipCreatePath(FillModeAlternate, &mut path);
        if created != GDIP_OK {
            return created;
        }
        let ellipse = GdipAddPathEllipse(
            path, rect.x as f32, rect.y as f32, rect.width as f32, rect.height as f32,
        );
        let clip = if ellipse == GDIP_OK {
            GdipSetClipPath(graphics, path, CombineModeIntersect)
        } else {
            ellipse
        };
        GdipDeletePath(path);
        clip
    }
}

unsafe fn draw_image(graphics: *mut GpGraphics, image: *mut GpImage, draw: DrawImage) -> Status {
    let src = draw.source;
    let dst = draw.destination;
    // SAFETY: Both borrowed handles stay live and the coordinates were bounded
    // by the renderer's geometry. No callback or user-supplied image attributes.
    unsafe {
        GdipDrawImageRectRect(
            graphics, image, dst.x as f32, dst.y as f32,
            dst.width as f32, dst.height as f32, src.x as f32, src.y as f32,
            src.width as f32, src.height as f32, UnitPixel, ptr::null(), 0, ptr::null_mut(),
        )
    }
}

#[cfg(test)]
mod offscreen_tests;
