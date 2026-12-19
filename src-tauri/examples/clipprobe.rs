//! Read-only probe: can arboard see this session's clipboard at all?
//! Prints shapes, never contents. Not part of the app — run with
//! `cargo run --example clipprobe`.
fn main() {
    let mut cb = match arboard::Clipboard::new() {
        Ok(c) => c,
        Err(e) => {
            println!("no clipboard: {e}");
            return;
        }
    };
    match cb.get_text() {
        Ok(t) => println!("text: {} chars, {} lines", t.chars().count(), t.lines().count()),
        Err(e) => println!("text: none ({e})"),
    }
    match cb.get_image() {
        Ok(i) => println!("image: {}x{}, {} bytes rgba", i.width, i.height, i.bytes.len()),
        Err(e) => println!("image: none ({e})"),
    }
}
