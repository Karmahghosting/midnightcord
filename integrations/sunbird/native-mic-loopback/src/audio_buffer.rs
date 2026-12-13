/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::VecDeque;

const GAIN: f32 = 0.18;

pub(crate) struct AudioBuffer {
    frames: VecDeque<f32>,
    capacity: usize,
    minimum_start: usize,
    primed: bool,
}

impl AudioBuffer {
    pub(crate) fn new(rate: u32) -> Self {
        let capacity = ((u64::from(rate) * 90 / 1000) as usize).max(1);
        let minimum_start = ((u64::from(rate) * 20 / 1000) as usize).max(1);
        Self { frames: VecDeque::with_capacity(capacity), capacity, minimum_start, primed: false }
    }

    pub(crate) fn push(&mut self, sources: impl Iterator<Item = f32>) {
        for sample in sources {
            if self.frames.len() == self.capacity { self.frames.pop_front(); }
            self.frames.push_back(if sample.is_finite() { sample.clamp(-1.0, 1.0) * GAIN } else { 0.0 });
        }
    }

    pub(crate) fn next(&mut self) -> f32 {
        if !self.primed {
            if self.frames.len() < self.minimum_start { return 0.0; }
            self.primed = true;
        }
        match self.frames.pop_front() {
            Some(frame) => frame,
            None => { self.primed = false; 0.0 }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buffers_startup_and_replaces_missing_input_with_silence() {
        let mut audio = AudioBuffer::new(1_000);
        audio.push([0.75; 19].into_iter());
        assert_eq!(audio.next(), 0.0);
        audio.push([0.75].into_iter());
        for _ in 0..20 { assert_eq!(audio.next(), 0.75 * GAIN); }
        assert_eq!(audio.next(), 0.0);
        audio.push([0.75].into_iter());
        assert_eq!(audio.next(), 0.0);
    }

    #[test]
    fn drops_oldest_frames_to_bound_latency_and_level() {
        let mut audio = AudioBuffer::new(1_000);
        audio.push([-1.0; 90].into_iter());
        audio.push([f32::NAN, 4.0, -4.0].into_iter().chain([0.0; 87]));
        assert_eq!(audio.frames.len(), 90);
        assert_eq!(audio.next(), 0.0);
        assert_eq!(audio.next(), GAIN);
        assert_eq!(audio.next(), -GAIN);
    }
}
