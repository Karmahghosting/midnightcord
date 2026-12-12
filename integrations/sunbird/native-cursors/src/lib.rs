/*
 * Midnightcord port of CursorMacOS for Windows.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod assets;

#[cfg(all(windows, target_arch = "x86_64", feature = "controller"))]
mod controller;
#[cfg(all(windows, target_arch = "x86_64"))]
pub mod windows_session;

use std::io::{self, Read, Write};

pub const REQUEST_BYTES: [u8; 2] = *b"MC";
pub const START: u8 = b'A';

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Status {
    Ready,
    Applied,
    Restored,
    Busy,
    Unavailable,
    InvalidAssets,
    ApplyFailed,
    RestoreFailed,
    Cancelled,
}

impl Status {
    pub fn as_byte(self) -> u8 {
        match self {
            Self::Ready => b'Y',
            Self::Applied => b'O',
            Self::Restored => b'R',
            Self::Busy => b'B',
            Self::Unavailable => b'U',
            Self::InvalidAssets => b'I',
            Self::ApplyFailed => b'F',
            Self::RestoreFailed => b'X',
            Self::Cancelled => b'C',
        }
    }

    pub fn from_byte(byte: u8) -> Option<Self> {
        [
            Self::Ready, Self::Applied, Self::Restored, Self::Busy, Self::Unavailable,
            Self::InvalidAssets, Self::ApplyFailed, Self::RestoreFailed, Self::Cancelled,
        ].into_iter().find(|status| status.as_byte() == byte)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Style {
    ModernShadow,
    ModernNoShadow,
    ClassicShadow,
    ClassicNoShadow,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Size {
    Normal,
    Large,
    ExtraLarge,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Variant(pub Style, pub Size);

impl Variant {
    pub fn parse(token: &str) -> Option<Self> {
        let (style, size) = token.split_once('/')?;
        let style = match style {
            "modern_shadow" => Style::ModernShadow,
            "modern_no_shadow" => Style::ModernNoShadow,
            "classic_shadow" => Style::ClassicShadow,
            "classic_no_shadow" => Style::ClassicNoShadow,
            _ => return None,
        };
        let size = match size {
            "normal" => Size::Normal,
            "large" => Size::Large,
            "xl" => Size::ExtraLarge,
            _ => return None,
        };
        Some(Self(style, size))
    }
}

/// WinUser OCR roles in the same order as the bundled cursor names.
pub const ROLES: [u32; 14] = [
    32_512, // Normal
    32_649, // Link
    32_650, // AppStarting
    32_514, // Wait
    32_513, // Text
    32_646, // Move
    32_643, // NE/SW Resize
    32_642, // NW/SE Resize
    32_645, // Vertical Resize
    32_644, // Horizontal Resize
    32_648, // Unavailable
    32_651, // Help
    32_515, // Precision
    32_516, // Alternate
];

pub struct CursorImage<'a> {
    pub hotspot: [u8; 4],
    pub bitmap: &'a [u8],
}

fn word(bytes: &[u8], offset: usize) -> Option<u16> {
    Some(u16::from_le_bytes(bytes.get(offset..offset + 2)?.try_into().ok()?))
}

fn dword(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?))
}

/// Selects the nearest bundled image to Windows' cursor metrics. Ties prefer larger images,
/// then the greater color depth (PNG before DIB).
pub fn select_cursor(bytes: &[u8], width: u16, height: u16) -> Option<CursorImage<'_>> {
    if word(bytes, 0)? != 0 || word(bytes, 2)? != 2 || bytes.len() > 256 * 1024 {
        return None;
    }
    let count = usize::from(word(bytes, 4)?);
    if !(1..=16).contains(&count) {
        return None;
    }
    let table_end = 6 + 16 * count;
    let mut best = None;
    for entry in bytes.get(6..table_end)?.as_chunks::<16>().0 {
        let dimension = |value| if value == 0 { 256 } else { u16::from(value) };
        let w = dimension(entry[0]);
        let h = dimension(entry[1]);
        let size = dword(entry, 8)? as usize;
        let offset = dword(entry, 12)? as usize;
        if offset < table_end || word(entry, 4)? >= w || word(entry, 6)? >= h {
            return None;
        }
        let bitmap = bytes.get(offset..offset.checked_add(size)?)?;
        let depth = if bitmap.starts_with(b"\x89PNG\r\n\x1a\n") {
            if bitmap.get(12..16)? != b"IHDR" || u32::from_be_bytes(bitmap.get(16..20)?.try_into().ok()?) != u32::from(w)
                || u32::from_be_bytes(bitmap.get(20..24)?.try_into().ok()?) != u32::from(h) {
                return None;
            }
            32
        } else {
            if dword(bitmap, 0)? != 40 || dword(bitmap, 4)? != u32::from(w) || dword(bitmap, 8)? != 2 * u32::from(h) {
                return None;
            }
            word(bitmap, 14)?
        };
        let score = (u32::from(w.abs_diff(width)) + u32::from(h.abs_diff(height)),
            w < width || h < height, std::cmp::Reverse(depth));
        if best.as_ref().is_none_or(|(previous, _)| score < *previous) {
            best = Some((score, CursorImage { hotspot: entry[4..8].try_into().ok()?, bitmap }));
        }
    }
    best.map(|(_, image)| image)
}

pub trait SystemCursors {
    type Cursor;

    fn preload(&mut self, asset: &[u8]) -> Option<Self::Cursor>;
    fn can_apply(&mut self) -> bool { true }
    fn replace(&mut self, role: u32, cursor: Self::Cursor) -> bool;
    fn restore(&mut self) -> bool;
}

pub struct CursorSession<T: SystemCursors> {
    system: T,
    changed: bool,
}

impl<T: SystemCursors> CursorSession<T> {
    pub const fn new(system: T) -> Self {
        Self { system, changed: false }
    }

    pub fn preload(&mut self, variant: Variant) -> Option<Vec<T::Cursor>> {
        assets::pack(variant).into_iter().map(|asset| self.system.preload(asset)).collect()
    }

    pub fn apply(&mut self, cursors: Vec<T::Cursor>) -> Result<(), Status> {
        if cursors.len() != ROLES.len() {
            return Err(Status::InvalidAssets);
        }
        for (role, cursor) in ROLES.into_iter().zip(cursors) {
            if !self.system.can_apply() {
                return Err(if self.restore() { Status::Cancelled } else { Status::RestoreFailed });
            }
            self.changed = true;
            if !self.system.replace(role, cursor) {
                return Err(if self.restore() { Status::ApplyFailed } else { Status::RestoreFailed });
            }
        }
        if self.system.can_apply() {
            Ok(())
        } else {
            Err(if self.restore() { Status::Cancelled } else { Status::RestoreFailed })
        }
    }

    pub fn restore(&mut self) -> bool {
        if self.changed {
            self.changed = !self.system.restore();
        }
        !self.changed
    }
}

impl<T: SystemCursors> Drop for CursorSession<T> {
    fn drop(&mut self) {
        self.restore();
    }
}

fn send(output: &mut impl Write, status: Status) -> io::Result<()> {
    output.write_all(&[status.as_byte()])?;
    output.flush()
}

/// Only a private controller pipe can arm a ready worker. EOF before arming has no effect.
/// After a successful application any input or closure releases the Windows session.
pub fn run_worker<T: SystemCursors>(
    request: &mut impl Read,
    output: &mut impl Write,
    variant: Variant,
    system: T,
) -> io::Result<Status> {
    let mut token = [0; REQUEST_BYTES.len()];
    if request.read_exact(&mut token).is_err() || token != REQUEST_BYTES {
        return Ok(Status::Unavailable);
    }
    let mut session = CursorSession::new(system);
    let Some(cursors) = session.preload(variant) else {
        send(output, Status::InvalidAssets)?;
        return Ok(Status::InvalidAssets);
    };
    send(output, Status::Ready)?;
    let mut command = [0];
    if request.read_exact(&mut command).is_err() || command != [START] {
        return Ok(Status::Unavailable);
    }
    if let Err(status) = session.apply(cursors) {
        send(output, status)?;
        return Ok(status);
    }
    send(output, Status::Applied)?;
    // A read error still ends the lease. Drop independently retries a failed or unwound restore.
    let _ = request.read_exact(&mut command);
    let status = if session.restore() { Status::Restored } else { Status::RestoreFailed };
    let _ = send(output, status);
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, io::Cursor};

    type Calls = RefCell<Vec<&'static str>>;
    const NORMAL: Variant = Variant(Style::ModernShadow, Size::Normal);

    struct Fake<'a> {
        calls: &'a Calls,
        fail_preload: bool,
        fail_replace: bool,
        failed_restores: u8,
        permit_writes: usize,
    }

    impl SystemCursors for Fake<'_> {
        type Cursor = ();

        fn preload(&mut self, _: &[u8]) -> Option<Self::Cursor> {
            self.calls.borrow_mut().push("preload");
            (!self.fail_preload).then_some(())
        }

        fn can_apply(&mut self) -> bool { self.permit_writes > 0 }

        fn replace(&mut self, _: u32, (): Self::Cursor) -> bool {
            self.permit_writes = self.permit_writes.saturating_sub(1);
            self.calls.borrow_mut().push("replace");
            !self.fail_replace
        }

        fn restore(&mut self) -> bool {
            self.calls.borrow_mut().push("restore");
            let ok = self.failed_restores == 0;
            self.failed_restores = self.failed_restores.saturating_sub(1);
            ok
        }
    }

    fn fake(calls: &Calls) -> Fake<'_> {
        Fake { calls, fail_preload: false, fail_replace: false, failed_restores: 0, permit_writes: usize::MAX }
    }

    #[test]
    fn validates_all_bundled_styles_sizes_and_roles() {
        for style in ["modern_shadow", "modern_no_shadow", "classic_shadow", "classic_no_shadow"] {
            for size in ["normal", "large", "xl"] {
                let pack = assets::pack(Variant::parse(&format!("{style}/{size}")).unwrap());
                assert_eq!(pack.len(), ROLES.len());
                for (idx, bytes) in pack.into_iter().enumerate() {
                    for pixels in [32, 48, 64, 96, 128, 256] {
                        assert!(select_cursor(bytes, pixels, pixels).is_some(), "{style}/{size} role {}", ROLES[idx]);
                    }
                }
            }
        }
        for token in ["modern_shadow/Xl", "/normal", "modern_shadow/normal/extra", "../normal", "classic_shadow\\normal"] {
            assert_eq!(Variant::parse(token), None);
        }
    }

    #[test]
    fn rejects_cursor_data_outside_the_asset() {
        let mut bytes = assets::pack(NORMAL)[0].to_vec();
        bytes[18..22].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(select_cursor(&bytes, 32, 32).is_none());
    }

    #[test]
    fn worker_preloads_every_role_and_restores_when_controller_is_killed() {
        let calls = Calls::default();
        let mut output = Vec::new();
        let mut input = Cursor::new(b"MCA"); // EOF models the controller process closing its write handle.
        assert_eq!(run_worker(&mut input, &mut output, NORMAL, fake(&calls)).unwrap(), Status::Restored);
        assert_eq!(output, b"YOR");
        let calls = calls.into_inner();
        assert_eq!(calls[..14], ["preload"; 14]);
        assert_eq!(calls[14..28], ["replace"; 14]);
        assert_eq!(calls[28..], ["restore"]);
    }

    #[test]
    fn unsupported_input_or_preload_failure_never_changes_system_cursors() {
        for (input, failure, expected) in [(b"xxA", false, b"".as_slice()), (b"MCB", false, b"Y"), (b"MCA", true, b"I")] {
            let calls = Calls::default();
            let mut output = Vec::new();
            let mut system = fake(&calls);
            system.fail_preload = failure;
            run_worker(&mut Cursor::new(input), &mut output, NORMAL, system).unwrap();
            assert_eq!(output, expected);
            assert!(calls.into_inner().iter().all(|call| *call == "preload"));
        }
    }

    #[test]
    fn a_partial_apply_restores_and_reports_errors() {
        let calls = Calls::default();
        let mut system = fake(&calls);
        system.fail_replace = true;
        system.failed_restores = 1;
        let mut output = Vec::new();
        assert_eq!(run_worker(&mut Cursor::new(b"MCA"), &mut output, NORMAL, system).unwrap(), Status::RestoreFailed);
        assert_eq!(output, b"YX");
        assert_eq!(calls.into_inner()[14..], ["replace", "restore", "restore"]);
    }

    #[test]
    fn closing_the_pipe_during_apply_cancels_the_remaining_roles() {
        let calls = Calls::default();
        let mut system = fake(&calls);
        system.permit_writes = 1;
        let mut output = Vec::new();
        assert_eq!(run_worker(&mut Cursor::new(b"MCA"), &mut output, NORMAL, system).unwrap(), Status::Cancelled);
        assert_eq!(output, b"YC");
        assert_eq!(calls.into_inner()[14..], ["replace", "restore"]);
    }

    #[test]
    fn failure_to_report_application_still_restores_on_drop() {
        struct BrokenPipe(usize);

        impl Write for BrokenPipe {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                self.0 += 1;
                if self.0 == 1 { Ok(1) } else { Err(io::Error::from(io::ErrorKind::BrokenPipe)) }
            }

            fn flush(&mut self) -> io::Result<()> { Ok(()) }
        }

        let calls = Calls::default();
        assert!(run_worker(&mut Cursor::new(b"MCA"), &mut BrokenPipe(0), NORMAL, fake(&calls)).is_err());
        assert_eq!(calls.into_inner()[28..], ["restore"]);
    }
}
