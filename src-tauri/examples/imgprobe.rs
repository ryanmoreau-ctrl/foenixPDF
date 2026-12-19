//! What a page is *made of*, for the colour tools: its images and how they are
//! encoded, its gradients, and how many annotations sit on top.
//!
//! `cargo run --example imgprobe -- file.pdf 0`
//!
//! This is the first thing to run when a colour pass leaves colour on a page.
//! The two usual answers are both here: an image in an encoding nothing can read
//! (`JPXDecode`, `JBIG2Decode`, `CCITTFaxDecode`), and annotations — the markup
//! layer, which colour processing deliberately does not touch.
use lopdf::{Document, Object};

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    if a.len() < 2 {
        eprintln!("usage: imgprobe <file.pdf> <page (0-based)>");
        std::process::exit(2);
    }
    let doc = Document::load(&a[0]).expect("open");
    let page = a[1].parse::<u32>().expect("page number");
    let pid = *doc.get_pages().get(&(page + 1)).expect("no such page");

    let annots = match doc.get_dictionary(pid).ok().and_then(|d| d.get(b"Annots").ok()) {
        Some(Object::Array(v)) => v.len(),
        Some(Object::Reference(id)) => match doc.get_object(*id) {
            Ok(Object::Array(v)) => v.len(),
            _ => 1,
        },
        Some(_) => 1,
        None => 0,
    };
    println!("annotations (not colour-processed): {annots}");

    let Some(res) = foenixpdf_lib::content_edit::page_resources(&doc, pid) else { return };
    for cat in [&b"XObject"[..], b"Shading", b"Pattern"] {
        let entries = match res.get(cat).ok() {
            Some(Object::Reference(id)) => doc.get_object(*id).ok(),
            other => other,
        };
        let Some(Object::Dictionary(dd)) = entries else { continue };
        for (name, v) in dd.iter() {
            let Object::Reference(id) = v else { continue };
            let label = format!("{}/{}", String::from_utf8_lossy(cat), String::from_utf8_lossy(name));
            match doc.get_object(*id) {
                Ok(Object::Stream(s)) => println!(
                    "  {label:<18} {:?} filter={:?} cs={:?} bpc={:?} {}x{}",
                    s.dict.get(b"Subtype").ok().and_then(|x| x.as_name().ok()).map(String::from_utf8_lossy),
                    s.dict.get(b"Filter").ok(),
                    s.dict.get(b"ColorSpace").ok(),
                    s.dict.get(b"BitsPerComponent").ok(),
                    s.dict.get(b"Width").ok().and_then(|x| x.as_i64().ok()).unwrap_or(0),
                    s.dict.get(b"Height").ok().and_then(|x| x.as_i64().ok()).unwrap_or(0),
                ),
                Ok(Object::Dictionary(sd)) => println!("  {label:<18} shadingType={:?} cs={:?}", sd.get(b"ShadingType").ok(), sd.get(b"ColorSpace").ok()),
                _ => {}
            }
        }
    }
}
