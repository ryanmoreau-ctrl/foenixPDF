//! Re-save a file's own markups through the current annotation writer, or
//! flatten every one of them, the way the app would — to see what another
//! viewer (AEC PDF, external PDF viewers, poppler) makes of the result.
//!
//!     cargo run --example resave -- in.pdf out.pdf            # live annotations
//!     cargo run --example resave -- in.pdf out.pdf flatten    # Flatten all, in place
//!     cargo run --example resave -- in.pdf out.pdf save "Noto Serif"
//!                            # every text box and callout set in an installed
//!                            # family first — the check that a font embeds
//!
//! The markups come from the file's own XMP, so this is only useful on a file
//! foenixPDF has saved. Text boxes and callouts are wrapped by the engine here,
//! since there is no screen to say where their lines broke. Render the output
//! with `pdftoppm -r 100 -png out.pdf page` and look.
use foenixpdf_lib::pdf;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 3 {
        eprintln!("usage: resave in.pdf out.pdf [flatten]");
        std::process::exit(2);
    }
    let bytes = std::fs::read(&a[1]).expect("read input");
    let mut payload = pdf::extract_foenix_data_impl(None, Some(bytes.clone()))
        .expect("parse")
        .expect("no foenixPDF markups in this file");
    if let Some(family) = a.get(4) {
        for m in payload.markups.iter_mut().filter(|m| m.kind == "textbox" || m.kind == "callout") {
            m.font_family = family.clone();
        }
    }
    println!("{} markups", payload.markups.len());
    if a.get(3).map(|s| s.as_str()) == Some("flatten") {
        // The app never holds its own annotations — `strip_for_view` takes them
        // out as the file is opened — so neither does this, or the old copies
        // would sit on top of the flattened paint.
        let out = pdf::flatten_selection_sync(None, Some(without_our_annots(&bytes)), payload).expect("flatten");
        std::fs::write(&a[2], out).expect("write");
    } else {
        pdf::save_pdf_sync(None, Some(bytes), a[2].clone(), payload, false).expect("save");
    }
    println!("wrote {}", a[2]);
}

fn without_our_annots(bytes: &[u8]) -> Vec<u8> {
    use lopdf::Object;
    let mut doc = lopdf::Document::load_mem(bytes).expect("parse");
    for (_, page) in doc.get_pages() {
        let Ok(annots) = doc.get_dictionary(page).and_then(|d| d.get(b"Annots")).cloned() else { continue };
        let list = match annots {
            Object::Array(a) => a,
            Object::Reference(r) => doc.get_object(r).and_then(|o| o.as_array()).cloned().unwrap_or_default(),
            _ => continue,
        };
        let keep: Vec<Object> = list
            .into_iter()
            .filter(|o| {
                let d = o.as_reference().ok().and_then(|r| doc.get_dictionary(r).ok());
                !d.map(|d| d.has(b"FxMarkup")).unwrap_or(false)
            })
            .collect();
        if let Ok(d) = doc.get_dictionary_mut(page) {
            d.set("Annots", Object::Array(keep));
        }
    }
    let mut out = Vec::new();
    doc.save_to(&mut out).expect("write");
    out
}
