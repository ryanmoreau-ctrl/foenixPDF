//! Erase a region and write the result, so what an erase removed can be checked
//! outside the app — render before and after and diff the pixels outside the
//! region (`scripts/erase-spill.py` does exactly that).
//!
//! `cargo run --example erasedump -- <file.pdf> <page> <x0> <y0> <x1> <y1> <out.pdf>`
//!
//! The rect is **PDF user space**, which is what `erase_region` takes.
use tauri::ipc::{InvokeResponseBody, IpcResponse};

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    if a.len() < 7 {
        eprintln!("usage: erasedump <file.pdf> <page> <x0> <y0> <x1> <y1> <out.pdf>");
        std::process::exit(2);
    }
    let page: u32 = a[1].parse().expect("page");
    let n = |i: usize| a[i].parse::<f64>().expect("number");
    let res = foenixpdf_lib::pdf::erase_region_bytes(Some(a[0].clone()), None, page, [n(2), n(3), n(4), n(5)]).expect("erase");
    let InvokeResponseBody::Raw(bytes) = res.body().expect("body") else { panic!("expected raw bytes") };
    std::fs::write(&a[6], bytes).expect("write");
}
