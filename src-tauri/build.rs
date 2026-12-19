use std::{env, fs};

/// The app version lives in `package.json`: the About dialog reads it through
/// Vite's `__APP_VERSION__`, and `tauri.conf.json` points its bundle version at
/// the same file. Cargo insists on its own copy in Cargo.toml, so rather than
/// let the two drift silently, fail the build the moment they disagree.
fn check_version() {
    println!("cargo:rerun-if-changed=../package.json");
    let raw = match fs::read_to_string("../package.json") {
        Ok(s) => s,
        // building the crate on its own (no frontend alongside) is not a failure
        Err(e) => {
            println!("cargo:warning=skipping version check: {e}");
            return;
        }
    };
    let pkg: serde_json::Value = serde_json::from_str(&raw).expect("package.json is not valid JSON");
    let want = pkg["version"].as_str().expect("package.json has no version");
    let have = env::var("CARGO_PKG_VERSION").expect("CARGO_PKG_VERSION");
    assert_eq!(
        have, want,
        "version mismatch — Cargo.toml says {have}, package.json says {want}. \
         package.json is the source of truth; update src-tauri/Cargo.toml to match."
    );
}

fn main() {
    check_version();
    tauri_build::build()
}
