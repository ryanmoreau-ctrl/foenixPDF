//! Colour-process one page and write the result, so it can be opened and looked
//! at — the check that a mode does on a real drawing what it does in a test.
//!
//! `cargo run --example colordump -- in.pdf 0 grayscale out.pdf [maskColour]`
//!
//! Modes: `grayscale`, `blackAndWhite`, `colorize`, `luminosity`, `saturation`,
//! `hue`, `mask`. Images are always processed here; the statistics go to stderr.
use foenixpdf_lib::color::{process, ColorOptions};
use lopdf::Document;

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    if a.len() < 4 {
        eprintln!("usage: colordump <in.pdf> <page (0-based)> <mode> <out.pdf> [maskColour]");
        std::process::exit(2);
    }
    let page = a[1].parse::<u32>().expect("page number");
    let opts = ColorOptions {
        mode: a[2].clone(),
        pairs: Vec::new(),
        mask_color: a.get(4).cloned(),
        tolerance: 0.05,
        from_color: Some("#ffffff".into()),
        to_color: Some("#1b4d8f".into()),
        scale_color: true,
        threshold: None,
        amount: 0.3,
        process_images: true,
    };
    let mut doc = Document::load(&a[0]).expect("open");
    let t = std::time::Instant::now();
    let stats = process(&mut doc, &[page], &opts).expect("process");
    let mut out = Vec::new();
    doc.save_to(&mut out).expect("serialise");
    eprintln!("{stats:?} — {} bytes in {:?}", out.len(), t.elapsed());
    std::fs::write(&a[3], out).expect("write");
}
