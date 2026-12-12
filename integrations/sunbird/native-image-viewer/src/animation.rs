/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::num::NonZeroU64;

use gif::{ColorOutput, DecodeOptions, MemoryLimit, Repeat};

use crate::{MAX_IMAGE_PIXELS, PixelSize};

const MAX_FRAMES: usize = 120;
const MAX_FRAME_CANVAS_PIXELS: u64 = 32_000_000;
const MAX_CYCLE_MS: u32 = 60_000;
const MAX_FRAME_DELAY_MS: u32 = 10_000;
const MAX_PLAYBACK_MS: u32 = 300_000;

pub(super) fn gif_size(bytes: &[u8]) -> Option<PixelSize> {
    let header = bytes.get(..13)?;
    if !matches!(&header[..6], b"GIF87a" | b"GIF89a") || bytes.last() != Some(&0x3b) {
        return None;
    }
    Some(PixelSize {
        width: u32::from(u16::from_le_bytes(header[6..8].try_into().ok()?)),
        height: u32::from(u16::from_le_bytes(header[8..10].try_into().ok()?)),
    })
}

pub(super) struct Animation {
    frame_ends: Vec<u32>,
    cycle_ms: u32,
    playback_ms: u32,
}

impl Animation {
    pub(super) fn validate(bytes: &[u8], canvas: PixelSize, cancelled: impl Fn() -> bool) -> Option<Self> {
        if cancelled() {
            return None;
        }
        let mut options = DecodeOptions::new();
        options.set_color_output(ColorOutput::Indexed);
        options.check_frame_consistency(true);
        options.check_lzw_end_code(true);
        options.set_memory_limit(MemoryLimit::Bytes(NonZeroU64::new(MAX_IMAGE_PIXELS)?));
        let mut decoder = options.read_info(bytes).ok()?;
        if canvas.width != u32::from(decoder.width()) || canvas.height != u32::from(decoder.height()) {
            return None;
        }

        let mut scratch = Vec::new();
        let mut frame_ends = Vec::new();
        let mut cycle_ms = 0;
        loop {
            if cancelled() {
                return None;
            }
            let Some(frame) = decoder.next_frame_info().ok()? else { break };
            if frame_ends.len() == MAX_FRAMES
                || canvas.area() * (frame_ends.len() as u64 + 1) > MAX_FRAME_CANVAS_PIXELS
                || frame.width == 0 || frame.height == 0
            {
                return None;
            }

            // Treat zero and one centisecond as 100 ms, in line with common GIF viewers.
            let delay = if frame.delay <= 1 { 100 } else { (u32::from(frame.delay) * 10).min(MAX_FRAME_DELAY_MS) };
            cycle_ms += delay;
            if cycle_ms > MAX_CYCLE_MS {
                return None;
            }
            let transparent = frame.transparent;
            let colors = decoder.palette().ok()?.len() / 3;
            if transparent.is_some_and(|index| usize::from(index) >= colors) {
                return None;
            }
            scratch.resize(decoder.buffer_size(), 0);
            decoder.read_into_buffer(&mut scratch).ok()?;
            if scratch.iter().any(|&index| usize::from(index) >= colors) {
                return None;
            }
            frame_ends.push(cycle_ms);
        }
        let repeat = decoder.repeat();
        let remaining = decoder.into_inner();
        if cancelled() || frame_ends.is_empty() || !remaining.buffer().is_empty() || !remaining.get_ref().is_empty() {
            return None;
        }
        let playback_ms = match repeat {
            Repeat::Infinite => MAX_PLAYBACK_MS,
            Repeat::Finite(repeats) => cycle_ms.saturating_mul(u32::from(repeats) + 1).min(MAX_PLAYBACK_MS),
        };
        Some(Self { frame_ends, cycle_ms, playback_ms })
    }

    pub(super) fn len(&self) -> u32 {
        self.frame_ends.len() as u32
    }

    /// The frame at elapsed time and the next wait, in milliseconds.
    pub(super) fn position(&self, elapsed_ms: u128) -> (u32, Option<u32>) {
        if self.len() == 1 {
            return (0, None);
        }
        let finished = elapsed_ms >= u128::from(self.playback_ms);
        let elapsed = elapsed_ms.min(u128::from(self.playback_ms - 1)) as u32;
        let offset = elapsed % self.cycle_ms;
        let index = self.frame_ends.partition_point(|&end| end <= offset);
        let wait = if finished {
            None
        } else {
            Some((self.frame_ends[index] - offset).min(self.playback_ms - elapsed))
        };
        (index as u32, wait)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::{borrow::Cow, cell::Cell};

    use gif::{Encoder, Frame};

    use super::*;

    pub(crate) fn gif_fixture(canvas: (u16, u16), frames: &[u16], repeat: Repeat) -> Vec<u8> {
        let mut bytes = Vec::new();
        {
            let palette = [255, 0, 0, 0, 0, 255, 0, 255, 0];
            let mut encoder = Encoder::new(&mut bytes, canvas.0, canvas.1, &palette).unwrap();
            encoder.set_repeat(repeat).unwrap();
            for (index, &delay) in frames.iter().enumerate() {
                let pixels = [(index % 3) as u8; 2];
                encoder.write_frame(&Frame {
                    width: 2,
                    height: 1,
                    delay,
                    buffer: Cow::Borrowed(&pixels),
                    ..Frame::default()
                }).unwrap();
            }
        }
        bytes
    }

    pub(crate) fn damaged_frame(bytes: &mut [u8]) {
        let descriptor = bytes.iter().rposition(|&b| b == 0x2c).unwrap();
        bytes[descriptor + 12] = 0xff;
    }

    #[test]
    fn keeps_per_frame_delays_and_finite_loop_behavior() {
        let bytes = gif_fixture((2, 1), &[12, 27, 38], Repeat::Finite(1));
        let timeline = Animation::validate(&bytes, gif_size(&bytes).unwrap(), || false).unwrap();
        assert_eq!(timeline.len(), 3);
        assert_eq!(timeline.position(0), (0, Some(120)));
        assert_eq!(timeline.position(119), (0, Some(1)));
        assert_eq!(timeline.position(120), (1, Some(270)));
        assert_eq!(timeline.position(390), (2, Some(380)));
        assert_eq!(timeline.position(770), (0, Some(120)));
        assert_eq!(timeline.position(1540), (2, None));
    }

    #[test]
    fn limits_render_cycles_work_and_time_and_checks_revocation_between_frames() {
        let bytes = gif_fixture((2, 1), &[0, 1], Repeat::Infinite);
        let canvas = gif_size(&bytes).unwrap();
        let timeline = Animation::validate(&bytes, canvas, || false).unwrap();
        assert_eq!(timeline.position(0), (0, Some(100)));
        assert_eq!(timeline.position(100), (1, Some(100)));
        assert_eq!(timeline.position(300_000), (1, None));
        let checks = Cell::new(0);
        assert!(Animation::validate(&bytes, canvas, || {
            checks.set(checks.get() + 1);
            checks.get() >= 3
        }).is_none());
        for too_much in [
            gif_fixture((2, 1), &[2; MAX_FRAMES + 1], Repeat::Finite(0)),
            gif_fixture((4000, 4000), &[2; 3], Repeat::Finite(0)),
            gif_fixture((2, 1), &[1000; 7], Repeat::Finite(0)),
        ] {
            assert!(Animation::validate(&too_much, gif_size(&too_much).unwrap(), || false).is_none());
        }
    }

    #[test]
    fn refuses_corrupt_frame_payloads_and_data_after_the_trailer() {
        let mut bytes = gif_fixture((2, 1), &[12, 27], Repeat::Infinite);
        let canvas = gif_size(&bytes).unwrap();
        let mut trailing = bytes.clone();
        trailing.extend_from_slice(b"trailing;");
        assert!(Animation::validate(&trailing, canvas, || false).is_none());
        damaged_frame(&mut bytes);
        assert!(Animation::validate(&bytes, canvas, || false).is_none());
    }
}
