//! Capture a region (rectangle or polygon) and write it out, so a capture can
//! be inspected outside the app.
//!
//! `cargo run --example snapdump -- <file.pdf> <page> <x0> <y0> <x1> <y1> <out.pdf>`
//! `cargo run --example snapdump -- <file.pdf> <page> --poly <x0> <y0> <x1> <y1> <x2> <y2> [...] <out.pdf>`
//!
//! Coordinates are **PDF user space**, which is what `snapshot_region` takes.
//! Point it at a region whose contents you know, then read the result back with
//! pdf.js: that is the only way to answer "did the capture take the area that
//! was selected?" without a person looking at a screen.
fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    if a.len() >= 10 && a[2] == "--poly" && (a.len() - 4) % 2 == 0 {
        let page: u32 = a[1].parse().expect("page");
        let out_path = a.last().unwrap();
        let coords = &a[3..a.len() - 1];
        let poly: Vec<[f64; 2]> = coords
            .chunks_exact(2)
            .map(|c| [c[0].parse().expect("x"), c[1].parse().expect("y")])
            .collect();
        let out = foenixpdf_lib::pdf::snapshot_polygon_bytes(Some(a[0].clone()), None, page, &poly, None).expect("capture");
        std::fs::write(out_path, &out.pdf).expect("write");
        println!("{{\"ops\":{},\"width\":{:.3},\"height\":{:.3}}}", out.ops, out.width, out.height);
        return;
    }
    if a.len() < 7 {
        eprintln!("usage: snapdump <file.pdf> <page> <x0> <y0> <x1> <y1> <out.pdf>");
        eprintln!("   or: snapdump <file.pdf> <page> --poly <x0> <y0> <x1> <y1> <x2> <y2> [...] <out.pdf>");
        std::process::exit(2);
    }
    let page: u32 = a[1].parse().expect("page");
    let n = |i: usize| a[i].parse::<f64>().expect("number");
    let out = foenixpdf_lib::pdf::snapshot_region_bytes(Some(a[0].clone()), None, page, [n(2), n(3), n(4), n(5)], None).expect("capture");
    std::fs::write(&a[6], &out.pdf).expect("write");
    println!("{{\"ops\":{},\"width\":{:.3},\"height\":{:.3}}}", out.ops, out.width, out.height);
}
