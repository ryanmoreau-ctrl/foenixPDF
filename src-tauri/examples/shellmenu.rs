//! Install or remove the file manager's "Convert to PDF" entry, pointing at
//! this build: `cargo run --example shellmenu -- on|off [path/to/foenixpdf]`.
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let on = a.get(1).map(|s| s == "on").unwrap_or(true);
    if let Some(exe) = a.get(2) {
        std::env::set_var("FOENIX_SHELL_MENU_EXE", exe);
    }
    match foenixpdf_lib::shell_menu::set_convert_menu(on, false) {
        Ok(m) => println!("{m}"),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1)
        }
    }
}
