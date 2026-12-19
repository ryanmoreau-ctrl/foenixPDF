//! Convert a Word document to PDF the way File → Open does, and write it out.
//!   cargo run --example convertdump -- in.docx out.pdf
fn main() {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 3 {
        eprintln!("usage: convertdump in.docx out.pdf");
        std::process::exit(2);
    }
    let t = std::time::Instant::now();
    match foenixpdf_lib::convert::convert(std::path::Path::new(&a[1])) {
        Ok(b) => {
            std::fs::write(&a[2], &b).expect("write");
            println!("{} bytes in {:.1}s", b.len(), t.elapsed().as_secs_f32());
        }
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
