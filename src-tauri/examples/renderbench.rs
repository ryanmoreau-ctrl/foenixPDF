//! Time PDFium tiles on a real file, the way the viewport asks for them.
//!
//!     cargo run --example renderbench -- file.pdf [page] [out.png]
//!
//! For each half-octave level from whole-page to deep zoom it renders the
//! 2048px tiles a 3840x2160 screen needs around the page centre, cold (first
//! time the page is touched at that level) and reports per-tile times. With
//! `out.png` it also writes the whole page at 1 px/pt, so the placement can be
//! compared against another renderer (`pdftoppm -r 72 -png file.pdf`).
use foenixpdf_lib::render;
use std::time::Instant;

const TILE: u32 = 2048;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let path = args.get(1).expect("usage: renderbench file.pdf [page] [out.png]");
    let page: i32 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(0);
    // FOENIX_SHARPEN=1 times tiles with the display sharpening on (render::sharpened)
    let sharpen = std::env::var_os("FOENIX_SHARPEN").is_some();
    render::init(None);
    render::render_status().expect("PDFium unavailable");

    let bytes = std::fs::read(path).expect("read");
    let t = Instant::now();
    let pages = render::open_blocking("bench".into(), bytes).expect("open");
    println!("open: {pages} pages in {:?}", t.elapsed());

    // page size in points, from a 1px/pt probe would need the page box; lopdf has it
    let doc = lopdf::Document::load(path).expect("lopdf");
    let id = *doc.get_pages().get(&(page as u32 + 1)).expect("page");
    let pd = doc.get_dictionary(id).unwrap();
    let mb = pd.get(b"CropBox").or_else(|_| pd.get(b"MediaBox")).unwrap().as_array().unwrap();
    let f = |i: usize| mb[i].as_float().unwrap_or_else(|_| mb[i].as_i64().unwrap() as f32);
    let (mut pw, mut ph) = ((f(2) - f(0)).abs(), (f(3) - f(1)).abs());
    let rot = pd.get(b"Rotate").ok().and_then(|r| r.as_i64().ok()).unwrap_or(0);
    if rot % 180 != 0 {
        std::mem::swap(&mut pw, &mut ph);
    }
    println!("page {page}: {pw:.0} x {ph:.0} pt, /Rotate {rot}");

    if let Some(out) = args.get(3) {
        let (w, h) = (pw.ceil() as u32, ph.ceil() as u32);
        let px = render::tile_blocking("bench".into(), page, 1.0, 0.0, 0.0, w, h, sharpen).expect("render");
        image::save_buffer(out, &px, w, h, image::ExtendedColorType::Rgba8).expect("png");
        println!("wrote {out} ({w}x{h})");
    }

    for level in (0..=10).map(|k| k as f32) {
        let ls = 2f32.powf(level / 2.0);
        let (pxw, pxh) = ((pw * ls).ceil() as u32, (ph * ls).ceil() as u32);
        // tiles of a 3840x2160 view centred on the page
        let (cx, cy) = (pxw as f32 / 2.0, pxh as f32 / 2.0);
        let (vx0, vy0) = ((cx - 1920.0).max(0.0), (cy - 1080.0).max(0.0));
        let (vx1, vy1) = ((cx + 1920.0).min(pxw as f32), (cy + 1080.0).min(pxh as f32));
        let mut times = Vec::new();
        for ty in (vy0 as u32 / TILE)..=((vy1 as u32).saturating_sub(1) / TILE) {
            for tx in (vx0 as u32 / TILE)..=((vx1 as u32).saturating_sub(1) / TILE) {
                let (x, y) = (tx * TILE, ty * TILE);
                let (w, h) = (TILE.min(pxw - x), TILE.min(pxh - y));
                let t = Instant::now();
                render::tile_blocking("bench".into(), page, ls, x as f32, y as f32, w, h, sharpen).expect("tile");
                times.push(t.elapsed().as_secs_f64() * 1000.0);
            }
        }
        let total: f64 = times.iter().sum();
        let max = times.iter().cloned().fold(0.0, f64::max);
        println!(
            "level {level:>2} ({ls:>5.2} px/pt): {:>2} tiles, total {total:>6.1}ms, worst {max:>5.1}ms",
            times.len()
        );
    }
}
