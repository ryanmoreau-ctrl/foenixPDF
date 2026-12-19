# Local patches

Vendored copy of `tauri-plugin-single-instance` **2.4.3**, taken verbatim from
crates.io and then patched. Every divergence from upstream is marked in the
source with a `LOCAL PATCH` comment, and the whole diff is reproduced below.

Only `src/platform_impl/windows.rs` and the `windows-sys` feature list in
`Cargo.toml` differ. `linux.rs` and `macos.rs` are untouched, as are `lib.rs`
and `semver_compat.rs`.

Two independent faults are fixed. Both end the same way — a second copy of the
app, or a file that silently never opens — and both are Windows-only.

## Fault 1: the startup race

Upstream proves "an instance is already running" with a named mutex, but
*reaches* that instance through a hidden message-only window — and it creates
the mutex before it creates the window. A second process starting in between
sees `ERROR_ALREADY_EXISTS`, gets a null `FindWindowW`, and then falls through
both branches of the `if`: it neither forwards its command line nor registers
itself, so it boots as a second copy of the app.

It also leaves a second problem behind. That process holds an open handle to the
named mutex it never registered, and a named kernel object survives as long as
any handle to it does. Once the first instance exits, the name is still taken but
no window exists to find, so *every* later launch takes the same dead branch. A
single lost race disables single-instancing for the rest of the login session.

The realistic trigger is a multi-selection in Explorer: one process per file, all
contending for CPU and disk, which is exactly when the first instance can be
descheduled between the two calls.

**Fix:** retry `FindWindowW` for up to one second (40 x 25ms) instead of treating
a single null as proof that no instance exists, and close the mutex handle before
falling through so a lost race cannot poison later launches.

## Fault 2: UIPI across an elevation boundary

If one instance runs elevated and the next does not, User Interface Privilege
Isolation blocks the handoff — and upstream never notices. It ignores the return
value of `SendMessageW` and calls `exit(0)` unconditionally, so the unelevated
process dies having delivered nothing. No second window, no error, no tab: the
PDF the user double-clicked just fails to open. Of the two faults this is the
more likely to be hit in practice, because it needs no race — it reproduces every
single time, and only ever needs someone to have used "Run as administrator"
once.

The mutex is exposed to the same boundary. `CreateMutexW` always requests full
access, so opening one left by an elevated process is a write-up and can be
refused outright, leaving the second instance unable even to ask whether the
first exists.

**Fix**, in three parts:

1. The receiving window calls `ChangeWindowMessageFilterEx(hwnd, WM_COPYDATA,
   MSGFLT_ALLOW, ...)`, which is the documented opt-in for accepting a message
   from lower down. This is the actual repair — the other two are what make it
   reachable and what happens if it still fails.
2. The mutex is created with an explicit security descriptor
   (`D:(A;;GA;;;WD)S:(ML;;NW;;;LW)`) so it can be opened across elevations, and
   `ERROR_ACCESS_DENIED` from `CreateMutexW` is now treated as "already running"
   — covering a mutex left by an elevated instance of an *older* build that
   predates the descriptor.
3. `SendMessageW`'s result is checked. If the message was refused anyway, the
   process falls through and runs as an ordinary instance instead of exiting.
   That gives up single-instancing for that launch, which is the whole point of
   the plugin — but the user's file opens, and a spare window is a far better
   failure than a double-click that does nothing.

### What part 1 accepts

Allowing `WM_COPYDATA` through means any process in this login session can hand
the app a command line to act on, and an elevated instance will act on paths
chosen by an unelevated one. That is inherent to what the plugin does — the
message *is* the forwarded argument list — and the payload is a list of files to
open, which is how the app treats it. Granting Everyone in the DACL is likewise
narrower than it reads: the object name has no `Global\` prefix, so it lives in
the per-session namespace and only same-session processes can name it.

## Updating

On a version bump, re-copy upstream and re-apply. Upstream has fixed a fault if:

- `FindWindowW` is still called exactly once — fault 1 is still present;
- `SendMessageW`'s return value is discarded, or `ChangeWindowMessageFilterEx`
  does not appear — fault 2 is still present.

If both are fixed, delete this directory and restore the crates.io dependency in
`src-tauri/Cargo.toml`.

## Diff against upstream 2.4.3

```diff
--- upstream/src/platform_impl/windows.rs
+++ src/platform_impl/windows.rs
@@ -12,22 +12,59 @@
     AppHandle, Manager, RunEvent, Runtime,
 };
 use windows_sys::Win32::{
-    Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HWND, LPARAM, LRESULT, WPARAM},
+    Foundation::{
+        CloseHandle, GetLastError, LocalFree, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS, HWND,
+        LPARAM, LRESULT, WPARAM,
+    },
+    Security::{
+        Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1},
+        PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
+    },
     System::{
         DataExchange::COPYDATASTRUCT,
         LibraryLoader::GetModuleHandleW,
         Threading::{CreateMutexW, ReleaseMutex},
     },
     UI::WindowsAndMessaging::{
-        self as w32wm, CreateWindowExW, DefWindowProcW, DestroyWindow, FindWindowW,
-        RegisterClassExW, SendMessageW, CREATESTRUCTW, GWLP_USERDATA, GWL_STYLE,
-        WINDOW_LONG_PTR_INDEX, WM_COPYDATA, WM_CREATE, WM_DESTROY, WNDCLASSEXW, WS_EX_LAYERED,
-        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_OVERLAPPED, WS_POPUP, WS_VISIBLE,
+        self as w32wm, ChangeWindowMessageFilterEx, CreateWindowExW, DefWindowProcW, DestroyWindow,
+        FindWindowW, RegisterClassExW, SendMessageW, CREATESTRUCTW, GWLP_USERDATA, GWL_STYLE,
+        MSGFLT_ALLOW, WINDOW_LONG_PTR_INDEX, WM_COPYDATA, WM_CREATE, WM_DESTROY, WNDCLASSEXW,
+        WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_OVERLAPPED,
+        WS_POPUP, WS_VISIBLE,
     },
 };
 
 const WMCOPYDATA_SINGLE_INSTANCE_DATA: usize = 1542;
 
+// LOCAL PATCH (see ../../PATCHES.md): the first instance claims the mutex below
+// before it creates the message window that makes it reachable, so there is a
+// window of time in which "already running" is true but "findable" is not. A
+// second process starting inside that gap used to fall through and become a
+// full second instance. These bound a retry across the gap instead.
+//
+// 40 x 25ms = one second. The gap being covered is a `RegisterClassExW` plus a
+// `CreateWindowExW` — sub-millisecond unless the machine is thrashing, which is
+// exactly the case that trips this (Explorer launching one process per file for
+// a multi-selection). A second is orders of magnitude of headroom, and is only
+// ever spent when there genuinely is no window to find.
+/// LOCAL PATCH: security descriptor for the single-instance mutex.
+///
+/// `D:(A;;GA;;;WD)` grants access through the DACL. `S:(ML;;NW;;;LW)` labels the
+/// object low-integrity with the no-write-up policy, which is the half that
+/// matters: `CreateMutexW` always asks for full access, so a medium-integrity
+/// process opening a mutex left behind by an elevated one is a write-up and is
+/// refused unless the object sits at or below its level. Without this, "is an
+/// instance already running?" cannot even be *asked* across an elevation
+/// boundary — see PATCHES.md.
+///
+/// Granting Everyone looks broader than it is: the name is created in the
+/// per-session object namespace (no `Global\` prefix), so only processes in the
+/// same login session can name it at all.
+const SINGLE_INSTANCE_MUTEX_SDDL: &str = "D:(A;;GA;;;WD)S:(ML;;NW;;;LW)";
+
+const FIND_WINDOW_RETRIES: usize = 40;
+const FIND_WINDOW_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(25);
+
 struct MutexHandle(isize);
 
 struct TargetWindowHandle(isize);
@@ -66,12 +103,59 @@
             let window_name = encode_wide(format!("{id}-siw"));
             let mutex_name = encode_wide(format!("{id}-sim"));
 
-            let hmutex =
-                unsafe { CreateMutexW(std::ptr::null(), true.into(), mutex_name.as_ptr()) };
-
-            if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
+            // LOCAL PATCH: created with an explicit descriptor rather than a
+            // null one, so the mutex stays openable from a process at a
+            // different elevation. `GetLastError` is read before `LocalFree`,
+            // which would otherwise clobber it.
+            let mut psd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
+            let sddl = encode_wide(SINGLE_INSTANCE_MUTEX_SDDL);
+            let have_sd = unsafe {
+                ConvertStringSecurityDescriptorToSecurityDescriptorW(
+                    sddl.as_ptr(),
+                    SDDL_REVISION_1,
+                    &mut psd,
+                    std::ptr::null_mut(),
+                )
+            } != 0;
+            let sa = SECURITY_ATTRIBUTES {
+                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
+                lpSecurityDescriptor: psd,
+                bInheritHandle: 0,
+            };
+            let hmutex = unsafe {
+                CreateMutexW(
+                    if have_sd { &sa } else { std::ptr::null() },
+                    true.into(),
+                    mutex_name.as_ptr(),
+                )
+            };
+            let create_error = unsafe { GetLastError() };
+            if have_sd {
+                unsafe { LocalFree(psd as _) };
+            }
+
+            // LOCAL PATCH: ERROR_ACCESS_DENIED counts as "already running" too.
+            // It is what an unelevated process gets when an elevated instance
+            // created the mutex before this descriptor existed — the app is up,
+            // and its window is still worth looking for even though no handle
+            // came back. Paired with the null check so a stale error code left
+            // by some earlier call cannot be mistaken for this one: access
+            // denied only means anything when the create actually failed.
+            if create_error == ERROR_ALREADY_EXISTS
+                || (hmutex.is_null() && create_error == ERROR_ACCESS_DENIED)
+            {
                 unsafe {
-                    let hwnd = FindWindowW(class_name.as_ptr(), window_name.as_ptr());
+                    // LOCAL PATCH: retry rather than take a single null answer
+                    // as proof that no first instance exists — it may simply
+                    // not have reached `create_event_target_window` yet.
+                    let mut hwnd = FindWindowW(class_name.as_ptr(), window_name.as_ptr());
+                    for _ in 0..FIND_WINDOW_RETRIES {
+                        if !hwnd.is_null() {
+                            break;
+                        }
+                        std::thread::sleep(FIND_WINDOW_RETRY_DELAY);
+                        hwnd = FindWindowW(class_name.as_ptr(), window_name.as_ptr());
+                    }
 
                     if !hwnd.is_null() {
                         let cwd = std::env::current_dir().unwrap_or_default();
@@ -88,11 +172,42 @@
                             lpData: bytes.as_ptr() as _,
                         };
 
-                        SendMessageW(hwnd, WM_COPYDATA, 0, &cds as *const _ as _);
+                        // LOCAL PATCH: upstream discards this result and exits
+                        // regardless. UIPI silently drops a message sent to a
+                        // window owned by a higher-integrity process, so an
+                        // unelevated launch against an elevated instance used to
+                        // die here having delivered nothing — the file the user
+                        // double-clicked simply never opened, with no window and
+                        // no error to show for it. The receiving side now lets
+                        // WM_COPYDATA through (see create_event_target_window),
+                        // but if the send is refused anyway, fall through and
+                        // run normally rather than swallow the file.
+                        //
+                        // The window proc returns 1 for a delivered message, so
+                        // zero means it never arrived.
+                        let delivered = SendMessageW(hwnd, WM_COPYDATA, 0, &cds as *const _ as _);
 
-                        app.cleanup_before_exit();
-                        std::process::exit(0);
+                        if delivered != 0 {
+                            app.cleanup_before_exit();
+                            std::process::exit(0);
+                        }
                     }
+
+                    // LOCAL PATCH: no window found, or one found that would not
+                    // take the message. Run as a normal instance — but drop this
+                    // handle first.
+                    // `CreateMutexW` on an existing name hands back an open
+                    // handle without ownership, and a named object lives as
+                    // long as any handle to it does. Holding it would keep the
+                    // name alive after the real first instance exited, leaving
+                    // every later launch seeing ERROR_ALREADY_EXISTS with no
+                    // window to find — one lost race would disable
+                    // single-instancing for the rest of the login session.
+                    // (Null when the create failed outright with access denied,
+                    // which `CloseHandle` would reject; skip it.)
+                    if !hmutex.is_null() {
+                        CloseHandle(hmutex);
+                    }
                 }
             } else {
                 app.manage(MutexHandle(hmutex as _));
@@ -213,6 +328,19 @@
             GetModuleHandleW(std::ptr::null()),
             userdata as _,
         );
+        // LOCAL PATCH: let a lower-integrity process reach this window. UIPI
+        // drops messages sent up an elevation boundary unless the receiver opts
+        // in per message, and WM_COPYDATA is the only message this window exists
+        // to receive. Without it, an instance started elevated is invisible to
+        // every ordinary double-click that follows.
+        //
+        // Note what this accepts: any process in this session can now hand us a
+        // command line to act on. That is the point of the plugin — it is how a
+        // second launch forwards its arguments — but it does mean an elevated
+        // instance will act on paths chosen by an unelevated one. The payload is
+        // a list of files to open, and the app treats it as exactly that.
+        ChangeWindowMessageFilterEx(hwnd, WM_COPYDATA, MSGFLT_ALLOW, std::ptr::null_mut());
+
         SetWindowLongPtrW(
             hwnd,
             GWL_STYLE,
```
