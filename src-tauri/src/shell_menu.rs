//! "Convert to PDF" in the operating system's right-click menu, for every file
//! type `convert.rs` can convert. Each entry runs this app's own executable
//! as `--convert-to-pdf FILE…` (`convert::cli`), which writes the PDF beside
//! the file and exits without opening a window.
//!
//! Per platform, and all per-user (nothing needs administrator rights, and
//! removing it is deleting what is listed here):
//!
//! - **macOS**: a Quick Action, `~/Library/Services/Convert to PDF.workflow` —
//!   an Automator "Run Shell Script" service offered by Finder for the file
//!   types in `NSSendFileTypes`. Finder lists it under Quick Actions (and on
//!   the top level of the menu once it is ticked in System Settings →
//!   Keyboard → Keyboard Shortcuts → Services, which macOS leaves to the user).
//! - **Windows**: a verb under `HKCU\Software\Classes\SystemFileAssociations\
//!   .ext\shell` per extension — the documented way to add to a type's menu
//!   without taking its default handler. Windows 11 puts it under "Show more
//!   options".
//! - **Linux** has no common mechanism, so each file manager gets its own:
//!   Nautilus (Files — GNOME, Pop!_OS, Omarchy) a script under Scripts, Nemo an
//!   action, Dolphin a service menu (KF6 and KF5 locations). Thunar keeps its
//!   actions in one shared `uca.xml` and is not touched.
//!
//! The frontend re-installs on every start of a release build, so the entries
//! follow the app when it is moved or updated; a debug build only installs when
//! asked from Preferences, or every entry would point into `target/debug`.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::convert;

const LABEL: &str = "Convert to PDF";
const WIN_VERB: &str = "foenixPDF.ConvertToPdf";

/// Install (or refresh) or remove the entries. `auto` is the start-up refresh,
/// skipped in debug builds. Returns a line saying what was done.
#[tauri::command]
pub fn set_convert_menu(enabled: bool, auto: bool) -> Result<String, String> {
    if auto && cfg!(debug_assertions) && std::env::var_os("FOENIX_SHELL_MENU").is_none() {
        return Ok("skipped in a debug build".into());
    }
    let exe = executable()?;
    if cfg!(target_os = "macos") {
        macos(enabled, &exe)
    } else if cfg!(windows) {
        windows(enabled, &exe)
    } else {
        linux(enabled, &exe)
    }
}

/// The executable the menu should run. An AppImage's own path is a mount that
/// disappears when it exits; `$APPIMAGE` is the file itself.
fn executable() -> Result<PathBuf, String> {
    // For examples/shellmenu.rs, which is not itself the app.
    if let Some(p) = std::env::var_os("FOENIX_SHELL_MENU_EXE") {
        return Ok(PathBuf::from(p));
    }
    if let Some(p) = std::env::var_os("APPIMAGE") {
        return Ok(PathBuf::from(p));
    }
    std::env::current_exe().map_err(|e| format!("cannot find this program: {e}"))
}

fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or_else(|| "no home folder".to_string())
}

/// `'…'` for a POSIX shell.
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

fn xml_escape(s: &str) -> String {
    crate::markdown::escape(s).replace('\'', "&apos;")
}

fn write_file(path: &Path, body: &str, executable: bool) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    std::fs::write(path, body).map_err(|e| format!("{}: {e}", path.display()))?;
    #[cfg(unix)]
    if executable {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755));
    }
    #[cfg(not(unix))]
    let _ = executable;
    Ok(())
}

fn remove(path: &Path) {
    if path.is_dir() {
        let _ = std::fs::remove_dir_all(path);
    } else {
        let _ = std::fs::remove_file(path);
    }
}

// ---------------- macOS ----------------

/// Uniform type identifiers for the extensions `convert.rs` takes. A Quick
/// Action is filtered by type, not extension; `public.plain-text` covers .txt,
/// .log and — through `net.daringfireball.markdown`'s conformance — Markdown,
/// which is listed as well for the machines where nothing has declared it.
const MAC_TYPES: &[&str] = &[
    "public.plain-text",
    "net.daringfireball.markdown",
    "public.html",
    "public.rtf",
    "org.openxmlformats.wordprocessingml.document",
    "org.openxmlformats.wordprocessingml.template",
    "org.openxmlformats.wordprocessingml.document.macroenabled",
    "com.microsoft.word.doc",
    "com.microsoft.word.dot",
    "org.oasis-open.opendocument.text",
];

fn macos(enabled: bool, exe: &Path) -> Result<String, String> {
    let bundle = home()?.join("Library/Services").join(format!("{LABEL}.workflow"));
    remove(&bundle);
    if enabled {
        let types: String = MAC_TYPES.iter().map(|t| format!("<string>{t}</string>")).collect();
        write_file(&bundle.join("Contents/Info.plist"), &MAC_INFO.replace("{TYPES}", &types).replace("{LABEL}", LABEL), false)?;
        let script = format!("{} --convert-to-pdf \"$@\"", sh_quote(&exe.to_string_lossy()));
        write_file(&bundle.join("Contents/document.wflow"), &MAC_WFLOW.replace("{SCRIPT}", &xml_escape(&script)), false)?;
    }
    // Make Finder see the change now rather than at the next login.
    let _ = Command::new("/System/Library/CoreServices/pbs")
        .arg("-update")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    Ok(if enabled {
        format!("Finder Quick Action installed: {}", bundle.display())
    } else {
        "Finder Quick Action removed".into()
    })
}

const MAC_INFO: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>NSServices</key>
	<array>
		<dict>
			<key>NSBackgroundColorName</key>
			<string>background</string>
			<key>NSIconName</key>
			<string>NSActionTemplate</string>
			<key>NSMenuItem</key>
			<dict>
				<key>default</key>
				<string>{LABEL}</string>
			</dict>
			<key>NSMessage</key>
			<string>runWorkflowAsService</string>
			<key>NSRequiredContext</key>
			<dict>
				<key>NSApplicationIdentifier</key>
				<string>com.apple.finder</string>
			</dict>
			<key>NSSendFileTypes</key>
			<array>{TYPES}</array>
		</dict>
	</array>
</dict>
</plist>
"#;

/// An Automator service with one "Run Shell Script" action taking the selected
/// files as arguments — the document Automator itself saves for one.
const MAC_WFLOW: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>AMApplicationBuild</key>
	<string>523</string>
	<key>AMApplicationVersion</key>
	<string>2.10</string>
	<key>AMDocumentVersion</key>
	<string>2</string>
	<key>actions</key>
	<array>
		<dict>
			<key>action</key>
			<dict>
				<key>AMAccepts</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Optional</key>
					<true/>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>AMActionVersion</key>
				<string>2.0.3</string>
				<key>AMApplication</key>
				<array>
					<string>Automator</string>
				</array>
				<key>AMParameterProperties</key>
				<dict>
					<key>COMMAND_STRING</key>
					<dict/>
					<key>CheckedForUserDefaultShell</key>
					<dict/>
					<key>inputMethod</key>
					<dict/>
					<key>shell</key>
					<dict/>
					<key>source</key>
					<dict/>
				</dict>
				<key>AMProvides</key>
				<dict>
					<key>Container</key>
					<string>List</string>
					<key>Types</key>
					<array>
						<string>com.apple.cocoa.string</string>
					</array>
				</dict>
				<key>ActionBundlePath</key>
				<string>/System/Library/Automator/Run Shell Script.action</string>
				<key>ActionName</key>
				<string>Run Shell Script</string>
				<key>ActionParameters</key>
				<dict>
					<key>COMMAND_STRING</key>
					<string>{SCRIPT}</string>
					<key>CheckedForUserDefaultShell</key>
					<true/>
					<key>inputMethod</key>
					<integer>1</integer>
					<key>shell</key>
					<string>/bin/bash</string>
					<key>source</key>
					<string></string>
				</dict>
				<key>BundleIdentifier</key>
				<string>com.apple.RunShellScript</string>
				<key>CFBundleVersion</key>
				<string>2.0.3</string>
				<key>CanShowSelectedItemsWhenRun</key>
				<false/>
				<key>CanShowWhenRun</key>
				<true/>
				<key>Category</key>
				<array>
					<string>AMCategoryUtilities</string>
				</array>
				<key>Class Name</key>
				<string>RunShellScriptAction</string>
				<key>InputUUID</key>
				<string>6C1C9B6A-3A4C-4D7E-9D2B-0F0E5A1B2C01</string>
				<key>Keywords</key>
				<array>
					<string>Shell</string>
					<string>Script</string>
				</array>
				<key>OutputUUID</key>
				<string>6C1C9B6A-3A4C-4D7E-9D2B-0F0E5A1B2C02</string>
				<key>UUID</key>
				<string>6C1C9B6A-3A4C-4D7E-9D2B-0F0E5A1B2C03</string>
				<key>UnlocalizedApplications</key>
				<array>
					<string>Automator</string>
				</array>
				<key>isViewVisible</key>
				<integer>1</integer>
				<key>location</key>
				<string>309.000000:253.000000</string>
				<key>nibPath</key>
				<string>/System/Library/Automator/Run Shell Script.action/Contents/Resources/Base.lproj/main.nib</string>
			</dict>
			<key>isViewVisible</key>
			<integer>1</integer>
		</dict>
	</array>
	<key>connectors</key>
	<dict/>
	<key>workflowMetaData</key>
	<dict>
		<key>applicationBundleIDsByPath</key>
		<dict/>
		<key>applicationPaths</key>
		<array/>
		<key>inputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject</string>
		<key>outputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>presentationMode</key>
		<integer>15</integer>
		<key>processesInput</key>
		<integer>0</integer>
		<key>serviceInputTypeIdentifier</key>
		<string>com.apple.Automator.fileSystemObject</string>
		<key>serviceOutputTypeIdentifier</key>
		<string>com.apple.Automator.nothing</string>
		<key>serviceProcessesInput</key>
		<integer>0</integer>
		<key>systemImageName</key>
		<string>NSActionTemplate</string>
		<key>useAutomaticInputType</key>
		<integer>0</integer>
		<key>workflowTypeIdentifier</key>
		<string>com.apple.Automator.servicesMenu</string>
	</dict>
</dict>
</plist>
"#;

// ---------------- Windows ----------------

fn reg(args: &[&str]) -> Result<(), String> {
    let mut cmd = Command::new("reg");
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().map_err(|e| format!("reg: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

fn windows(enabled: bool, exe: &Path) -> Result<String, String> {
    let exe = exe.to_string_lossy();
    let command = format!("\"{exe}\" --convert-to-pdf \"%1\"");
    let icon = format!("\"{exe}\",0");
    let mut n = 0;
    for ext in convert::convertible() {
        let key = format!(r"HKCU\Software\Classes\SystemFileAssociations\.{ext}\shell\{WIN_VERB}");
        // Deleting a key that is not there fails, which is fine.
        let _ = reg(&["delete", &key, "/f"]);
        if enabled {
            reg(&["add", &key, "/ve", "/d", LABEL, "/f"])?;
            reg(&["add", &key, "/v", "MUIVerb", "/d", LABEL, "/f"])?;
            reg(&["add", &key, "/v", "Icon", "/d", &icon, "/f"])?;
            reg(&["add", &format!(r"{key}\command"), "/ve", "/d", &command, "/f"])?;
            n += 1;
        }
    }
    Ok(if enabled {
        format!("Explorer menu installed for {n} file types")
    } else {
        "Explorer menu removed".into()
    })
}

// ---------------- Linux ----------------

const LINUX_MIME: &[&str] = &[
    "text/plain",
    "text/markdown",
    "text/x-markdown",
    "text/html",
    "application/xhtml+xml",
    "application/rtf",
    "text/rtf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
    "application/vnd.ms-word.document.macroEnabled.12",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.wordperfect",
];

fn linux(enabled: bool, exe: &Path) -> Result<String, String> {
    let data = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .map_or_else(|| home().map(|h| h.join(".local/share")), Ok)?;
    let nautilus = data.join("nautilus/scripts").join(LABEL);
    let nemo = data.join("nemo/actions/foenixpdf-convert.nemo_action");
    let dolphin6 = data.join("kio/servicemenus/foenixpdf-convert.desktop");
    let dolphin5 = data.join("kservices5/ServiceMenus/foenixpdf-convert.desktop");
    for p in [&nautilus, &nemo, &dolphin6, &dolphin5] {
        remove(p);
    }
    if !enabled {
        return Ok("File manager menus removed".into());
    }
    let exe_s = exe.to_string_lossy();
    // Desktop-entry Exec quoting: the path in double quotes, with \ " ` $ escaped.
    let exec_path = exe_s.replace('\\', r"\\").replace('"', "\\\"").replace('`', "\\`").replace('$', "\\$");
    let exec = format!("\"{exec_path}\" --convert-to-pdf %F");
    let exts: Vec<&str> = convert::convertible().collect();

    // Nautilus offers scripts on every file and has no type filter; anything
    // the app cannot convert is reported in a dialog rather than ignored.
    let script = format!(
        "#!/bin/sh\n# foenixPDF — {LABEL}. Rewritten by the app; turn it off in its Preferences.\n\
         exec {} --convert-to-pdf \"$@\"\n",
        sh_quote(&exe_s)
    );
    write_file(&nautilus, &script, true)?;

    let nemo_body = format!(
        "[Nemo Action]\nName={LABEL}\nComment=Convert with foenixPDF\nExec={exec}\nIcon-Name=application-pdf\n\
         Selection=notnone\nExtensions={};\n",
        exts.join(";")
    );
    write_file(&nemo, &nemo_body, false)?;

    let mime = LINUX_MIME.join(";");
    let kf6 = format!(
        "[Desktop Entry]\nType=Service\nMimeType={mime};\nActions=foenixConvertPdf;\nX-KDE-Priority=TopLevel\n\n\
         [Desktop Action foenixConvertPdf]\nName={LABEL}\nIcon=application-pdf\nExec={exec}\n"
    );
    write_file(&dolphin6, &kf6, true)?;
    let kf5 = kf6.replacen("Type=Service\n", "Type=Service\nServiceTypes=KonqPopupMenu/Plugin\n", 1);
    write_file(&dolphin5, &kf5, true)?;
    Ok("Menus installed for Files (Nautilus — under Scripts), Nemo and Dolphin".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_quoting() {
        assert_eq!(sh_quote("/a b/it's"), r"'/a b/it'\''s'");
    }
}
