//! The annotations on a page, and whether the file carries a foenix markup
//! layer — the check for "I can see it but I cannot select it".
use lopdf::{Document, Object};
fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let bytes = std::fs::read(&a[0]).unwrap();
    let doc = Document::load_mem(&bytes).unwrap();
    let page: u32 = a[1].parse().unwrap();
    match foenixpdf_lib::pdf::extract_foenix_data_impl(None, Some(bytes)) {
        Ok(Some(p)) => println!("foenix XMP present: {} markups in the file", p.markups.len()),
        Ok(None) => println!("foenix XMP: ABSENT — annotations here were not authored by foenixPDF"),
        Err(e) => println!("foenix XMP error: {e}"),
    }
    let pid = *doc.get_pages().get(&(page + 1)).unwrap();
    let d = doc.get_dictionary(pid).unwrap();
    let annots = match d.get(b"Annots") {
        Ok(Object::Array(v)) => v.clone(),
        Ok(Object::Reference(id)) => match doc.get_object(*id) {
            Ok(Object::Array(v)) => v.clone(),
            _ => vec![],
        },
        _ => vec![],
    };
    println!("{} annotations on page {}", annots.len(), page + 1);
    for o in &annots {
        let Some(ad) = (match o {
            Object::Reference(id) => doc.get_object(*id).ok().and_then(|x| x.as_dict().ok()),
            Object::Dictionary(x) => Some(x),
            _ => None,
        }) else { continue };
        let get = |k: &[u8]| ad.get(k).ok().map(|v| format!("{v:?}")).unwrap_or_else(|| "-".into());
        println!(
            "  Subtype={} NM={} C={} IC={} CA={} F={} Rect={}",
            ad.get(b"Subtype").and_then(Object::as_name).map(String::from_utf8_lossy).unwrap_or_default(),
            get(b"NM"), get(b"C"), get(b"IC"), get(b"CA"), get(b"F"), get(b"Rect"),
        );
    }
}
