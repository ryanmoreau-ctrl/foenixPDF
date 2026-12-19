// No console window behind the app on Windows. Without this the release binary
// is built as a console subsystem executable, so double-clicking it opens a
// terminal that sits there for the life of the app. Kept for debug builds,
// where the console is where `println!`/panic output goes.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    foenixpdf_lib::run()
}
