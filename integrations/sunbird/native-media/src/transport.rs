// SPDX-License-Identifier: GPL-3.0-or-later

use std::collections::{BTreeMap, hash_map::DefaultHasher};
use std::hash::{Hash, Hasher};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession as Session,
    GlobalSystemMediaTransportControlsSessionManager as Manager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
};
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
use windows::core::RuntimeType;
use windows_future::{AsyncStatus, IAsyncOperation};

use super::{Action, Failure, MAX_POSITION_MS, MAX_SOURCES, Request, Result, SeekRange, Snapshot, Ticket, valid_source};

const MAX_SYSTEM_SESSIONS: u32 = 128;
const TICKS_PER_MILLISECOND: i64 = 10_000;
const MIN_RESTART_TICKS: i64 = 3_000 * TICKS_PER_MILLISECOND;
const MAX_TIMELINE_TICKS: i64 = MAX_POSITION_MS as i64 * TICKS_PER_MILLISECOND;
const UNIX_EPOCH_WINDOWS_TICKS: i64 = 116_444_736_000_000_000;
const EXTRAPOLATION_END_TOLERANCE: i64 = 15_000 * TICKS_PER_MILLISECOND;

struct Apartment;

impl Apartment {
    fn enter() -> Result<Self> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| Failure::Unavailable)?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

fn from_windows<T>(outcome: windows::core::Result<T>) -> Result<T> {
    outcome.map_err(|_| Failure::Unavailable)
}

fn wait<T: RuntimeType + 'static>(
    operation: windows::core::Result<IAsyncOperation<T>>,
    ticket: &Ticket,
) -> Result<T> {
    let operation = from_windows(operation)?;
    loop {
        if let Err(reason) = ticket.check() {
            let _ = operation.Cancel();
            return Err(reason);
        }
        match from_windows(operation.Status())? {
            AsyncStatus::Started => std::thread::sleep(Duration::from_millis(12)),
            AsyncStatus::Completed => return from_windows(operation.GetResults()),
            AsyncStatus::Canceled => return Err(Failure::Cancelled),
            _ => return Err(Failure::Unavailable),
        }
    }
}

struct Sessions {
    // None means there is more than one session with this exact Windows app ID.
    by_source: BTreeMap<String, Option<Session>>,
}

impl Sessions {
    fn read(manager: &Manager, ticket: &Ticket) -> Result<Self> {
        let sessions = from_windows(manager.GetSessions())?;
        let size = from_windows(sessions.Size())?;
        if size > MAX_SYSTEM_SESSIONS {
            return Err(Failure::Unavailable);
        }
        let mut by_source = BTreeMap::new();
        for index in 0..size {
            ticket.check()?;
            let session = from_windows(sessions.GetAt(index))?;
            let source = from_windows(session.SourceAppUserModelId())?.to_string_lossy();
            if valid_source(&source) {
                by_source
                    .entry(source)
                    .and_modify(|entry| *entry = None)
                    .or_insert(Some(session));
            }
        }
        ticket.check()?;
        Ok(Self { by_source })
    }

    fn sources(&self) -> impl Iterator<Item = &str> {
        self.by_source
            .iter()
            .filter_map(|(id, session)| session.as_ref().map(|_| id.as_str()))
            .take(MAX_SOURCES)
    }

    fn exact(&self, source: &str) -> Result<&Session> {
        self.by_source
            .get(source)
            .and_then(Option::as_ref)
            .ok_or(Failure::NoSource)
    }
}

#[derive(Clone, Copy)]
struct Timeline {
    start: i64,
    elapsed: i64,
    duration: i64,
    can_restart: bool,
    seek_bounds: Option<(i64, i64)>,
}

impl Timeline {
    fn sample(start: i64, end: i64, position: i64, min_seek: i64, max_seek: i64) -> Option<Self> {
        let duration = end.checked_sub(start)?;
        if !(1..=MAX_TIMELINE_TICKS).contains(&duration) || start < 0 {
            return None;
        }
        let elapsed = position.checked_sub(start)?.clamp(0, duration);
        let first = min_seek.max(start);
        let last = max_seek.min(end);
        Some(Self {
            start,
            elapsed,
            duration,
            seek_bounds: (min_seek >= 0 && first < last).then_some((first, last)),
            can_restart: min_seek >= 0
                && (min_seek..=max_seek).contains(&start)
                && elapsed > MIN_RESTART_TICKS,
        })
    }

    fn read(session: &Session, playback_rate: f64) -> Option<Self> {
        let timeline = session.GetTimelineProperties().ok()?;
        let position = timeline.Position().ok()?.Duration;
        let end = timeline.EndTime().ok()?.Duration;
        let corrected = match (windows_ticks(), timeline.LastUpdatedTime()) {
            (Some(now), Ok(updated)) => position_at_sample(position, end, updated.UniversalTime, now, playback_rate),
            _ => position,
        };
        Self::sample(
            timeline.StartTime().ok()?.Duration,
            end,
            corrected,
            timeline.MinSeekTime().ok()?.Duration,
            timeline.MaxSeekTime().ok()?.Duration,
        )
    }

    fn position_ms(self) -> u64 {
        (self.elapsed / TICKS_PER_MILLISECOND) as u64
    }

    fn duration_ms(self) -> u64 {
        (self.duration / TICKS_PER_MILLISECOND) as u64
    }

    fn seek_range(self, track_revision: &str) -> Option<SeekRange> {
        let (first, last) = self.seek_bounds?;
        let first_ms = (first - self.start + TICKS_PER_MILLISECOND - 1) / TICKS_PER_MILLISECOND;
        let last_ms = (last - self.start) / TICKS_PER_MILLISECOND;
        if first_ms > last_ms {
            return None;
        }
        let mut hasher = DefaultHasher::new();
        (track_revision, self.start, self.duration).hash(&mut hasher);
        Some(SeekRange { first_ms: first_ms as u64, last_ms: last_ms as u64, revision: format!("{:016x}", hasher.finish()) })
    }

    fn seek_position(self, position_ms: u64) -> Option<i64> {
        let (first, last) = self.seek_bounds?;
        let elapsed = i64::try_from(position_ms).ok()?.checked_mul(TICKS_PER_MILLISECOND)?;
        let position = self.start.checked_add(elapsed)?;
        (first..=last).contains(&position).then_some(position)
    }
}

fn windows_ticks() -> Option<i64> {
    let ticks = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_nanos() / 100;
    UNIX_EPOCH_WINDOWS_TICKS.checked_add(i64::try_from(ticks).ok()?)
}

fn position_at_sample(position: i64, end: i64, updated: i64, now: i64, rate: f64) -> i64 {
    let Some(elapsed) = now.checked_sub(updated) else { return position };
    if updated <= 0 || !(0..=MAX_TIMELINE_TICKS).contains(&elapsed) || !(0.125..=8.0).contains(&rate) {
        return position;
    }
    let corrected = position.saturating_add((elapsed as f64 * rate).round() as i64);
    if corrected > end.saturating_add(EXTRAPOLATION_END_TOLERANCE) {
        return position;
    }
    corrected
}

fn clean_text(value: windows::core::Result<windows::core::HSTRING>) -> String {
    let Ok(value) = value else { return String::new() };
    value
        .to_string_lossy()
        .chars()
        .map(|character| match character {
            '\n' | '\r' | '\t' | '\u{2028}' | '\u{2029}' => ' ',
            _ => character,
        })
        .filter(|character| {
            !character.is_control()
                && !matches!(character, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(120)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn revision(source: &str, title: &str, artist: &str, album: &str, status: i32) -> String {
    let mut hasher = DefaultHasher::new();
    (source, title, artist, album, status).hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn read_snapshot(
    session: &Session,
    source: &str,
    ticket: &Ticket,
) -> Result<(Snapshot, Option<Timeline>)> {
    let properties = wait(session.TryGetMediaPropertiesAsync(), ticket)?;
    let info = from_windows(session.GetPlaybackInfo())?;
    let status = from_windows(info.PlaybackStatus())?;
    if matches!(status, Status::Closed | Status::Changing) {
        return Err(Failure::Unavailable);
    }
    let controls = from_windows(info.Controls())?;
    let can_seek = controls.IsPlaybackPositionEnabled().unwrap_or(false);
    let playing = status == Status::Playing;
    let playback_rate = if playing {
        info.PlaybackRate()
            .ok()
            .and_then(|reference| reference.Value().ok())
            .filter(|rate| (0.125..=8.0).contains(rate))
            .unwrap_or(1.0)
    } else {
        0.0
    };
    let mut timeline = Timeline::read(session, playback_rate);
    if !can_seek {
        if let Some(timeline) = timeline.as_mut() {
            timeline.can_restart = false;
            timeline.seek_bounds = None;
        }
    }
    let title = clean_text(properties.Title());
    let artist = clean_text(properties.Artist());
    let album = clean_text(properties.AlbumTitle());
    let revision = revision(source, &title, &artist, &album, status.0);
    let seek = timeline.and_then(|timeline| timeline.seek_range(&revision));
    ticket.check()?;

    Ok((
        Snapshot {
            source: source.to_owned(),
            title,
            artist,
            album,
            revision,
            playing,
            playback_rate,
            position_ms: timeline.map(Timeline::position_ms),
            duration_ms: timeline.map(Timeline::duration_ms),
            seek,
            play: controls.IsPlayEnabled().unwrap_or(false),
            pause: controls.IsPauseEnabled().unwrap_or(false),
            previous: controls.IsPreviousEnabled().unwrap_or(false),
            restart: timeline.is_some_and(|timeline| timeline.can_restart),
            next: controls.IsNextEnabled().unwrap_or(false),
        },
        timeline,
    ))
}

fn control(
    session: &Session,
    snapshot: &Snapshot,
    timeline: Option<Timeline>,
    action: Action,
    ticket: &Ticket,
) -> Result<bool> {
    ticket.check()?;
    let operation = match action {
        Action::Play if snapshot.play && !snapshot.playing => session.TryPlayAsync(),
        Action::Pause if snapshot.pause && snapshot.playing => session.TryPauseAsync(),
        Action::Next if snapshot.next => session.TrySkipNextAsync(),
        Action::PreviousOrRestart if timeline.is_some_and(|timeline| timeline.can_restart) => {
            session.TryChangePlaybackPositionAsync(timeline.ok_or(Failure::Unavailable)?.start)
        }
        Action::Previous | Action::PreviousOrRestart if snapshot.previous => {
            session.TrySkipPreviousAsync()
        }
        _ => return Err(Failure::Unavailable),
    };
    wait(operation, ticket)
}

pub(super) fn perform(ticket: &Ticket, request: Request) -> Result<Value> {
    ticket.check()?;
    let _apartment = Apartment::enter()?;
    let manager = wait(Manager::RequestAsync(), ticket)?;
    let sessions = Sessions::read(&manager, ticket)?;
    match request {
        Request::Sources {} => Ok(json!({ "sources": sessions.sources().collect::<Vec<_>>() })),
        Request::Snapshot { source } => {
            let (snapshot, _) = read_snapshot(sessions.exact(&source)?, &source, ticket)?;
            serde_json::to_value(snapshot).map_err(|_| Failure::Unavailable)
        }
        Request::Control {
            source,
            action,
            revision,
        } => {
            let session = sessions.exact(&source)?;
            let (snapshot, timeline) = read_snapshot(session, &source, ticket)?;
            if snapshot.revision != revision {
                return Err(Failure::SourceChanged);
            }
            if control(session, &snapshot, timeline, action, ticket)? {
                Ok(json!({ "applied": true }))
            } else {
                Err(Failure::Unavailable)
            }
        }
        Request::Seek { source, revision, position_ms } => {
            let session = sessions.exact(&source)?;
            let (snapshot, timeline) = read_snapshot(session, &source, ticket)?;
            if snapshot.seek.as_ref().map(|range| range.revision.as_str()) != Some(revision.as_str()) {
                return Err(Failure::SourceChanged);
            }
            let requested = timeline
                .and_then(|timeline| timeline.seek_position(position_ms))
                .ok_or(Failure::Unavailable)?;
            ticket.check()?;
            if wait(session.TryChangePlaybackPositionAsync(requested), ticket)? {
                Ok(json!({ "applied": true }))
            } else {
                Err(Failure::Unavailable)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_zero_based_progress_and_checks_seek() {
        let start = 10_000_000;
        let position = start + 40_000_000;
        let end = start + 80_000_000;
        let timeline = Timeline::sample(start, end, position, start, end).unwrap();
        assert_eq!(timeline.position_ms(), 4_000);
        assert_eq!(timeline.duration_ms(), 8_000);
        assert!(timeline.can_restart);
        assert!(!Timeline::sample(start, end, position, start + 1, end).unwrap().can_restart);
        assert!(Timeline::sample(start, i64::MAX, position, start, end).is_none());
    }

    #[test]
    fn seek_offsets_respect_start_time_precise_bounds_and_disabled_ranges() {
        let start = 10_000_000;
        let timeline = Timeline::sample(start, start + 80_000_000, start, start + 10_001, start + 50_009_999).unwrap();
        let range = timeline.seek_range("0123456789abcdef").unwrap();
        assert_eq!((range.first_ms, range.last_ms), (2, 5_000));
        assert_eq!(timeline.seek_position(1), None);
        assert_eq!(timeline.seek_position(2), Some(start + 20_000));
        assert_eq!(timeline.seek_position(5_000), Some(start + 50_000_000));
        assert_eq!(timeline.seek_position(5_001), None);
        assert_eq!(timeline.seek_position(u64::MAX), None);
        assert!(Timeline::sample(start, start + 80_000_000, start, 0, 0).unwrap().seek_range("0123456789abcdef").is_none());
        assert_ne!(range.revision, timeline.seek_range("fedcba9876543210").unwrap().revision);
        let longer = Timeline::sample(start, start + 85_000_000, start, start + 10_001, start + 50_009_999).unwrap();
        assert_ne!(range.revision, longer.seek_range("0123456789abcdef").unwrap().revision);
    }

    #[test]
    fn advances_a_running_sample_but_preserves_paused_and_invalid_timestamps() {
        let base = UNIX_EPOCH_WINDOWS_TICKS;
        let end = 5_000;
        assert_eq!(position_at_sample(500, end, base, base + 200, 1.5), 800);
        assert_eq!(position_at_sample(500, end, base, base + 200, 0.0), 500);
        assert_eq!(position_at_sample(500, end, base + 200, base, 1.0), 500);
        assert_eq!(position_at_sample(500, end, 0, base, 1.0), 500);
        assert_eq!(position_at_sample(500, end, base, base + 200, f64::NAN), 500);
        assert_eq!(position_at_sample(500, end, base, base + 2 * EXTRAPOLATION_END_TOLERANCE, 1.0), 500);
    }

    #[test]
    fn metadata_revision_changes_when_the_source_track_or_playback_state_changes() {
        let current = revision("Spotify.exe", "Titre", "Artiste", "Album", Status::Playing.0);
        assert_ne!(current, revision("Spotify.exe", "Titre", "Artiste", "Album", Status::Paused.0));
        assert_ne!(current, revision("Tidal.exe", "Titre", "Artiste", "Album", Status::Playing.0));
        assert_ne!(current, revision("Spotify.exe", "Suivante", "Artiste", "Album", Status::Playing.0));
    }
}
