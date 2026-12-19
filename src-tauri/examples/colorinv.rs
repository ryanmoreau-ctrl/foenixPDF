//! The colours a page paints in, as Modify Colors lists them, and a dry run of
//! one substitution. `cargo run --example colorinv -- file.pdf 0 [#from #to]`
use foenixpdf_lib::color::{inventory, process, ColorOptions, ColorPair};
use lopdf::Document;

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let doc = Document::load(&a[0]).expect("open");
    let page: u32 = a[1].parse().unwrap();
    let inv = inventory(&doc, page, 200, false).expect("inventory");
    println!("{} distinct colours, {} images on the page", inv.colors.len(), inv.images);
    for c in inv.colors.iter().take(24) {
        println!("  {}  x{:<6} {}", c.color, c.count, c.usage);
    }
    if a.len() >= 4 {
        let opts = ColorOptions {
            mode: "modify".into(),
            pairs: vec![ColorPair { from: a[2].clone(), to: a[3].clone() }],
            mask_color: None,
            tolerance: a.get(4).and_then(|t| t.parse().ok()).unwrap_or(0.05),
            from_color: None,
            to_color: None,
            scale_color: true,
            threshold: None,
            amount: 0.0,
            process_images: false,
        };
        let mut d2 = Document::load(&a[0]).unwrap();
        let stats = process(&mut d2, &[page], &opts).expect("process");
        println!("modify {} -> {}: {stats:?}", a[2], a[3]);
        if let Some(out) = a.get(5) {
            let mut buf = Vec::new();
            d2.save_to(&mut buf).unwrap();
            std::fs::write(out, buf).unwrap();
        }
    }
}
