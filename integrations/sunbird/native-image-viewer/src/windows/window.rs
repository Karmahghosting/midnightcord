/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::{
    cell::{Cell, RefCell},
    ffi::c_void,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::{self, NonNull},
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Instant,
};

use windows_sys::Win32::{
    Foundation::{HANDLE, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WAIT_OBJECT_0, WAIT_TIMEOUT, WPARAM},
    Graphics::{
        Gdi::{BeginPaint, EndPaint, InvalidateRect, PAINTSTRUCT, ScreenToClient},
        GdiPlus::{GdipCreateFromHDC, GdipDeleteGraphics, GdipGraphicsClear},
    },
    System::{
        LibraryLoader::{
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            GetModuleHandleExW,
        },
        Threading::{CreateEventW, GetCurrentThreadId, INFINITE, SetEvent},
    },
    UI::{
        Input::KeyboardAndMouse::{GetCapture, ReleaseCapture, SetCapture, VK_ESCAPE},
        WindowsAndMessaging::{
            CW_USEDEFAULT, CreateWindowExW, DefWindowProcW, DestroyWindow,
            DispatchMessageW, GetClientRect, GetWindowThreadProcessId, IDC_ARROW,
            LoadCursorW, MSG, MWMO_INPUTAVAILABLE, MsgWaitForMultipleObjectsEx, PM_REMOVE,
            PeekMessageW, PostQuitMessage, QS_ALLINPUT, RegisterClassExW, SW_SHOWNORMAL,
            ShowWindow, TranslateMessage, UnregisterClassW, WM_CANCELMODE,
            WM_CAPTURECHANGED, WM_CLOSE, WM_DESTROY, WM_ERASEBKGND, WM_KEYDOWN, WM_KILLFOCUS,
            WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_NCCREATE,
            WM_PAINT, WM_QUIT, WM_SIZE, WNDCLASSEXW, WS_OVERLAPPEDWINDOW,
        },
    },
};

use super::{decoded::{GdiPlus, Image}, paint, status};
use crate::{PixelSize, Point, Viewer, request::Request};

const CLASS_NAME: windows_sys::core::PCWSTR = windows_sys::w!("MidnightcordImageZoom");
const TITLE: windows_sys::core::PCWSTR = windows_sys::w!("Midnightcord · ImageZoom");
const BACKGROUND: u32 = 0xff1e_1f22;
const MK_SHIFT: usize = 0x0004;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    Opening,
    Open,
    Closed,
    Failed,
}

pub(super) struct Control {
    cancel_event: OwnedHandle,
    cancelled: AtomicBool,
    phase: Mutex<Phase>,
    last_painted_lens: Mutex<Option<(f64, f64)>>,
}

impl Control {
    pub(super) fn new() -> Option<Self> {
        // SAFETY: An unnamed, initially clear manual-reset event belongs to this viewer only.
        let event = NonNull::new(unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) })?;
        Some(Self {
            // SAFETY: CreateEventW returned an owned kernel handle.
            cancel_event: unsafe { OwnedHandle::from_raw_handle(event.as_ptr()) },
            cancelled: AtomicBool::new(false),
            phase: Mutex::new(Phase::Opening),
            last_painted_lens: Mutex::new(None),
        })
    }

    pub(super) fn spawn(request: Request) -> Option<Arc<Self>> {
        let control = Arc::new(Self::new()?);
        let worker = Arc::clone(&control);
        thread::Builder::new().name("midnightcord-image-zoom".into()).spawn(move || {
            let success = run(&worker, request).is_some();
            let mut phase = worker.phase.lock().unwrap_or_else(PoisonError::into_inner);
            *phase = if success || worker.cancelled() { Phase::Closed } else { Phase::Failed };
        }).ok()?;
        Some(control)
    }

    pub(super) fn phase(&self) -> Phase {
        *self.phase.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn snapshot(&self) -> (Phase, Option<(f64, f64)>) {
        let phase = self.phase.lock().unwrap_or_else(PoisonError::into_inner);
        let lens = self.last_painted_lens.lock().unwrap_or_else(PoisonError::into_inner);
        let values = if !self.cancelled() && matches!(*phase, Phase::Open | Phase::Closed) { *lens } else { None };
        (*phase, values)
    }

    fn record_painted_lens(&self, values: (f64, f64)) {
        let mut lens = self.last_painted_lens.lock().unwrap_or_else(PoisonError::into_inner);
        if !self.cancelled() {
            *lens = Some(values);
        }
    }

    pub(super) fn cancel(&self) {
        let _phase = self.phase.lock().unwrap_or_else(PoisonError::into_inner);
        self.cancelled.store(true, Ordering::Release);
        *self.last_painted_lens.lock().unwrap_or_else(PoisonError::into_inner) = None;
        // SAFETY: The event belongs to self and remains open until the worker exits.
        unsafe { SetEvent(self.cancel_event.as_raw_handle()) };
    }

    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    fn show(&self, hwnd: HWND) {
        let mut phase = self.phase.lock().unwrap_or_else(PoisonError::into_inner);
        if !self.cancelled() {
            // SAFETY: Called by the worker that owns hwnd. The window procedure does not acquire
            // this lock. Serialize display with cancellation so a revoked request stays hidden.
            unsafe { ShowWindow(hwnd, SW_SHOWNORMAL) };
            *phase = Phase::Open;
        }
    }
}

struct WindowData<'a> {
    control: &'a Control,
    image: &'a Image<'a>,
    geometry: RefCell<Viewer>,
    hwnd: Cell<HWND>,
}

thread_local! {
    static WINDOW_DATA: Cell<*const c_void> = const { Cell::new(ptr::null()) };
}

struct RegisteredData<'a> {
    _data: &'a WindowData<'a>,
}

impl<'a> RegisteredData<'a> {
    fn new(data: &'a WindowData<'a>) -> Self {
        WINDOW_DATA.with(|slot| slot.set((data as *const WindowData<'_>).cast()));
        Self { _data: data }
    }
}

impl Drop for RegisteredData<'_> {
    fn drop(&mut self) {
        WINDOW_DATA.with(|slot| slot.set(ptr::null()));
    }
}

struct WindowClass(HINSTANCE);

impl WindowClass {
    fn register() -> Option<Self> {
        let mut module = ptr::null_mut();
        // SAFETY: Identify only the module containing our own window procedure.
        if unsafe {
            GetModuleHandleExW(
                GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                window_proc as *const u16,
                &mut module,
            )
        } == 0 { return None; }
        // SAFETY: We register an application-local class with a system cursor and our own procedure.
        let class = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            hInstance: module,
            hCursor: unsafe { LoadCursorW(ptr::null_mut(), IDC_ARROW) },
            lpszClassName: CLASS_NAME,
            lpfnWndProc: Some(window_proc),
            ..Default::default()
        };
        (unsafe { RegisterClassExW(&class) } != 0).then_some(Self(module))
    }
}

impl Drop for WindowClass {
    fn drop(&mut self) {
        // SAFETY: The worker unregisters the class after destroying its last window.
        unsafe { UnregisterClassW(CLASS_NAME, self.0) };
    }
}

fn run(control: &Control, request: Request) -> Option<()> {
    if control.cancelled() {
        return Some(());
    }
    let gdi = GdiPlus::start()?;
    let image = Image::decode(&gdi, request.image, request.size, || control.cancelled())?;
    if control.cancelled() {
        return Some(());
    }
    let class = WindowClass::register()?;
    let viewport = PixelSize { width: 0, height: 0 };
    let data = WindowData {
        control,
        image: &image,
        geometry: RefCell::new(Viewer::new(request.size, viewport, request.settings)?),
        hwnd: Cell::new(ptr::null_mut()),
    };
    let _registered = RegisteredData::new(&data);
    let width = request.size.width.clamp(320, 960) as i32;
    let height = request.size.height.clamp(240, 720) as i32;
    // SAFETY: This creates our own initially hidden window on its dedicated thread. The worker's
    // registered window data and class stay alive until the window is destroyed.
    let hwnd = unsafe {
        CreateWindowExW(
            0, CLASS_NAME, TITLE, WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT,
            width, height, ptr::null_mut(), ptr::null_mut(), class.0,
            ptr::null(),
        )
    };
    if hwnd.is_null() {
        return None;
    }
    control.show(hwnd);
    let waited = message_loop(&data);
    data.geometry.borrow_mut().revoke();
    // SAFETY: DestroyWindow acts only on a live window belonging to this worker. The worker
    // creates exactly one window, so a freed HWND cannot resolve to a different one of ours.
    if unsafe { GetWindowThreadProcessId(hwnd, ptr::null_mut()) == GetCurrentThreadId() } {
        unsafe { DestroyWindow(hwnd) };
    }
    waited
}

fn message_loop(data: &WindowData<'_>) -> Option<()> {
    let control = data.control;
    let events: [HANDLE; 1] = [control.cancel_event.as_raw_handle()];
    let start = Instant::now();
    let mut frame = 0;
    while !control.cancelled() && !data.hwnd.get().is_null() {
        let mut timeout = INFINITE;
        if let Some(animation) = &data.image.animation {
            let (next, wait) = animation.position(start.elapsed().as_millis());
            if next != frame && !control.cancelled() {
                if !data.image.select_frame(next) {
                    return None;
                }
                frame = next;
                // SAFETY: Invalidation is restricted to this worker's still-live window.
                unsafe { InvalidateRect(data.hwnd.get(), ptr::null(), 0) };
            }
            timeout = wait.unwrap_or(INFINITE);
        }
        // SAFETY: The worker waits only on its own event and its own message queue.
        let wait = unsafe { MsgWaitForMultipleObjectsEx(1, events.as_ptr(), timeout, QS_ALLINPUT, MWMO_INPUTAVAILABLE) };
        if wait == WAIT_OBJECT_0 {
            return Some(());
        }
        if wait == WAIT_TIMEOUT {
            continue;
        }
        if wait != WAIT_OBJECT_0 + 1 {
            return None;
        }
        let mut message = MSG::default();
        // Bound each batch so sustained input does not starve animation or cancellation.
        for _ in 0..32 {
            // SAFETY: MSG is writable, and the worker dispatches messages from its own queue.
            if control.cancelled() || data.hwnd.get().is_null()
                || unsafe { PeekMessageW(&mut message, ptr::null_mut(), 0, 0, PM_REMOVE) } == 0
            {
                break;
            }
            if message.message == WM_QUIT {
                return Some(());
            }
            unsafe {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }
    Some(())
}

fn coordinates(packed: LPARAM) -> POINT {
    POINT { x: i32::from(packed as i16), y: i32::from((packed >> 16) as i16) }
}

fn point(position: POINT) -> Point {
    Point { x: f64::from(position.x), y: f64::from(position.y) }
}

fn resize(hwnd: HWND, data: &WindowData<'_>) {
    let mut bounds = RECT::default();
    // SAFETY: hwnd belongs to this callback and bounds is writable.
    if unsafe { GetClientRect(hwnd, &mut bounds) } != 0 {
        let (Ok(width), Ok(height)) = (u32::try_from(bounds.right), u32::try_from(bounds.bottom)) else { return };
        if let Ok(mut viewer) = data.geometry.try_borrow_mut() {
            viewer.resize(PixelSize { width, height });
        }
    }
}

fn draw(hwnd: HWND, data: &WindowData<'_>) {
    let mut region = PAINTSTRUCT::default();
    // SAFETY: BeginPaint and EndPaint on this WM_PAINT borrow the OS paint target for our window.
    unsafe {
        let dc = BeginPaint(hwnd, &mut region);
        if !dc.is_null() {
            let mut graphics = ptr::null_mut();
            if status(GdipCreateFromHDC(dc, &mut graphics)).is_ok() {
                if let Some(graphics) = NonNull::new(graphics) {
                    GdipGraphicsClear(graphics.as_ptr(), BACKGROUND);
                    if !data.control.cancelled()
                        && let Ok(viewer) = data.geometry.try_borrow()
                        && paint(graphics, data.image.bitmap, &viewer).is_ok()
                        && let Some(values) = viewer.saved_lens()
                    {
                        data.control.record_painted_lens(values);
                    }
                    GdipDeleteGraphics(graphics.as_ptr());
                }
            }
        }
        EndPaint(hwnd, &region);
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    // SAFETY: RegisteredData borrows our live state for the lifetime of this window. The
    // pointer comes from our worker thread, never the incoming message or another window.
    unsafe {
        let pointer = WINDOW_DATA.with(Cell::get).cast::<WindowData<'_>>();
        let Some(data) = pointer.as_ref() else { return DefWindowProcW(hwnd, message, wparam, lparam) };
        if message == WM_NCCREATE && data.hwnd.get().is_null() {
            data.hwnd.set(hwnd);
        }
        if data.hwnd.get() != hwnd {
            return DefWindowProcW(hwnd, message, wparam, lparam);
        }
        match message {
            WM_DESTROY => {
                data.hwnd.set(ptr::null_mut());
                PostQuitMessage(0);
                return 0;
            }
            WM_CLOSE => {
                DestroyWindow(hwnd);
                return 0;
            }
            WM_KEYDOWN if wparam == usize::from(VK_ESCAPE) => {
                DestroyWindow(hwnd);
                return 0;
            }
            WM_ERASEBKGND => return 1,
            WM_PAINT => {
                draw(hwnd, data);
                return 0;
            }
            WM_SIZE => {
                resize(hwnd, data);
                InvalidateRect(hwnd, ptr::null(), 0);
            }
            WM_LBUTTONDOWN if !data.control.cancelled() => {
                let pressed = data.geometry.try_borrow_mut().is_ok_and(|mut viewer| {
                    viewer.press_pointer(point(coordinates(lparam)))
                });
                if pressed {
                    SetCapture(hwnd);
                    InvalidateRect(hwnd, ptr::null(), 0);
                }
                return 0;
            }
            WM_MOUSEMOVE if GetCapture() == hwnd => {
                if let Ok(mut viewer) = data.geometry.try_borrow_mut() {
                    viewer.move_pointer(point(coordinates(lparam)));
                }
                InvalidateRect(hwnd, ptr::null(), 0);
                return 0;
            }
            WM_LBUTTONUP | WM_CANCELMODE | WM_CAPTURECHANGED | WM_KILLFOCUS => {
                if let Ok(mut viewer) = data.geometry.try_borrow_mut() {
                    viewer.release_pointer();
                }
                if message != WM_CAPTURECHANGED && GetCapture() == hwnd {
                    ReleaseCapture();
                }
                InvalidateRect(hwnd, ptr::null(), 0);
            }
            WM_MOUSEWHEEL if GetCapture() == hwnd => {
                let mut position = coordinates(lparam);
                if ScreenToClient(hwnd, &mut position) != 0 {
                    if let Ok(mut viewer) = data.geometry.try_borrow_mut() {
                        viewer.wheel(point(position), (wparam >> 16) as i16, wparam & MK_SHIFT != 0);
                    }
                    InvalidateRect(hwnd, ptr::null(), 0);
                }
                return 0;
            }
            _ => {}
        }
        DefWindowProcW(hwnd, message, wparam, lparam)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    #[test]
    fn cursor_coordinates_are_signed_for_secondary_monitors() {
        let packed = (u32::from((-120_i16) as u16) | (u32::from((-15_i16) as u16) << 16)) as LPARAM;
        let result = coordinates(packed);
        assert_eq!((result.x, result.y), (-120, -15));
    }

    #[test]
    fn keeps_the_last_painted_geometry_on_normal_close_and_wakes_the_worker_on_revocation() {
        let control = Control::new().unwrap();
        // SAFETY: The control's owned event is live. A zero timeout never waits for a new event.
        let check_event = || unsafe { WaitForSingleObject(control.cancel_event.as_raw_handle(), 0) };
        assert_eq!(check_event(), WAIT_TIMEOUT);
        assert_eq!(control.snapshot().1, None);
        *control.phase.lock().unwrap() = Phase::Open;
        control.record_painted_lens((2.5, 150.0));
        *control.phase.lock().unwrap() = Phase::Closed;
        assert_eq!(control.snapshot().1, Some((2.5, 150.0)));
        *control.phase.lock().unwrap() = Phase::Failed;
        assert_eq!(control.snapshot().1, None);
        control.cancel();
        assert_eq!(check_event(), WAIT_OBJECT_0);
        control.record_painted_lens((3.0, 175.0));
        *control.phase.lock().unwrap() = Phase::Closed;
        assert_eq!(control.snapshot().1, None);
    }
}
