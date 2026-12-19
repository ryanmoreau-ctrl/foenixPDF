//! Replay a flatten exactly as the app sends it.
//!
//!     cargo run --example flattenprobe -- file.pdf payload.json out.pdf
//!
//! `payload.json` is the `SavePayload` the frontend passes to
//! `flatten_selection` (the `flattentest` self-test prints one). The output can
//! then be rendered (`pdftoppm`) to see whether the markups were painted.
use foenixpdf_lib::pdf;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let payload = serde_json::from_str(&std::fs::read_to_string(&a[2]).expect("payload")).expect("payload json");
    let out = pdf::flatten_selection_sync(Some(a[1].clone()), None, payload).expect("flatten");
    std::fs::write(&a[3], &out).expect("write");
    let doc = lopdf::Document::load_mem(&out).unwrap();
    let p = *doc.get_pages().get(&1).unwrap();
    let content = doc.get_page_content(p).unwrap();
    let s = String::from_utf8_lossy(&content);
    println!("wrote {} bytes; page 1 content {} bytes; tail:\n{}", out.len(), content.len(), &s[s.len().saturating_sub(600)..]);
}
