//! Print a page's text runs as the content editor sees them.
//!
//! `cargo run --example textdump -- <file.pdf> [page]`
//!
//! Written to answer one question that no unit test can: **is the box where the
//! words are?** The engine's own tests check the arithmetic against widths this
//! same code supplies. Piping this into pdf.js's `getTextContent` for the same
//! page (see `scripts/` in the session notes) compares it against a completely
//! independent renderer's idea of where the glyphs sit, which is the only check
//! that would catch a shared misreading of the file.
use lopdf::Document;

fn main() {
    let mut args = std::env::args().skip(1);
    let path = args.next().expect("usage: textdump <file.pdf> [page]");
    let page: u32 = args.next().unwrap_or_else(|| "0".into()).parse().expect("page must be a number");

    let doc = Document::load(&path).expect("load pdf");
    let pages = doc.get_pages();
    let page_id = *pages.get(&(page + 1)).expect("no such page");
    let items = foenixpdf_lib::content_edit::list_items(&doc, page_id, None, true, false).expect("list items");

    // exactly the JSON the `content_items` command returns, so the dump can be
    // replayed into the frontend as if it had come from the engine
    println!("{}", serde_json::to_string(&items).expect("serialize"));
}
