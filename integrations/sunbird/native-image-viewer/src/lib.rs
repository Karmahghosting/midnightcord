/* SPDX-License-Identifier: GPL-3.0-or-later */

//! Geometry and an opt-in Windows window for the application-owned ImageZoom lens.
//! Geometry input is in physical client pixels.

#[cfg(windows)]
pub mod windows;
#[cfg(any(all(windows, target_arch = "x86_64"), test))]
mod request;
#[cfg(any(all(windows, target_arch = "x86_64"), test))]
mod animation;
#[cfg(any(all(windows, target_arch = "x86_64"), test))]
mod optimizer;
#[cfg(any(all(windows, target_arch = "x86_64"), test))]
mod zip_inflate;

const MAX_IMAGE_EDGE: u32 = 8_192;
const MAX_IMAGE_PIXELS: u64 = 16_000_000;
const MAX_VIEWPORT_EDGE: u32 = 16_384;
const WHEEL_DELTA: f64 = 120.0;
const MIN_ZOOM: f64 = 1.0;
const MAX_ZOOM: f64 = 50.0;
const MIN_DIAMETER: f64 = 50.0;
const MAX_DIAMETER: f64 = 1_000.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PixelSize {
    pub width: u32,
    pub height: u32,
}

impl PixelSize {
    fn within(self, max_edge: u32) -> bool {
        (1..=max_edge).contains(&self.width) && (1..=max_edge).contains(&self.height)
    }

    fn area(self) -> u64 {
        u64::from(self.width) * u64::from(self.height)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    fn from_size(size: PixelSize) -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            width: f64::from(size.width),
            height: f64::from(size.height),
        }
    }

    fn contains(self, point: Point) -> bool {
        point.x >= self.x
            && point.x < self.x + self.width
            && point.y >= self.y
            && point.y < self.y + self.height
    }

    fn intersect(self, other: Self) -> Option<Self> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let right = (self.x + self.width).min(other.x + other.width);
        let bottom = (self.y + self.height).min(other.y + other.height);
        (x < right && y < bottom).then_some(Self {
            x,
            y,
            width: right - x,
            height: bottom - y,
        })
    }

    fn centered_at(center: Point, diameter: f64) -> Self {
        Self {
            x: center.x - diameter / 2.0,
            y: center.y - diameter / 2.0,
            width: diameter,
            height: diameter,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LensShape {
    Circle,
    Square,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sampling {
    Smooth,
    NearestNeighbor,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Settings {
    pub zoom: f64,
    pub diameter: f64,
    pub speed: f64,
    pub invert_wheel: bool,
    pub save_zoom_values: bool,
    pub shape: LensShape,
    pub sampling: Sampling,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            zoom: 2.0,
            diameter: 100.0,
            speed: 0.5,
            invert_wheel: true,
            save_zoom_values: true,
            shape: LensShape::Circle,
            sampling: Sampling::Smooth,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DrawImage {
    /// Rectangle in the supplied bitmap's source pixels.
    pub source: Rect,
    /// Rectangle in physical client pixels.
    pub destination: Rect,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Lens {
    /// The bounds of the centered mask, even when it extends past the window.
    pub mask: Rect,
    pub shape: LensShape,
    pub sampling: Sampling,
    pub image: DrawImage,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PaintPlan {
    /// Clip both draws to the client area before applying the lens's mask.
    pub viewport: Rect,
    pub base: DrawImage,
    pub lens: Option<Lens>,
}

pub struct Viewer {
    image: Rect,
    viewport: PixelSize,
    settings: Settings,
    zoom: f64,
    diameter: f64,
    held_at: Option<Point>,
    revoked: bool,
}

impl Viewer {
    pub fn new(image: PixelSize, viewport: PixelSize, settings: Settings) -> Option<Self> {
        if !image.within(MAX_IMAGE_EDGE)
            || image.area() > MAX_IMAGE_PIXELS
            || !settings.zoom.is_finite()
            || !settings.diameter.is_finite()
            || !settings.speed.is_finite()
        {
            return None;
        }
        let settings = Settings {
            zoom: settings.zoom.clamp(MIN_ZOOM, MAX_ZOOM),
            diameter: settings.diameter.clamp(MIN_DIAMETER, MAX_DIAMETER),
            speed: settings.speed.clamp(0.1, 5.0),
            ..settings
        };
        Some(Self {
            image: Rect::from_size(image),
            viewport,
            zoom: settings.zoom,
            diameter: settings.diameter,
            settings,
            held_at: None,
            revoked: false,
        })
    }

    pub fn resize(&mut self, viewport: PixelSize) {
        self.viewport = viewport;
        if !viewport.within(MAX_VIEWPORT_EDGE) {
            self.release_pointer();
        }
    }

    pub fn press_pointer(&mut self, pointer: Point) -> bool {
        let Some((_, fitted, _)) = self.frame() else {
            return false;
        };
        if !fitted.contains(pointer) {
            return false;
        }
        self.zoom = self.settings.zoom;
        self.diameter = self.settings.diameter;
        self.held_at = Some(pointer);
        true
    }

    pub fn move_pointer(&mut self, pointer: Point) {
        if self.held_at.is_some() {
            self.held_at = Some(pointer);
        }
    }

    /// Use the signed Win32 wheel delta. Pass Shift when it was held for the event.
    pub fn wheel(&mut self, pointer: Point, delta: i16, shift: bool) {
        if self.held_at.is_none() {
            return;
        }
        self.move_pointer(pointer);
        let Some((_, fitted, _)) = self.frame() else {
            return;
        };
        if !fitted.contains(pointer) {
            return;
        }
        let direction = if self.settings.invert_wheel { 1.0 } else { -1.0 };
        let steps = direction * f64::from(delta) / WHEEL_DELTA * self.settings.speed;
        if shift {
            self.diameter = (self.diameter + steps * 100.0).clamp(MIN_DIAMETER, MAX_DIAMETER);
        } else {
            self.zoom = (self.zoom + steps).clamp(MIN_ZOOM, MAX_ZOOM);
        }
        if self.settings.save_zoom_values {
            self.settings.zoom = self.zoom;
            self.settings.diameter = self.diameter;
        }
    }

    /// Also used when the OS revokes mouse capture.
    pub fn release_pointer(&mut self) {
        self.held_at = None;
    }

    /// Discard the displayed plan immediately. Reopening requires a new viewer.
    pub fn revoke(&mut self) {
        self.revoked = true;
        self.release_pointer();
    }

    pub fn paint_plan(&self) -> Option<PaintPlan> {
        let (viewport, fitted, scale) = self.frame()?;
        let lens = self.held_at
            .filter(|&pointer| fitted.contains(pointer))
            .and_then(|pointer| self.lens(viewport, fitted, scale, pointer));
        Some(PaintPlan {
            viewport,
            base: DrawImage { source: self.image, destination: fitted },
            lens,
        })
    }

    /// Settings the caller may retain after it successfully paints this lens.
    pub fn saved_lens(&self) -> Option<(f64, f64)> {
        if !self.settings.save_zoom_values {
            return None;
        }
        self.paint_plan()?.lens?;
        Some((self.zoom, self.diameter))
    }

    fn frame(&self) -> Option<(Rect, Rect, f64)> {
        if self.revoked || !self.viewport.within(MAX_VIEWPORT_EDGE) {
            return None;
        }
        let viewport = Rect::from_size(self.viewport);
        let scale = (viewport.width / self.image.width).min(viewport.height / self.image.height).min(1.0);
        let width = self.image.width * scale;
        let height = self.image.height * scale;
        let fitted = Rect { x: (viewport.width - width) / 2.0, y: (viewport.height - height) / 2.0, width, height };
        Some((viewport, fitted, scale))
    }

    fn lens(&self, viewport: Rect, fitted: Rect, scale: f64, pointer: Point) -> Option<Lens> {
        let mask = Rect::centered_at(pointer, self.diameter);
        let scale = scale * self.zoom;
        let origin = Point {
            x: pointer.x - (pointer.x - fitted.x) * self.zoom,
            y: pointer.y - (pointer.y - fitted.y) * self.zoom,
        };
        let projected = Rect {
            x: origin.x,
            y: origin.y,
            width: self.image.width * scale,
            height: self.image.height * scale,
        };
        // Crop the work before drawing. The renderer still clips to the circle or square,
        // and the pointer stays anchored to the same image pixel even along the edge.
        let visible = projected.intersect(mask.intersect(viewport)?)?;
        let source = Rect {
            x: (visible.x - origin.x) / scale,
            y: (visible.y - origin.y) / scale,
            width: visible.width / scale,
            height: visible.height / scale,
        }.intersect(self.image)?;
        let destination = Rect {
            x: origin.x + source.x * scale,
            y: origin.y + source.y * scale,
            width: source.width * scale,
            height: source.height * scale,
        };
        Some(Lens {
            mask,
            shape: self.settings.shape,
            sampling: self.settings.sampling,
            image: DrawImage { source, destination },
        })
    }
}

#[cfg(test)]
mod tests;
