/* SPDX-License-Identifier: GPL-3.0-or-later */

use super::*;

fn size(width: u32, height: u32) -> PixelSize {
    PixelSize { width, height }
}

fn point(x: f64, y: f64) -> Point {
    Point { x, y }
}

fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect { x, y, width, height }
}

fn close(actual: f64, expected: f64) {
    assert!((actual - expected).abs() < 1e-8, "{actual} != {expected}");
}

fn source_at(draw: DrawImage, point: Point) -> Point {
    let source = draw.source;
    let destination = draw.destination;
    Point {
        x: source.x + (point.x - destination.x) * source.width / destination.width,
        y: source.y + (point.y - destination.y) * source.height / destination.height,
    }
}

#[test]
fn fits_and_centers_the_image_without_distortion_or_unnecessary_enlargement() {
    let viewer = Viewer::new(size(1_600, 800), size(800, 600), Settings::default()).unwrap();
    let plan = viewer.paint_plan().unwrap();
    assert_eq!(plan.base.source, rect(0.0, 0.0, 1_600.0, 800.0));
    assert_eq!(plan.base.destination, rect(0.0, 100.0, 800.0, 400.0));
    assert_eq!(plan.viewport, rect(0.0, 0.0, 800.0, 600.0));

    let viewer = Viewer::new(size(300, 400), size(800, 600), Settings::default()).unwrap();
    assert_eq!(
        viewer.paint_plan().unwrap().base.destination,
        rect(250.0, 100.0, 300.0, 400.0)
    );
}

#[test]
fn holding_and_moving_the_lens_samples_the_image_at_the_cursor() {
    let mut viewer = Viewer::new(size(1_600, 800), size(800, 600), Settings::default()).unwrap();
    assert!(viewer.paint_plan().unwrap().lens.is_none());
    assert!(!viewer.press_pointer(point(400.0, 99.0)));
    assert!(viewer.press_pointer(point(400.0, 300.0)));
    let lens = viewer.paint_plan().unwrap().lens.unwrap();
    assert_eq!(lens.mask, rect(350.0, 250.0, 100.0, 100.0));
    assert_eq!(lens.shape, LensShape::Circle);
    assert_eq!(lens.image.source, rect(750.0, 350.0, 100.0, 100.0));
    assert_eq!(lens.image.destination, lens.mask);

    let moved = point(600.0, 200.0);
    viewer.move_pointer(moved);
    let lens = viewer.paint_plan().unwrap().lens.unwrap();
    assert_eq!(lens.mask, rect(550.0, 150.0, 100.0, 100.0));
    assert_eq!(source_at(lens.image, moved), point(1_200.0, 200.0));
    viewer.move_pointer(point(100.0, 10.0));
    assert!(viewer.paint_plan().unwrap().lens.is_none());
    viewer.move_pointer(moved);
    assert!(viewer.paint_plan().unwrap().lens.is_some());
    viewer.release_pointer();
    assert!(viewer.paint_plan().unwrap().lens.is_none());
}

#[test]
fn zoom_changes_the_crop_scale_without_moving_the_pixel_under_the_cursor() {
    let mut viewer = Viewer::new(size(1_600, 800), size(800, 600), Settings::default()).unwrap();
    let pointer = point(315.0, 271.0);
    assert!(viewer.press_pointer(pointer));
    let before = viewer.paint_plan().unwrap().lens.unwrap();
    viewer.wheel(pointer, 120, false);
    let after = viewer.paint_plan().unwrap().lens.unwrap();
    assert_eq!(after.mask, before.mask);
    assert!(after.image.source.width < before.image.source.width);
    assert_eq!(after.image.destination, before.image.destination);
    let original = source_at(before.image, pointer);
    let zoomed = source_at(after.image, pointer);
    close(zoomed.x, original.x);
    close(zoomed.y, original.y);
    close(after.image.source.width, 80.0);

    viewer.wheel(pointer, 120, true);
    let larger = viewer.paint_plan().unwrap().lens.unwrap();
    assert_eq!(larger.mask, rect(240.0, 196.0, 150.0, 150.0));
    let resized = source_at(larger.image, pointer);
    close(resized.x, original.x);
    close(resized.y, original.y);
    close(larger.image.source.width, 120.0);
}

#[test]
fn crops_at_the_edge_with_the_same_mask_center_and_source_mapping() {
    let settings = Settings { shape: LensShape::Square, sampling: Sampling::NearestNeighbor, ..Settings::default() };
    let mut viewer = Viewer::new(size(400, 400), size(400, 400), settings).unwrap();
    let pointer = point(5.0, 5.0);
    assert!(viewer.press_pointer(pointer));
    let lens = viewer.paint_plan().unwrap().lens.unwrap();
    assert_eq!(lens.shape, LensShape::Square);
    assert_eq!(lens.sampling, Sampling::NearestNeighbor);
    assert_eq!(lens.mask, rect(-45.0, -45.0, 100.0, 100.0));
    assert_eq!(lens.image.source, rect(2.5, 2.5, 27.5, 27.5));
    assert_eq!(lens.image.destination, rect(0.0, 0.0, 55.0, 55.0));
    assert_eq!(source_at(lens.image, pointer), pointer);

    let pointer = point(399.0, 399.0);
    viewer.move_pointer(pointer);
    let lens = viewer.paint_plan().unwrap().lens.unwrap();
    assert_eq!(lens.mask, rect(349.0, 349.0, 100.0, 100.0));
    assert_eq!(lens.image.destination, rect(349.0, 349.0, 51.0, 51.0));
    close(lens.image.source.x + lens.image.source.width, 399.5);
    assert_eq!(source_at(lens.image, pointer), pointer);
}

#[test]
fn bounds_zoom_and_diameter_and_retains_values_only_when_requested() {
    let pointer = point(650.0, 650.0);
    let mut viewer = Viewer::new(size(1_300, 1_300), size(1_300, 1_300), Settings::default()).unwrap();
    assert!(viewer.press_pointer(pointer));
    viewer.wheel(pointer, i16::MAX, false);
    viewer.wheel(pointer, i16::MAX, true);
    let lens = viewer.paint_plan().unwrap().lens.unwrap();
    assert_eq!(lens.mask.width, 1_000.0);
    assert_eq!(lens.image.source.width, 20.0);
    viewer.release_pointer();
    assert!(viewer.press_pointer(pointer));
    assert_eq!(viewer.paint_plan().unwrap().lens.unwrap(), lens);
    viewer.wheel(pointer, i16::MIN, false);
    viewer.wheel(pointer, i16::MIN, true);
    let lens = viewer.paint_plan().unwrap().lens.unwrap();
    assert_eq!(lens.mask.width, 50.0);
    assert_eq!(lens.image.source.width, 50.0);

    let settings = Settings { invert_wheel: false, save_zoom_values: false, ..Settings::default() };
    let mut viewer = Viewer::new(size(1_300, 1_300), size(1_300, 1_300), settings).unwrap();
    assert!(viewer.press_pointer(pointer));
    viewer.wheel(pointer, 120, false);
    close(viewer.paint_plan().unwrap().lens.unwrap().image.source.width, 100.0 / 1.5);
    viewer.release_pointer();
    assert!(viewer.press_pointer(pointer));
    assert_eq!(viewer.paint_plan().unwrap().lens.unwrap().image.source.width, 50.0);
}

#[test]
fn rejects_oversized_images_and_invalid_input_and_discards_released_or_revoked_plans() {
    let viewport = size(500, 500);
    let settings = Settings::default();
    for image in [size(0, 100), size(8_193, 1), size(4_000, 4_001), size(u32::MAX, u32::MAX)] {
        assert!(Viewer::new(image, viewport, settings).is_none());
    }
    assert!(Viewer::new(size(500, 500), viewport, Settings { zoom: f64::NAN, ..settings }).is_none());
    let mut viewer = Viewer::new(viewport, viewport, settings).unwrap();
    assert!(!viewer.press_pointer(point(f64::INFINITY, 200.0)));
    assert!(viewer.press_pointer(point(200.0, 200.0)));
    viewer.resize(size(0, 0));
    assert!(viewer.paint_plan().is_none());
    viewer.resize(viewport);
    assert!(viewer.paint_plan().unwrap().lens.is_none());
    assert!(viewer.press_pointer(point(200.0, 200.0)));
    viewer.revoke();
    viewer.resize(viewport);
    viewer.wheel(point(200.0, 200.0), 120, false);
    assert!(!viewer.press_pointer(point(200.0, 200.0)));
    assert!(viewer.paint_plan().is_none());
}

#[test]
fn returns_current_lens_values_only_while_a_persistable_lens_is_visible() {
    let pointer = point(200.0, 200.0);
    let mut viewer = Viewer::new(size(500, 500), size(500, 500), Settings::default()).unwrap();
    assert_eq!(viewer.saved_lens(), None);
    assert!(viewer.press_pointer(pointer));
    viewer.wheel(pointer, 120, false);
    viewer.wheel(pointer, 120, true);
    assert_eq!(viewer.saved_lens(), Some((2.5, 150.0)));
    viewer.move_pointer(point(-1.0, 200.0));
    assert_eq!(viewer.saved_lens(), None);
    viewer.move_pointer(pointer);
    assert_eq!(viewer.saved_lens(), Some((2.5, 150.0)));
    viewer.revoke();
    assert_eq!(viewer.saved_lens(), None);

    let settings = Settings { save_zoom_values: false, ..Settings::default() };
    let mut viewer = Viewer::new(size(500, 500), size(500, 500), settings).unwrap();
    assert!(viewer.press_pointer(pointer));
    viewer.wheel(pointer, 120, false);
    assert_eq!(viewer.saved_lens(), None);
}
