// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

#[cfg(feature = "semver")]
use crate::semver_compat::semver_compat_string;

use crate::SingleInstanceCallback;
use std::ffi::CStr;
use tauri::{
    plugin::{self, TauriPlugin},
    AppHandle, Manager, RunEvent, Runtime,
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS, HWND,
        LPARAM, LRESULT, WPARAM,
    },
    Security::{
        Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1},
        PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
    },
    System::{
        DataExchange::COPYDATASTRUCT,
        LibraryLoader::GetModuleHandleW,
        Threading::{CreateMutexW, ReleaseMutex},
    },
    UI::WindowsAndMessaging::{
        self as w32wm, ChangeWindowMessageFilterEx, CreateWindowExW, DefWindowProcW, DestroyWindow,
        FindWindowW, RegisterClassExW, SendMessageW, CREATESTRUCTW, GWLP_USERDATA, GWL_STYLE,
        MSGFLT_ALLOW, WINDOW_LONG_PTR_INDEX, WM_COPYDATA, WM_CREATE, WM_DESTROY, WNDCLASSEXW,
        WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_OVERLAPPED,
        WS_POPUP, WS_VISIBLE,
    },
};

const WMCOPYDATA_SINGLE_INSTANCE_DATA: usize = 1542;

// LOCAL PATCH (see ../../PATCHES.md): the first instance claims the mutex below
// before it creates the message window that makes it reachable, so there is a
// window of time in which "already running" is true but "findable" is not. A
// second process starting inside that gap used to fall through and become a
// full second instance. These bound a retry across the gap instead.
//
// 40 x 25ms = one second. The gap being covered is a `RegisterClassExW` plus a
// `CreateWindowExW` — sub-millisecond unless the machine is thrashing, which is
// exactly the case that trips this (Explorer launching one process per file for
// a multi-selection). A second is orders of magnitude of headroom, and is only
// ever spent when there genuinely is no window to find.
/// LOCAL PATCH: security descriptor for the single-instance mutex.
///
/// `D:(A;;GA;;;WD)` grants access through the DACL. `S:(ML;;NW;;;LW)` labels the
/// object low-integrity with the no-write-up policy, which is the half that
/// matters: `CreateMutexW` always asks for full access, so a medium-integrity
/// process opening a mutex left behind by an elevated one is a write-up and is
/// refused unless the object sits at or below its level. Without this, "is an
/// instance already running?" cannot even be *asked* across an elevation
/// boundary — see PATCHES.md.
///
/// Granting Everyone looks broader than it is: the name is created in the
/// per-session object namespace (no `Global\` prefix), so only processes in the
/// same login session can name it at all.
const SINGLE_INSTANCE_MUTEX_SDDL: &str = "D:(A;;GA;;;WD)S:(ML;;NW;;;LW)";

const FIND_WINDOW_RETRIES: usize = 40;
const FIND_WINDOW_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(25);

struct MutexHandle(isize);

struct TargetWindowHandle(isize);

struct UserData<R: Runtime> {
    app: AppHandle<R>,
    callback: Box<SingleInstanceCallback<R>>,
}

impl<R: Runtime> UserData<R> {
    unsafe fn from_hwnd_raw(hwnd: HWND) -> *mut Self {
        GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut Self
    }

    unsafe fn from_hwnd<'a>(hwnd: HWND) -> &'a mut Self {
        &mut *Self::from_hwnd_raw(hwnd)
    }

    fn run_callback(&mut self, args: Vec<String>, cwd: String) {
        (self.callback)(&self.app, args, cwd)
    }
}

pub fn init<R: Runtime>(callback: Box<SingleInstanceCallback<R>>) -> TauriPlugin<R> {
    plugin::Builder::new("single-instance")
        .setup(|app, _api| {
            #[allow(unused_mut)]
            let mut id = app.config().identifier.clone();
            #[cfg(feature = "semver")]
            {
                id.push('_');
                id.push_str(semver_compat_string(&app.package_info().version).as_str());
            }

            let class_name = encode_wide(format!("{id}-sic"));
            let window_name = encode_wide(format!("{id}-siw"));
            let mutex_name = encode_wide(format!("{id}-sim"));

            // LOCAL PATCH: created with an explicit descriptor rather than a
            // null one, so the mutex stays openable from a process at a
            // different elevation. `GetLastError` is read before `LocalFree`,
            // which would otherwise clobber it.
            let mut psd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
            let sddl = encode_wide(SINGLE_INSTANCE_MUTEX_SDDL);
            let have_sd = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut psd,
                    std::ptr::null_mut(),
                )
            } != 0;
            let sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: psd,
                bInheritHandle: 0,
            };
            let hmutex = unsafe {
                CreateMutexW(
                    if have_sd { &sa } else { std::ptr::null() },
                    true.into(),
                    mutex_name.as_ptr(),
                )
            };
            let create_error = unsafe { GetLastError() };
            if have_sd {
                unsafe { LocalFree(psd as _) };
            }

            // LOCAL PATCH: ERROR_ACCESS_DENIED counts as "already running" too.
            // It is what an unelevated process gets when an elevated instance
            // created the mutex before this descriptor existed — the app is up,
            // and its window is still worth looking for even though no handle
            // came back. Paired with the null check so a stale error code left
            // by some earlier call cannot be mistaken for this one: access
            // denied only means anything when the create actually failed.
            if create_error == ERROR_ALREADY_EXISTS
                || (hmutex.is_null() && create_error == ERROR_ACCESS_DENIED)
            {
                unsafe {
                    // LOCAL PATCH: retry rather than take a single null answer
                    // as proof that no first instance exists — it may simply
                    // not have reached `create_event_target_window` yet.
                    let mut hwnd = FindWindowW(class_name.as_ptr(), window_name.as_ptr());
                    for _ in 0..FIND_WINDOW_RETRIES {
                        if !hwnd.is_null() {
                            break;
                        }
                        std::thread::sleep(FIND_WINDOW_RETRY_DELAY);
                        hwnd = FindWindowW(class_name.as_ptr(), window_name.as_ptr());
                    }

                    if !hwnd.is_null() {
                        let cwd = std::env::current_dir().unwrap_or_default();
                        let cwd = cwd.to_str().unwrap_or_default();

                        let args = std::env::args().collect::<Vec<String>>().join("|");

                        let data = format!("{cwd}|{args}\0",);

                        let bytes = data.as_bytes();
                        let cds = COPYDATASTRUCT {
                            dwData: WMCOPYDATA_SINGLE_INSTANCE_DATA,
                            cbData: bytes.len() as _,
                            lpData: bytes.as_ptr() as _,
                        };

                        // LOCAL PATCH: upstream discards this result and exits
                        // regardless. UIPI silently drops a message sent to a
                        // window owned by a higher-integrity process, so an
                        // unelevated launch against an elevated instance used to
                        // die here having delivered nothing — the file the user
                        // double-clicked simply never opened, with no window and
                        // no error to show for it. The receiving side now lets
                        // WM_COPYDATA through (see create_event_target_window),
                        // but if the send is refused anyway, fall through and
                        // run normally rather than swallow the file.
                        //
                        // The window proc returns 1 for a delivered message, so
                        // zero means it never arrived.
                        let delivered = SendMessageW(hwnd, WM_COPYDATA, 0, &cds as *const _ as _);

                        if delivered != 0 {
                            app.cleanup_before_exit();
                            std::process::exit(0);
                        }
                    }

                    // LOCAL PATCH: no window found, or one found that would not
                    // take the message. Run as a normal instance — but drop this
                    // handle first.
                    // `CreateMutexW` on an existing name hands back an open
                    // handle without ownership, and a named object lives as
                    // long as any handle to it does. Holding it would keep the
                    // name alive after the real first instance exited, leaving
                    // every later launch seeing ERROR_ALREADY_EXISTS with no
                    // window to find — one lost race would disable
                    // single-instancing for the rest of the login session.
                    // (Null when the create failed outright with access denied,
                    // which `CloseHandle` would reject; skip it.)
                    if !hmutex.is_null() {
                        CloseHandle(hmutex);
                    }
                }
            } else {
                app.manage(MutexHandle(hmutex as _));

                let userdata = UserData {
                    app: app.clone(),
                    callback,
                };
                let userdata = Box::into_raw(Box::new(userdata));
                let hwnd = create_event_target_window::<R>(&class_name, &window_name, userdata);
                app.manage(TargetWindowHandle(hwnd as _));
            }

            Ok(())
        })
        .on_event(|app, event| {
            if let RunEvent::Exit = event {
                destroy(app);
            }
        })
        .build()
}

pub fn destroy<R: Runtime, M: Manager<R>>(manager: &M) {
    if let Some(hmutex) = manager.try_state::<MutexHandle>() {
        unsafe {
            ReleaseMutex(hmutex.0 as _);
            CloseHandle(hmutex.0 as _);
        }
    }
    if let Some(hwnd) = manager.try_state::<TargetWindowHandle>() {
        unsafe { DestroyWindow(hwnd.0 as _) };
    }
}

unsafe extern "system" fn single_instance_window_proc<R: Runtime>(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_CREATE => {
            let create_struct = &*(lparam as *const CREATESTRUCTW);
            let userdata = create_struct.lpCreateParams as *const UserData<R>;
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, userdata as _);
            0
        }

        WM_COPYDATA => {
            let cds_ptr = lparam as *const COPYDATASTRUCT;
            if (*cds_ptr).dwData == WMCOPYDATA_SINGLE_INSTANCE_DATA {
                let userdata = UserData::<R>::from_hwnd(hwnd);

                let data = CStr::from_ptr((*cds_ptr).lpData as _).to_string_lossy();
                let mut s = data.split('|');
                let cwd = s.next().unwrap();
                let args = s.map(|s| s.to_string()).collect();

                userdata.run_callback(args, cwd.to_string());
            }
            1
        }

        WM_DESTROY => {
            let userdata = UserData::<R>::from_hwnd_raw(hwnd);
            drop(Box::from_raw(userdata));
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn create_event_target_window<R: Runtime>(
    class_name: &[u16],
    window_name: &[u16],
    userdata: *const UserData<R>,
) -> HWND {
    unsafe {
        let class = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            style: 0,
            lpfnWndProc: Some(single_instance_window_proc::<R>),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: GetModuleHandleW(std::ptr::null()),
            hIcon: std::ptr::null_mut(),
            hCursor: std::ptr::null_mut(),
            hbrBackground: std::ptr::null_mut(),
            lpszMenuName: std::ptr::null(),
            lpszClassName: class_name.as_ptr(),
            hIconSm: std::ptr::null_mut(),
        };

        RegisterClassExW(&class);

        let hwnd = CreateWindowExW(
            WS_EX_NOACTIVATE
            | WS_EX_TRANSPARENT
            | WS_EX_LAYERED
            // WS_EX_TOOLWINDOW prevents this window from ever showing up in the taskbar, which
            // we want to avoid. If you remove this style, this window won't show up in the
            // taskbar *initially*, but it can show up at some later point. This can sometimes
            // happen on its own after several hours have passed, although this has proven
            // difficult to reproduce. Alternatively, it can be manually triggered by killing
            // `explorer.exe` and then starting the process back up.
            // It is unclear why the bug is triggered by waiting for several hours.
            | WS_EX_TOOLWINDOW,
            class_name.as_ptr(),
            window_name.as_ptr(),
            WS_OVERLAPPED,
            0,
            0,
            0,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            GetModuleHandleW(std::ptr::null()),
            userdata as _,
        );
        // LOCAL PATCH: let a lower-integrity process reach this window. UIPI
        // drops messages sent up an elevation boundary unless the receiver opts
        // in per message, and WM_COPYDATA is the only message this window exists
        // to receive. Without it, an instance started elevated is invisible to
        // every ordinary double-click that follows.
        //
        // Note what this accepts: any process in this session can now hand us a
        // command line to act on. That is the point of the plugin — it is how a
        // second launch forwards its arguments — but it does mean an elevated
        // instance will act on paths chosen by an unelevated one. The payload is
        // a list of files to open, and the app treats it as exactly that.
        ChangeWindowMessageFilterEx(hwnd, WM_COPYDATA, MSGFLT_ALLOW, std::ptr::null_mut());

        SetWindowLongPtrW(
            hwnd,
            GWL_STYLE,
            // The window technically has to be visible to receive WM_PAINT messages (which are used
            // for delivering events during resizes), but it isn't displayed to the user because of
            // the LAYERED style.
            (WS_VISIBLE | WS_POPUP) as isize,
        );
        hwnd
    }
}

pub fn encode_wide(string: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    std::os::windows::prelude::OsStrExt::encode_wide(string.as_ref())
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(target_pointer_width = "32")]
#[allow(non_snake_case)]
unsafe fn SetWindowLongPtrW(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX, value: isize) -> isize {
    w32wm::SetWindowLongW(hwnd, index, value as _) as _
}

#[cfg(target_pointer_width = "64")]
#[allow(non_snake_case)]
unsafe fn SetWindowLongPtrW(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX, value: isize) -> isize {
    w32wm::SetWindowLongPtrW(hwnd, index, value)
}

#[cfg(target_pointer_width = "32")]
#[allow(non_snake_case)]
unsafe fn GetWindowLongPtrW(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX) -> isize {
    w32wm::GetWindowLongW(hwnd, index) as _
}

#[cfg(target_pointer_width = "64")]
#[allow(non_snake_case)]
unsafe fn GetWindowLongPtrW(hwnd: HWND, index: WINDOW_LONG_PTR_INDEX) -> isize {
    w32wm::GetWindowLongPtrW(hwnd, index)
}
