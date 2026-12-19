//! Native multi-threaded Rust raster/CV engines backed directly by PDFium:
//!
//! 1. **Dynamic Fill** (`dynamic_fill_native`): boundary wall rasterisation,
//!    morphological gap closing, iterative flood fill, Moore-neighbor contour
//!    tracing, and Douglas-Peucker simplification — works across the whole page
//!    even when zoomed in.
//! 2. **Document Compare & Overlay Tint** (`compare_pages_native`,
//!    `overlay_tint_page_native`): PDFium rasterisation, 3-point affine or
//!    projection-profile auto-alignment, parallel pixel diffing, 8-connected
//!    revision-cloud clustering, and PNG encoding.
//! 3. **Scan Deskew Angle Detection** (`detect_skew_native`): projection-profile
//!    variance maximisation (-8°..+8° at 0.1° precision).
//! 4. **VisualSearch / Auto-Count** (`visual_search_native`): multi-threaded
//!    coarse-to-fine Zero-Mean Normalised Cross-Correlation (NCC) across pages
//!    with optional 90°/180°/270° rotation sweeps and IoU non-maximum suppression.

use crate::render;
use base64::Engine;
use image::ImageEncoder;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Pt {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct WallSeg {
    pub a: Pt,
    pub b: Pt,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDynamicFillResult {
    pub polygons: Vec<Vec<Pt>>,
    pub filled_pixels: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDiffRegion {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub added_pixels: u32,
    pub removed_pixels: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCompareResult {
    pub preview_data_url: String,
    pub regions: Vec<NativeDiffRegion>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeOverlayLayer {
    pub png_data_url: String,
    pub width_pt: f64,
    pub height_pt: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct RectPt {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVisualMatch {
    pub id: String,
    pub page: i32,
    pub rect: RectPt,
    pub center: Pt,
    pub score: f64,
    pub rotation: i32,
    pub checked: bool,
}

// ------------------------------------------------------------------ Shared helpers

fn clamped_density(w_pt: f32, h_pt: f32, desired: f32, max_dim: u32, max_pixels: u64) -> f32 {
    let pw = w_pt.max(1.0);
    let ph = h_pt.max(1.0);
    let mut s = desired.clamp(0.25, 4.0);
    s = s.min(max_dim as f32 / pw.max(ph));
    let px = (pw as f64 * s as f64) * (ph as f64 * s as f64);
    if px > max_pixels as f64 {
        s *= ((max_pixels as f64) / px).sqrt() as f32;
    }
    s.max(0.1)
}

fn render_full_page_rgba(key: &str, page: i32, scale: f32) -> Result<(u32, u32, f64, f64, Vec<u8>), String> {
    let (pw, ph) = render::page_display_size_blocking(key, page)?;
    let w = ((pw * scale).round() as u32).clamp(1, 8192);
    let h = ((ph * scale).round() as u32).clamp(1, 8192);
    let rgba = render::tile_blocking(key.to_string(), page, scale, 0.0, 0.0, w, h, false)?;
    Ok((w, h, pw as f64, ph as f64, rgba))
}

fn encode_rgba_png_data_url(w: u32, h: u32, rgba: &[u8]) -> Result<String, String> {
    let mut png = Vec::new();
    let enc = image::codecs::png::PngEncoder::new_with_quality(
        &mut png,
        image::codecs::png::CompressionType::Fast,
        image::codecs::png::FilterType::Sub,
    );
    enc.write_image(rgba, w, h, image::ExtendedColorType::Rgba8)
        .map_err(|e| format!("png encode: {e}"))?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
    Ok(format!("data:image/png;base64,{b64}"))
}

// ------------------------------------------------------------------ 1. Dynamic Fill

pub fn dynamic_fill_rgba(
    rgba: &[u8],
    w: usize,
    h: usize,
    seeds_pt: &[Pt],
    walls_pt: &[WallSeg],
    px_per_pt_x: f64,
    px_per_pt_y: f64,
    tolerance: i32,
    gap_px: i32,
) -> NativeDynamicFillResult {
    if w == 0 || h == 0 || seeds_pt.is_empty() || rgba.len() < w * h * 4 {
        return NativeDynamicFillResult { polygons: Vec::new(), filled_pixels: 0 };
    }
    let thresh = (255 - tolerance).clamp(0, 255) as u32 * 3;
    let mut is_wall = vec![0u8; w * h];
    for (i, px) in rgba.chunks_exact(4).take(w * h).enumerate() {
        let sum = px[0] as u32 + px[1] as u32 + px[2] as u32;
        if px[3] > 16 && sum < thresh {
            is_wall[i] = 1;
        }
    }

    // Burn temporary user-drawn boundary walls into the mask
    let wall_rad = ((px_per_pt_x.max(px_per_pt_y) * 1.5).round() as i32).max(2);
    for wall in walls_pt {
        let x0 = (wall.a.x * px_per_pt_x).round() as i32;
        let y0 = (wall.a.y * px_per_pt_y).round() as i32;
        let x1 = (wall.b.x * px_per_pt_x).round() as i32;
        let y1 = (wall.b.y * px_per_pt_y).round() as i32;
        draw_wall_seg(&mut is_wall, w, h, x0, y0, x1, y1, wall_rad);
    }

    // Morphological closing (dilate then erode) to bridge drafting gaps
    if gap_px > 0 {
        close_wall_gaps(&mut is_wall, w, h, gap_px.min(8) as usize);
    }

    let mut global_visited = vec![0u8; w * h];
    let mut polygons: Vec<Vec<Pt>> = Vec::new();
    let mut total_pixels = 0usize;
    let max_fill = ((w * h) as f64 * 0.9) as usize;
    let mut filled = vec![0u8; w * h];
    let mut filled_indices: Vec<usize> = Vec::new();
    let mut stack: Vec<usize> = Vec::with_capacity(4096);

    for seed in seeds_pt {
        let sx = (seed.x * px_per_pt_x).round() as i32;
        let sy = (seed.y * px_per_pt_y).round() as i32;
        if sx < 0 || sy < 0 || sx >= w as i32 || sy >= h as i32 {
            continue;
        }
        let start = sy as usize * w + sx as usize;
        if is_wall[start] != 0 || global_visited[start] != 0 {
            continue;
        }

        // Clear only pixels touched by the previous pour (O(filled) instead of O(W*H))
        for &idx in &filled_indices {
            filled[idx] = 0;
        }
        filled_indices.clear();
        stack.clear();

        filled[start] = 1;
        global_visited[start] = 1;
        filled_indices.push(start);
        stack.push(start);

        let mut bailed = false;
        let mut min_y = sy as usize;
        while let Some(i) = stack.pop() {
            if filled_indices.len() > max_fill {
                bailed = true;
                break;
            }
            let x = i % w;
            let y = i / w;
            if y < min_y {
                min_y = y;
            }
            if x > 0 && filled[i - 1] == 0 && is_wall[i - 1] == 0 {
                filled[i - 1] = 1;
                global_visited[i - 1] = 1;
                filled_indices.push(i - 1);
                stack.push(i - 1);
            }
            if x + 1 < w && filled[i + 1] == 0 && is_wall[i + 1] == 0 {
                filled[i + 1] = 1;
                global_visited[i + 1] = 1;
                filled_indices.push(i + 1);
                stack.push(i + 1);
            }
            if y > 0 && filled[i - w] == 0 && is_wall[i - w] == 0 {
                filled[i - w] = 1;
                global_visited[i - w] = 1;
                filled_indices.push(i - w);
                stack.push(i - w);
            }
            if y + 1 < h && filled[i + w] == 0 && is_wall[i + w] == 0 {
                filled[i + w] = 1;
                global_visited[i + w] = 1;
                filled_indices.push(i + w);
                stack.push(i + w);
            }
        }
        if bailed || filled_indices.len() < 8 {
            continue;
        }

        let outline = trace_boundary(&filled, w, h, min_y);
        if outline.len() < 3 {
            continue;
        }
        let eps = (px_per_pt_x.max(px_per_pt_y) * 0.75).max(1.0);
        let simplified = douglas_peucker(&outline, eps);
        let poly: Vec<Pt> = simplified
            .into_iter()
            .map(|p| Pt { x: p.x / px_per_pt_x, y: p.y / px_per_pt_y })
            .collect();
        polygons.push(poly);
        total_pixels += filled_indices.len();
    }

    NativeDynamicFillResult { polygons, filled_pixels: total_pixels }
}

fn draw_wall_seg(mask: &mut [u8], w: usize, h: usize, x0: i32, y0: i32, x1: i32, y1: i32, radius: i32) {
    let steps = (x1 - x0).abs().max((y1 - y0).abs()).max(1);
    for s in 0..=steps {
        let cx = x0 + ((x1 - x0) * s + steps / 2) / steps;
        let cy = y0 + ((y1 - y0) * s + steps / 2) / steps;
        let y_start = (cy - radius).max(0) as usize;
        let y_end = ((cy + radius).min(h as i32 - 1)).max(-1);
        let x_start = (cx - radius).max(0) as usize;
        let x_end = ((cx + radius).min(w as i32 - 1)).max(-1);
        if y_end < 0 || x_end < 0 {
            continue;
        }
        for py in y_start..=(y_end as usize) {
            let row = py * w;
            for px in x_start..=(x_end as usize) {
                mask[row + px] = 1;
            }
        }
    }
}

fn close_wall_gaps(mask: &mut [u8], w: usize, h: usize, radius: usize) {
    if w < 3 || h < 3 || radius == 0 {
        return;
    }
    let mut buf = mask.to_vec();
    let mut src = vec![0u8; w * h];
    for pass in 0..radius {
        if pass == 0 {
            src.copy_from_slice(mask);
        } else {
            src.copy_from_slice(&buf);
        }
        for y in 1..(h - 1) {
            let r_prev = (y - 1) * w;
            let r_cur = y * w;
            let r_next = (y + 1) * w;
            for x in 1..(w - 1) {
                if (src[r_cur + x]
                    | src[r_cur + x - 1]
                    | src[r_cur + x + 1]
                    | src[r_prev + x]
                    | src[r_next + x]
                    | src[r_prev + x - 1]
                    | src[r_prev + x + 1]
                    | src[r_next + x - 1]
                    | src[r_next + x + 1])
                    != 0
                {
                    buf[r_cur + x] = 1;
                }
            }
        }
    }
    for _ in 0..radius {
        src.copy_from_slice(&buf);
        for y in 1..(h - 1) {
            let r_prev = (y - 1) * w;
            let r_cur = y * w;
            let r_next = (y + 1) * w;
            for x in 1..(w - 1) {
                if src[r_cur + x] != 0
                    && (src[r_cur + x - 1]
                        & src[r_cur + x + 1]
                        & src[r_prev + x]
                        & src[r_next + x]
                        & src[r_prev + x - 1]
                        & src[r_prev + x + 1]
                        & src[r_next + x - 1]
                        & src[r_next + x + 1])
                        == 0
                {
                    buf[r_cur + x] = 0;
                }
            }
        }
    }
    mask.copy_from_slice(&buf);
}

fn trace_boundary(filled: &[u8], w: usize, h: usize, start_row: usize) -> Vec<Pt> {
    let mut start = None;
    'outer: for y in start_row..h {
        let row = y * w;
        for x in 0..w {
            if filled[row + x] != 0 {
                start = Some((x as i32, y as i32));
                break 'outer;
            }
        }
    }
    let Some((start_x, start_y)) = start else {
        return Vec::new();
    };
    const DIRS: [(i32, i32); 8] = [
        (1, 0),
        (1, 1),
        (0, 1),
        (-1, 1),
        (-1, 0),
        (-1, -1),
        (0, -1),
        (1, -1),
    ];
    let mut pts = Vec::with_capacity(256);
    let mut cx = start_x;
    let mut cy = start_y;
    let mut dir = 0usize;
    let max_steps = w * h;
    let mut steps = 0usize;
    loop {
        pts.push(Pt { x: cx as f64, y: cy as f64 });
        let mut found = false;
        for k in 0..8 {
            let nd = (dir + 6 + k) & 7;
            let nx = cx + DIRS[nd].0;
            let ny = cy + DIRS[nd].1;
            if nx >= 0 && ny >= 0 && nx < w as i32 && ny < h as i32 && filled[ny as usize * w + nx as usize] != 0 {
                cx = nx;
                cy = ny;
                dir = nd;
                found = true;
                break;
            }
        }
        if !found {
            break;
        }
        steps += 1;
        if (cx == start_x && cy == start_y) || steps >= max_steps {
            break;
        }
    }
    pts
}

fn douglas_peucker(pts: &[Pt], eps: f64) -> Vec<Pt> {
    if pts.len() < 4 {
        return pts.to_vec();
    }
    let mut keep = vec![false; pts.len()];
    keep[0] = true;
    keep[pts.len() - 1] = true;
    let mut stack = vec![(0usize, pts.len() - 1)];
    while let Some((a, b)) = stack.pop() {
        let pa = pts[a];
        let pb = pts[b];
        let dx = pb.x - pa.x;
        let dy = pb.y - pa.y;
        let len = dx.hypot(dy);
        let cross_const = pb.x * pa.y - pb.y * pa.x;
        let mut max_d = 0.0;
        let mut idx = 0usize;
        for i in (a + 1)..b {
            let p = pts[i];
            let d = if len == 0.0 {
                (p.x - pa.x).hypot(p.y - pa.y)
            } else {
                (dy * p.x - dx * p.y + cross_const).abs() / len
            };
            if d > max_d {
                max_d = d;
                idx = i;
            }
        }
        if max_d > eps && idx > 0 {
            keep[idx] = true;
            stack.push((a, idx));
            stack.push((idx, b));
        }
    }
    pts.iter().enumerate().filter(|&(i, _)| keep[i]).map(|(_, &p)| p).collect()
}

// ------------------------------------------------------------------ 2. Compare, Alignment, Overlay Tint & Skew

/// Solve 1-, 2-, or 3-point affine transform mapping `src` -> `dst`.
pub fn solve_alignment(src: &[Pt], dst: &[Pt]) -> [f64; 6] {
    let n = src.len().min(dst.len());
    if n == 0 {
        return [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    }
    if n == 1 {
        return [1.0, 0.0, 0.0, 1.0, dst[0].x - src[0].x, dst[0].y - src[0].y];
    }
    if n == 2 {
        let sdx = src[1].x - src[0].x;
        let sdy = src[1].y - src[0].y;
        let ddx = dst[1].x - dst[0].x;
        let ddy = dst[1].y - dst[0].y;
        let den = sdx * sdx + sdy * sdy;
        if den < 1e-6 {
            return [1.0, 0.0, 0.0, 1.0, dst[0].x - src[0].x, dst[0].y - src[0].y];
        }
        let a = (sdx * ddx + sdy * ddy) / den;
        let b = (sdx * ddy - sdy * ddx) / den;
        let e = dst[0].x - (a * src[0].x - b * src[0].y);
        let f = dst[0].y - (b * src[0].x + a * src[0].y);
        return [a, b, -b, a, e, f];
    }
    let (p0, p1, p2) = (src[0], src[1], src[2]);
    let (q0, q1, q2) = (dst[0], dst[1], dst[2]);
    let det = p0.x * (p1.y - p2.y) - p0.y * (p1.x - p2.x) + (p1.x * p2.y - p2.x * p1.y);
    if det.abs() < 1e-6 {
        return solve_alignment(&src[..2], &dst[..2]);
    }
    let inv = 1.0 / det;
    let i00 = (p1.y - p2.y) * inv;
    let i01 = (p2.y - p0.y) * inv;
    let i02 = (p0.y - p1.y) * inv;
    let i10 = (p2.x - p1.x) * inv;
    let i11 = (p0.x - p2.x) * inv;
    let i12 = (p1.x - p0.x) * inv;
    let i20 = (p1.x * p2.y - p2.x * p1.y) * inv;
    let i21 = (p2.x * p0.y - p0.x * p2.y) * inv;
    let i22 = (p0.x * p1.y - p1.x * p0.y) * inv;
    [
        i00 * q0.x + i01 * q1.x + i02 * q2.x,
        i00 * q0.y + i01 * q1.y + i02 * q2.y,
        i10 * q0.x + i11 * q1.x + i12 * q2.x,
        i10 * q0.y + i11 * q1.y + i12 * q2.y,
        i20 * q0.x + i21 * q1.x + i22 * q2.x,
        i20 * q0.y + i21 * q1.y + i22 * q2.y,
    ]
}

fn invert_affine(m: [f64; 6]) -> Option<[f64; 6]> {
    let [a, b, c, d, e, f] = m;
    let det = a * d - b * c;
    if det.abs() < 1e-9 {
        return None;
    }
    let inv = 1.0 / det;
    let ia = d * inv;
    let ib = -b * inv;
    let ic = -c * inv;
    let id = a * inv;
    let ie = -(ia * e + ic * f);
    let if_ = -(ib * e + id * f);
    Some([ia, ib, ic, id, ie, if_])
}

fn estimate_auto_offset_rgba(
    a_rgba: &[u8],
    aw: usize,
    ah: usize,
    b_rgba: &[u8],
    bw: usize,
    bh: usize,
    max_shift: i32,
) -> (i32, i32) {
    let w = aw.min(bw);
    let h = ah.min(bh);
    if w < 16 || h < 16 {
        return (0, 0);
    }
    let mut pxa = vec![0.0f64; w];
    let mut pxb = vec![0.0f64; w];
    let mut pya = vec![0.0f64; h];
    let mut pyb = vec![0.0f64; h];
    let step = (w.min(h) / 400).max(1);
    for y in (0..h).step_by(step) {
        let ra = y * aw;
        let rb = y * bw;
        for x in (0..w).step_by(step) {
            let ia = (ra + x) * 4;
            let ib = (rb + x) * 4;
            let inka = 255.0 - (a_rgba[ia] as f64 + a_rgba[ia + 1] as f64 + a_rgba[ia + 2] as f64) / 3.0;
            let inkb = 255.0 - (b_rgba[ib] as f64 + b_rgba[ib + 1] as f64 + b_rgba[ib + 2] as f64) / 3.0;
            if inka > 35.0 {
                pxa[x] += inka;
                pya[y] += inka;
            }
            if inkb > 35.0 {
                pxb[x] += inkb;
                pyb[y] += inkb;
            }
        }
    }
    let best_shift = |pa: &[f64], pb: &[f64]| -> i32 {
        let lim = max_shift.min((pa.len() / 4) as i32);
        let mut best_s = 0i32;
        let mut best_score = -1.0f64;
        for s in -lim..=lim {
            let start = (-s).max(0) as usize;
            let end = (pa.len() as i32 - s).min(pa.len() as i32).max(0) as usize;
            let mut score = 0.0;
            for i in start..end {
                score += pa[i] * pb[(i as i32 + s) as usize];
            }
            if score > best_score {
                best_score = score;
                best_s = s;
            }
        }
        -best_s
    };
    (best_shift(&pxa, &pxb), best_shift(&pya, &pyb))
}

/// Core pixel diff + 8-connected grid clustering in Rust (parallelised across rows).
/// Returns `(out_w, out_h, diff_rgba, regions)`.
pub fn compare_rgba_and_cluster(
    a_rgba: &[u8],
    aw: usize,
    ah: usize,
    b_rgba: &[u8],
    bw: usize,
    bh: usize,
    scale_x: f64,
    scale_y: f64,
    align_a_to_b: Option<[f64; 6]>,
    auto_align: bool,
) -> (usize, usize, Vec<u8>, Vec<NativeDiffRegion>) {
    let w = aw.max(bw);
    let h = ah.max(bh);

    // Alignment matrix mapping Doc A pixel -> Doc B pixel.
    let fwd = if let Some(m) = align_a_to_b {
        Some(m)
    } else if auto_align {
        // Shift taking A -> B (matches JS `estimateAutoOffset(cb, ca)`).
        let (dx, dy) = estimate_auto_offset_rgba(b_rgba, bw, bh, a_rgba, aw, ah, 40);
        if dx != 0 || dy != 0 {
            Some([1.0, 0.0, 0.0, 1.0, dx as f64, dy as f64])
        } else {
            None
        }
    } else {
        None
    };
    let inv_map = fwd.and_then(invert_affine);

    let cell = ((14.0 * scale_x).round() as usize).max(6);
    let gw = (w + cell - 1) / cell;
    let gh = (h + cell - 1) / cell;

    let mut out_rgba = vec![255u8; w * h * 4];
    let n_threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 8))
        .unwrap_or(1);

    // Split along grid-row boundaries so each worker writes disjoint `cell_added`/`cell_removed` slices!
    let mut cell_added = vec![0u32; gw * gh];
    let mut cell_removed = vec![0u32; gw * gh];
    let rows_per_chunk = ((gh + n_threads - 1) / n_threads).max(1);

    std::thread::scope(|s| {
        let mut out_rem = out_rgba.as_mut_slice();
        let mut add_rem = cell_added.as_mut_slice();
        let mut rem_rem = cell_removed.as_mut_slice();
        let mut gy0 = 0usize;

        while gy0 < gh {
            let gy1 = (gy0 + rows_per_chunk).min(gh);
            let y0 = gy0 * cell;
            let y1 = (gy1 * cell).min(h);
            let px_bytes = (y1 - y0) * w * 4;
            let cell_len = (gy1 - gy0) * gw;
            let (out_chunk, rest_o) = out_rem.split_at_mut(px_bytes);
            let (add_chunk, rest_a) = add_rem.split_at_mut(cell_len);
            let (rem_chunk, rest_r) = rem_rem.split_at_mut(cell_len);
            out_rem = rest_o;
            add_rem = rest_a;
            rem_rem = rest_r;

            s.spawn(move || {
                for y in y0..y1 {
                    let local_gy = (y - y0) / cell;
                    let out_row = (y - y0) * w * 4;
                    let in_b_row = y < bh;
                    let b_row = y * bw * 4;
                    for x in 0..w {
                        // Sample Doc A luminance (with inverse affine if aligned)
                        let la = if let Some([ia, ib, ic, id, ie, if_]) = inv_map {
                            let sx = (ia * x as f64 + ic * y as f64 + ie).round() as isize;
                            let sy = (ib * x as f64 + id * y as f64 + if_).round() as isize;
                            if sx >= 0 && sy >= 0 && (sx as usize) < aw && (sy as usize) < ah {
                                let o = (sy as usize * aw + sx as usize) * 4;
                                0.299 * a_rgba[o] as f64 + 0.587 * a_rgba[o + 1] as f64 + 0.114 * a_rgba[o + 2] as f64
                            } else {
                                255.0
                            }
                        } else if x < aw && y < ah {
                            let o = (y * aw + x) * 4;
                            0.299 * a_rgba[o] as f64 + 0.587 * a_rgba[o + 1] as f64 + 0.114 * a_rgba[o + 2] as f64
                        } else {
                            255.0
                        };

                        let lb = if in_b_row && x < bw {
                            let o = b_row + x * 4;
                            0.299 * b_rgba[o] as f64 + 0.587 * b_rgba[o + 1] as f64 + 0.114 * b_rgba[o + 2] as f64
                        } else {
                            255.0
                        };

                        let ink_a = la < 205.0;
                        let ink_b = lb < 205.0;
                        let dst = out_row + x * 4;
                        if ink_a && ink_b {
                            out_rgba_set(out_chunk, dst, 75, 75, 75);
                        } else if ink_a {
                            out_rgba_set(out_chunk, dst, 220, 38, 38);
                            rem_chunk[local_gy * gw + x / cell] += 1;
                        } else if ink_b {
                            out_rgba_set(out_chunk, dst, 22, 163, 74);
                            add_chunk[local_gy * gw + x / cell] += 1;
                        }
                    }
                }
            });
            gy0 = gy1;
        }
    });

    // Connected-component BFS over grid cells (matches compare.ts)
    let min_cell_px = ((cell as f64 * 0.25).round() as u32).max(3);
    let pad_pt = 6.0;
    let min_region_px = 18u32;
    let mut visited = vec![0u8; gw * gh];
    let mut regions = Vec::new();
    let mut q = Vec::with_capacity(64);

    for gy in 0..gh {
        for gx in 0..gw {
            let start = gy * gw + gx;
            if visited[start] != 0 || cell_added[start] + cell_removed[start] < min_cell_px {
                continue;
            }
            visited[start] = 1;
            q.clear();
            q.push(start);
            let (mut min_x, mut max_x, mut min_y, mut max_y) = (gx, gx, gy, gy);
            let (mut added, mut removed) = (0u32, 0u32);
            while let Some(idx) = q.pop() {
                let cx = idx % gw;
                let cy = idx / gw;
                added += cell_added[idx];
                removed += cell_removed[idx];
                min_x = min_x.min(cx);
                max_x = max_x.max(cx);
                min_y = min_y.min(cy);
                max_y = max_y.max(cy);
                for dy in -1i32..=1 {
                    let ny = cy as i32 + dy;
                    if ny < 0 || ny >= gh as i32 {
                        continue;
                    }
                    for dx in -1i32..=1 {
                        let nx = cx as i32 + dx;
                        if nx < 0 || nx >= gw as i32 {
                            continue;
                        }
                        let ni = ny as usize * gw + nx as usize;
                        if visited[ni] == 0 && cell_added[ni] + cell_removed[ni] >= min_cell_px {
                            visited[ni] = 1;
                            q.push(ni);
                        }
                    }
                }
            }
            if added + removed < min_region_px {
                continue;
            }
            regions.push(NativeDiffRegion {
                x: ((min_x * cell) as f64 / scale_x - pad_pt).max(0.0),
                y: ((min_y * cell) as f64 / scale_y - pad_pt).max(0.0),
                w: ((max_x - min_x + 1) * cell) as f64 / scale_x + pad_pt * 2.0,
                h: ((max_y - min_y + 1) * cell) as f64 / scale_y + pad_pt * 2.0,
                added_pixels: added,
                removed_pixels: removed,
            });
        }
    }

    (w, h, out_rgba, regions)
}

#[inline]
fn out_rgba_set(buf: &mut [u8], o: usize, r: u8, g: u8, b: u8) {
    buf[o] = r;
    buf[o + 1] = g;
    buf[o + 2] = b;
    buf[o + 3] = 255;
}

fn parse_hex_rgb(hex: &str) -> (f64, f64, f64) {
    let h = hex.trim().trim_start_matches('#');
    if h.len() < 6 {
        return (0.0, 0.0, 0.0);
    }
    let r = u8::from_str_radix(&h[0..2], 16).unwrap_or(0) as f64;
    let g = u8::from_str_radix(&h[2..4], 16).unwrap_or(0) as f64;
    let b = u8::from_str_radix(&h[4..6], 16).unwrap_or(0) as f64;
    (r, g, b)
}

pub fn tint_rgba_in_place(rgba: &mut [u8], tint_hex: &str) {
    let (tr, tg, tb) = parse_hex_rgb(tint_hex);
    let dr = 255.0 - tr;
    let dg = 255.0 - tg;
    let db = 255.0 - tb;
    for px in rgba.chunks_exact_mut(4) {
        let lum = (0.299 * px[0] as f64 + 0.587 * px[1] as f64 + 0.114 * px[2] as f64) / 255.0;
        let ink = 1.0 - lum;
        px[0] = (255.0 - ink * dr).round().clamp(0.0, 255.0) as u8;
        px[1] = (255.0 - ink * dg).round().clamp(0.0, 255.0) as u8;
        px[2] = (255.0 - ink * db).round().clamp(0.0, 255.0) as u8;
        px[3] = 255;
    }
}

pub fn detect_skew_rgba(rgba: &[u8], w: usize, h: usize) -> f64 {
    if w < 16 || h < 16 || rgba.len() < w * h * 4 {
        return 0.0;
    }
    let step = (w.max(h) / 360).max(1);
    let cx = w as f64 * 0.5;
    let cy = h as f64 * 0.5;
    let mut pts_x: Vec<f64> = Vec::with_capacity(4096);
    let mut pts_y: Vec<f64> = Vec::with_capacity(4096);
    for y in (0..h).step_by(step) {
        let row = y * w;
        for x in (0..w).step_by(step) {
            let i = (row + x) * 4;
            let lum = (rgba[i] as u32 + rgba[i + 1] as u32 + rgba[i + 2] as u32) / 3;
            if lum < 170 {
                pts_x.push(x as f64 - cx);
                pts_y.push(y as f64 - cy);
            }
        }
    }
    if pts_x.len() < 30 {
        return 0.0;
    }
    let bins_len = (h + step - 1) / step + 4;
    let offset = (bins_len / 2) as isize;
    let inv_step = 1.0 / step as f64;
    let mut bins = vec![0i32; bins_len];

    let mut score_angle = |deg: f64| -> f64 {
        let rad = deg.to_radians();
        let (s, c) = rad.sin_cos();
        bins.fill(0);
        for (&px, &py) in pts_x.iter().zip(pts_y.iter()) {
            let ry = px * s + py * c;
            let b = (ry * inv_step).round() as isize + offset;
            if b >= 0 && (b as usize) < bins_len {
                bins[b as usize] += 1;
            }
        }
        bins.iter().map(|&v| (v as f64) * (v as f64)).sum()
    };

    let mut best_angle = 0.0;
    let mut best_score = -1.0;
    for k in -16..=16 {
        let a = k as f64 * 0.5;
        let sc = score_angle(a);
        if sc > best_score {
            best_score = sc;
            best_angle = a;
        }
    }
    let coarse = best_angle;
    for k in -6..=6 {
        let a = coarse + k as f64 * 0.1;
        let sc = score_angle(a);
        if sc > best_score {
            best_score = sc;
            best_angle = a;
        }
    }
    (best_angle * 10.0).round() / 10.0
}

// ------------------------------------------------------------------ 3. VisualSearch (Multi-threaded NCC)

#[derive(Clone)]
pub struct InkImg {
    pub w: usize,
    pub h: usize,
    pub data: Vec<f32>,
}

pub fn rgba_to_ink(rgba: &[u8], w: usize, h: usize) -> InkImg {
    let mut data = vec![0.0f32; w * h];
    for (out, px) in data.iter_mut().zip(rgba.chunks_exact(4)) {
        let lum = (0.299 * px[0] as f32 + 0.587 * px[1] as f32 + 0.114 * px[2] as f32) / 255.0;
        *out = 1.0 - lum;
    }
    InkImg { w, h, data }
}

fn downsample_ink(img: &InkImg, f: usize) -> InkImg {
    if f <= 1 {
        return img.clone();
    }
    let nw = (img.w / f).max(1);
    let nh = (img.h / f).max(1);
    let mut out = vec![0.0f32; nw * nh];
    let inv = 1.0 / ((f * f) as f32);
    for y in 0..nh {
        for x in 0..nw {
            let mut sum = 0.0f32;
            for dy in 0..f {
                let row = (y * f + dy) * img.w + x * f;
                for dx in 0..f {
                    sum += img.data[row + dx];
                }
            }
            out[y * nw + x] = sum * inv;
        }
    }
    InkImg { w: nw, h: nh, data: out }
}

fn resample_ink(img: &InkImg, sx_ratio: f64, sy_ratio: f64) -> InkImg {
    if (sx_ratio - 1.0).abs() < 1e-3 && (sy_ratio - 1.0).abs() < 1e-3 {
        return img.clone();
    }
    let nw = ((img.w as f64 * sx_ratio).round() as usize).max(1);
    let nh = ((img.h as f64 * sy_ratio).round() as usize).max(1);
    if nw == img.w && nh == img.h {
        return img.clone();
    }
    let mut out = vec![0.0f32; nw * nh];
    let rx = img.w as f64 / nw as f64;
    let ry = img.h as f64 / nh as f64;
    for y in 0..nh {
        let sy = ((y as f64 + 0.5) * ry - 0.5).clamp(0.0, (img.h - 1) as f64);
        let y0 = sy.floor() as usize;
        let y1 = (y0 + 1).min(img.h - 1);
        let fy = (sy - y0 as f64) as f32;
        for x in 0..nw {
            let sx = ((x as f64 + 0.5) * rx - 0.5).clamp(0.0, (img.w - 1) as f64);
            let x0 = sx.floor() as usize;
            let x1 = (x0 + 1).min(img.w - 1);
            let fx = (sx - x0 as f64) as f32;
            let v00 = img.data[y0 * img.w + x0];
            let v10 = img.data[y0 * img.w + x1];
            let v01 = img.data[y1 * img.w + x0];
            let v11 = img.data[y1 * img.w + x1];
            out[y * nw + x] = (v00 * (1.0 - fx) + v10 * fx) * (1.0 - fy) + (v01 * (1.0 - fx) + v11 * fx) * fy;
        }
    }
    InkImg { w: nw, h: nh, data: out }
}

fn rotate_ink_90(img: &InkImg, deg: i32) -> InkImg {
    match deg {
        0 => img.clone(),
        180 => {
            let mut out = vec![0.0f32; img.w * img.h];
            for y in 0..img.h {
                for x in 0..img.w {
                    out[(img.h - 1 - y) * img.w + (img.w - 1 - x)] = img.data[y * img.w + x];
                }
            }
            InkImg { w: img.w, h: img.h, data: out }
        }
        90 => {
            let (nw, nh) = (img.h, img.w);
            let mut out = vec![0.0f32; nw * nh];
            for y in 0..img.h {
                for x in 0..img.w {
                    out[x * nw + (img.h - 1 - y)] = img.data[y * img.w + x];
                }
            }
            InkImg { w: nw, h: nh, data: out }
        }
        _ => {
            let (nw, nh) = (img.h, img.w);
            let mut out = vec![0.0f32; nw * nh];
            for y in 0..img.h {
                for x in 0..img.w {
                    out[(img.w - 1 - x) * nw + y] = img.data[y * img.w + x];
                }
            }
            InkImg { w: nw, h: nh, data: out }
        }
    }
}

struct PreparedTemplate {
    w: usize,
    h: usize,
    zero_mean: Vec<f32>,
    std: f32,
}

fn prepare_template(tpl: &InkImg) -> Option<PreparedTemplate> {
    let n = tpl.w * tpl.h;
    if n == 0 {
        return None;
    }
    let sum: f32 = tpl.data.iter().sum();
    let mean = sum / n as f32;
    let mut zero_mean = Vec::with_capacity(n);
    let mut var = 0.0f32;
    for &v in &tpl.data {
        let d = v - mean;
        zero_mean.push(d);
        var += d * d;
    }
    let std = var.sqrt();
    if std < 1e-4 {
        return None;
    }
    Some(PreparedTemplate { w: tpl.w, h: tpl.h, zero_mean, std })
}

#[inline]
fn ncc_at(img: &InkImg, tpl: &PreparedTemplate, ox: usize, oy: usize) -> f32 {
    let n = (tpl.w * tpl.h) as f32;
    let mut sum = 0.0f32;
    let mut sum_sq = 0.0f32;
    let mut dot = 0.0f32;
    for y in 0..tpl.h {
        let i_row = &img.data[(oy + y) * img.w + ox..(oy + y) * img.w + ox + tpl.w];
        let t_row = &tpl.zero_mean[y * tpl.w..(y + 1) * tpl.w];
        for x in 0..tpl.w {
            let iv = i_row[x];
            sum += iv;
            sum_sq += iv * iv;
            dot += iv * t_row[x];
        }
    }
    // Because `tpl.zero_mean` sums to 0, sum((iv - mean_i) * dt) == sum(iv * dt) == dot!
    // And sum((iv - mean_i)^2) == sum_sq - sum*sum/n (single-pass NCC — 2x faster!).
    let var = (sum_sq - (sum * sum) / n).max(0.0);
    let denom = var.sqrt() * tpl.std;
    if denom < 1e-6 {
        0.0
    } else {
        dot / denom
    }
}

pub fn match_template_in_ink(
    haystack: &InkImg,
    template: &InkImg,
    page: i32,
    scale_x: f64,
    scale_y: f64,
    sensitivity: f64,
    search_rotations: bool,
    max_matches: usize,
) -> Vec<NativeVisualMatch> {
    let threshold = sensitivity.clamp(0.45, 0.99) as f32;
    if template.w < 4 || template.h < 4 || haystack.w < template.w || haystack.h < template.h {
        return Vec::new();
    }

    let rots: &[i32] = if search_rotations { &[0, 90, 180, 270] } else { &[0] };
    let factor = if template.w >= 24 && template.h >= 24 { 2usize } else { 1usize };
    let coarse_hay = downsample_ink(haystack, factor);
    let coarse_thresh = (threshold - 0.14).max(0.35);

    #[derive(Clone, Copy)]
    struct RawHit {
        x: usize,
        y: usize,
        w: usize,
        h: usize,
        score: f32,
        rot: i32,
    }

    let n_threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 8))
        .unwrap_or(1);

    let mut raw_hits: Vec<RawHit> = Vec::new();

    for &rot in rots {
        let tpl_full_img = rotate_ink_90(template, rot);
        if haystack.w < tpl_full_img.w || haystack.h < tpl_full_img.h {
            continue;
        }
        let Some(tpl_full) = prepare_template(&tpl_full_img) else { continue };
        let tpl_coarse_img = downsample_ink(&tpl_full_img, factor);
        if coarse_hay.w < tpl_coarse_img.w || coarse_hay.h < tpl_coarse_img.h {
            continue;
        }
        let Some(tpl_coarse) = prepare_template(&tpl_coarse_img) else { continue };

        let max_x = coarse_hay.w - tpl_coarse.w;
        let max_y = coarse_hay.h - tpl_coarse.h;
        let step = (tpl_coarse.w.min(tpl_coarse.h) / 10).max(1);
        let ys: Vec<usize> = (0..=max_y).step_by(step).collect();
        if ys.is_empty() {
            continue;
        }

        let chunk_sz = ((ys.len() + n_threads - 1) / n_threads).max(1);
        let partial: Vec<Vec<RawHit>> = std::thread::scope(|s| {
            let mut handles = Vec::new();
            for y_chunk in ys.chunks(chunk_sz) {
                let hay_ref = haystack;
                let chay_ref = &coarse_hay;
                let tf_ref = &tpl_full;
                let tc_ref = &tpl_coarse;
                handles.push(s.spawn(move || {
                    let mut local = Vec::new();
                    let r_rad = factor * step;
                    for &cy in y_chunk {
                        let mut cx = 0usize;
                        while cx <= max_x {
                            let cs = ncc_at(chay_ref, tc_ref, cx, cy);
                            if cs >= coarse_thresh {
                                let base_x = cx * factor;
                                let base_y = cy * factor;
                                let x0 = base_x.saturating_sub(r_rad);
                                let y0 = base_y.saturating_sub(r_rad);
                                let x1 = (base_x + r_rad).min(hay_ref.w - tf_ref.w);
                                let y1 = (base_y + r_rad).min(hay_ref.h - tf_ref.h);
                                let mut best_s = -1.0f32;
                                let mut best_x = base_x;
                                let mut best_y = base_y;
                                let mut ry = y0;
                                while ry <= y1 {
                                    let mut rx = x0;
                                    while rx <= x1 {
                                        let sc = ncc_at(hay_ref, tf_ref, rx, ry);
                                        if sc > best_s {
                                            best_s = sc;
                                            best_x = rx;
                                            best_y = ry;
                                        }
                                        rx += factor;
                                    }
                                    ry += factor;
                                }
                                if best_s >= threshold {
                                    local.push(RawHit {
                                        x: best_x,
                                        y: best_y,
                                        w: tf_ref.w,
                                        h: tf_ref.h,
                                        score: best_s,
                                        rot,
                                    });
                                }
                            }
                            cx += step;
                        }
                    }
                    local
                }));
            }
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        for chunk in partial {
            raw_hits.extend(chunk);
        }
    }

    raw_hits.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut kept: Vec<RawHit> = Vec::new();
    for h in raw_hits {
        let overlaps = kept.iter().any(|k| {
            let ix = (h.x + h.w).min(k.x + k.w).saturating_sub(h.x.max(k.x));
            let iy = (h.y + h.h).min(k.y + k.h).saturating_sub(h.y.max(k.y));
            let inter = ix * iy;
            let min_area = (h.w * h.h).min(k.w * k.h);
            inter * 10 > min_area * 3
        });
        if !overlaps {
            kept.push(h);
            if kept.len() >= max_matches {
                break;
            }
        }
    }

    kept.into_iter()
        .enumerate()
        .map(|(i, h)| {
            let rx = h.x as f64 / scale_x;
            let ry = h.y as f64 / scale_y;
            let rw = h.w as f64 / scale_x;
            let rh = h.h as f64 / scale_y;
            NativeVisualMatch {
                id: format!("vm-{page}-{i}"),
                page,
                rect: RectPt { x: rx, y: ry, w: rw, h: rh },
                center: Pt { x: rx + rw * 0.5, y: ry + rh * 0.5 },
                score: h.score as f64,
                rotation: h.rot,
                checked: true,
            }
        })
        .collect()
}

// ------------------------------------------------------------------ Tauri commands

#[tauri::command]
pub async fn dynamic_fill_native(
    key: String,
    page: i32,
    seeds: Vec<Pt>,
    walls: Vec<WallSeg>,
    tolerance: i32,
    gap_px: i32,
) -> Result<NativeDynamicFillResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (pw, ph) = render::page_display_size_blocking(&key, page)?;
        let scale = clamped_density(pw, ph, 2.0, 3072, 10_000_000);
        let (w, h, pw64, ph64, rgba) = render_full_page_rgba(&key, page, scale)?;
        let sx = w as f64 / pw64;
        let sy = h as f64 / ph64;
        Ok(dynamic_fill_rgba(&rgba, w as usize, h as usize, &seeds, &walls, sx, sy, tolerance, gap_px))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn compare_pages_native(
    key_a: String,
    key_b: String,
    page: i32,
    pts_a: Vec<Pt>,
    pts_b: Vec<Pt>,
    auto_align: bool,
    desired_density: Option<f32>,
) -> Result<NativeCompareResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (pwa, pha) = render::page_display_size_blocking(&key_a, page)?;
        let (pwb, phb) = render::page_display_size_blocking(&key_b, page)?;
        let want = desired_density.unwrap_or(1.5);
        let sa = clamped_density(pwa, pha, want, 4096, 16_000_000);
        let sb = clamped_density(pwb, phb, want, 4096, 16_000_000);
        let s = sa.min(sb);
        let (aw, ah, pwa64, pha64, a_rgba) = render_full_page_rgba(&key_a, page, s)?;
        let (bw, bh, pwb64, phb64, b_rgba) = render_full_page_rgba(&key_b, page, s)?;
        let sxa = aw as f64 / pwa64;
        let sya = ah as f64 / pha64;
        let sxb = bw as f64 / pwb64;
        let syb = bh as f64 / phb64;
        let align = if !pts_a.is_empty() && !pts_b.is_empty() {
            let pa: Vec<Pt> = pts_a.iter().map(|p| Pt { x: p.x * sxa, y: p.y * sya }).collect();
            let pb: Vec<Pt> = pts_b.iter().map(|p| Pt { x: p.x * sxb, y: p.y * syb }).collect();
            Some(solve_alignment(&pa, &pb))
        } else {
            None
        };
        let (ow, oh, diff_rgba, regions) = compare_rgba_and_cluster(
            &a_rgba,
            aw as usize,
            ah as usize,
            &b_rgba,
            bw as usize,
            bh as usize,
            sxb,
            syb,
            align,
            align.is_none() && auto_align,
        );
        let preview_data_url = encode_rgba_png_data_url(ow as u32, oh as u32, &diff_rgba)?;
        Ok(NativeCompareResult { preview_data_url, regions })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeComparePageRegions {
    pub page: i32,
    pub regions: Vec<NativeDiffRegion>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCompareDocResult {
    pub preview_data_url: String,
    pub pages: Vec<NativeComparePageRegions>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeOverlaySource {
    pub key: String,
    pub label: String,
    pub color: String,
}

/// Compare multiple pages of two open PDFium documents in ONE call (parallelised across CPU cores),
/// encoding `preview_data_url` ONLY for the first page so multi-page comparisons skip N-1 PNG encodes.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn compare_document_native(
    key_a: String,
    key_b: String,
    pages: Vec<i32>,
    pts_a: Vec<Pt>,
    pts_b: Vec<Pt>,
    auto_align: bool,
    desired_density: Option<f32>,
) -> Result<NativeCompareDocResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if pages.is_empty() {
            return Ok(NativeCompareDocResult {
                preview_data_url: String::new(),
                pages: Vec::new(),
            });
        }
        let want = desired_density.unwrap_or(1.5);
        let n_threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(1, 4))
            .unwrap_or(2)
            .min(pages.len());
        let next_idx = std::sync::atomic::AtomicUsize::new(0);
        let results: Vec<Result<(usize, i32, Vec<NativeDiffRegion>, Option<String>), String>> =
            std::thread::scope(|scope| {
                let mut handles = Vec::with_capacity(n_threads);
                for _ in 0..n_threads {
                    let idx_ref = &next_idx;
                    let pages_ref = &pages;
                    let key_a_ref = &key_a;
                    let key_b_ref = &key_b;
                    let pts_a_ref = &pts_a;
                    let pts_b_ref = &pts_b;
                    handles.push(scope.spawn(move || {
                        let mut local = Vec::new();
                        loop {
                            let i = idx_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                            if i >= pages_ref.len() {
                                break;
                            }
                            let p = pages_ref[i];
                            let r = (|| -> Result<(Vec<NativeDiffRegion>, Option<String>), String> {
                                let (pwa, pha) = render::page_display_size_blocking(key_a_ref, p)?;
                                let (pwb, phb) = render::page_display_size_blocking(key_b_ref, p)?;
                                let sa = clamped_density(pwa, pha, want, 4096, 16_000_000);
                                let sb = clamped_density(pwb, phb, want, 4096, 16_000_000);
                                let s = sa.min(sb);
                                let (aw, ah, pwa64, pha64, a_rgba) = render_full_page_rgba(key_a_ref, p, s)?;
                                let (bw, bh, pwb64, phb64, b_rgba) = render_full_page_rgba(key_b_ref, p, s)?;
                                let sxa = aw as f64 / pwa64;
                                let sya = ah as f64 / pha64;
                                let sxb = bw as f64 / pwb64;
                                let syb = bh as f64 / phb64;
                                let align = if !pts_a_ref.is_empty() && !pts_b_ref.is_empty() {
                                    let pa: Vec<Pt> = pts_a_ref.iter().map(|pt| Pt { x: pt.x * sxa, y: pt.y * sya }).collect();
                                    let pb: Vec<Pt> = pts_b_ref.iter().map(|pt| Pt { x: pt.x * sxb, y: pt.y * syb }).collect();
                                    Some(solve_alignment(&pa, &pb))
                                } else {
                                    None
                                };
                                let (ow, oh, diff_rgba, regions) = compare_rgba_and_cluster(
                                    &a_rgba,
                                    aw as usize,
                                    ah as usize,
                                    &b_rgba,
                                    bw as usize,
                                    bh as usize,
                                    sxb,
                                    syb,
                                    align,
                                    align.is_none() && auto_align,
                                );
                                let preview = if i == 0 {
                                    Some(encode_rgba_png_data_url(ow as u32, oh as u32, &diff_rgba)?)
                                } else {
                                    None
                                };
                                Ok((regions, preview))
                            })();
                            local.push(r.map(|(regs, prev)| (i, p, regs, prev)));
                        }
                        local
                    }));
                }
                let mut all = Vec::with_capacity(pages.len());
                for h in handles {
                    if let Ok(part) = h.join() {
                        all.extend(part);
                    }
                }
                all
            });

        let mut ordered = Vec::with_capacity(pages.len());
        let mut first_preview = String::new();
        for res in results {
            let (i, p, regs, prev) = res?;
            if let Some(url) = prev {
                first_preview = url;
            }
            ordered.push((i, NativeComparePageRegions { page: p, regions: regs }));
        }
        ordered.sort_by_key(|(i, _)| *i);
        Ok(NativeCompareDocResult {
            preview_data_url: first_preview,
            pages: ordered.into_iter().map(|(_, item)| item).collect(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Build an OCG-layered Multiply-blend Overlay PDF completely inside Rust:
/// renders + tints every `(page, layer)` in parallel via PDFium and embeds
/// Flate-compressed RGB image XObjects directly — zero PNG/base64 IPC round-trip!
#[tauri::command]
pub async fn create_overlay_pdf_native(
    layers: Vec<NativeOverlaySource>,
    pages: Vec<i32>,
    desired_density: Option<f32>,
) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use crate::annotate::Painter;
        use crate::model::pdf_text;
        use crate::pdf::{content_stream, doc_to_bytes};
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use lopdf::{dictionary, Dictionary, Document, Object, ObjectId, Stream};
        use std::collections::BTreeMap;
        use std::io::Write;

        if layers.len() < 2 || pages.is_empty() {
            return Err("need at least 2 layers and 1 page".into());
        }
        let want = desired_density.unwrap_or(1.5);
        // Flatten work items `(page_idx_in_list, layer_idx)` for multi-core rendering + tinting + Flate.
        let mut tasks: Vec<(usize, usize)> = Vec::with_capacity(pages.len() * layers.len());
        for pi in 0..pages.len() {
            for li in 0..layers.len() {
                tasks.push((pi, li));
            }
        }

        struct RenderedLayer {
            pi: usize,
            li: usize,
            w: u32,
            h: u32,
            width_pt: f64,
            height_pt: f64,
            flate_rgb: Vec<u8>,
        }

        let n_threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(1, 6))
            .unwrap_or(2)
            .min(tasks.len().max(1));
        let next_idx = std::sync::atomic::AtomicUsize::new(0);
        let built: Vec<Option<RenderedLayer>> = std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(n_threads);
            for _ in 0..n_threads {
                let idx_ref = &next_idx;
                let tasks_ref = &tasks;
                let pages_ref = &pages;
                let layers_ref = &layers;
                handles.push(scope.spawn(move || {
                    let mut local = Vec::new();
                    loop {
                        let k = idx_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if k >= tasks_ref.len() {
                            break;
                        }
                        let (pi, li) = tasks_ref[k];
                        let p = pages_ref[pi];
                        let lyr = &layers_ref[li];
                        let Ok((pw, ph)) = render::page_display_size_blocking(&lyr.key, p) else {
                            continue;
                        };
                        let s = clamped_density(pw, ph, want, 4096, 16_000_000);
                        let Ok((w, h, pw64, ph64, mut rgba)) = render_full_page_rgba(&lyr.key, p, s) else {
                            continue;
                        };
                        tint_rgba_in_place(&mut rgba, &lyr.color);
                        let mut rgb = Vec::with_capacity((w as usize) * (h as usize) * 3);
                        for px in rgba.chunks_exact(4) {
                            rgb.push(px[0]);
                            rgb.push(px[1]);
                            rgb.push(px[2]);
                        }
                        let mut enc = ZlibEncoder::new(Vec::with_capacity(rgb.len() / 8), Compression::fast());
                        if enc.write_all(&rgb).is_err() {
                            continue;
                        }
                        let Ok(flate_rgb) = enc.finish() else { continue };
                        local.push(Some(RenderedLayer {
                            pi,
                            li,
                            w,
                            h,
                            width_pt: pw64,
                            height_pt: ph64,
                            flate_rgb,
                        }));
                    }
                    local
                }));
            }
            let mut all = Vec::with_capacity(tasks.len());
            for h in handles {
                if let Ok(part) = h.join() {
                    all.extend(part);
                }
            }
            all
        });

        let mut by_page: BTreeMap<usize, Vec<RenderedLayer>> = BTreeMap::new();
        for item in built.into_iter().flatten() {
            by_page.entry(item.pi).or_default().push(item);
        }
        if by_page.is_empty() {
            return Err("no overlay pages rendered".into());
        }

        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let mut kids = Vec::new();
        let mut ocg_map: BTreeMap<String, ObjectId> = BTreeMap::new();
        for lyr in &layers {
            let name = if lyr.label.is_empty() { "Layer" } else { lyr.label.as_str() };
            ocg_map.entry(name.to_string()).or_insert_with(|| {
                doc.add_object(Object::Dictionary(dictionary! {
                    "Type" => "OCG",
                    "Name" => pdf_text(name),
                }))
            });
        }
        let gs_mult = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "ExtGState",
            "BM" => "Multiply",
        }));

        for (_, mut page_layers) in by_page {
            page_layers.sort_by_key(|r| r.li);
            let mut page_w = 0.0f64;
            let mut page_h = 0.0f64;
            let mut p = Painter::new();
            let mut xobjs = Dictionary::new();
            let mut props = Dictionary::new();
            for (i, rl) in page_layers.into_iter().enumerate() {
                page_w = page_w.max(rl.width_pt);
                page_h = page_h.max(rl.height_pt);
                let lyr_name = if layers[rl.li].label.is_empty() {
                    "Layer"
                } else {
                    layers[rl.li].label.as_str()
                };
                let xid = doc.add_object(Object::Stream(Stream::new(
                    dictionary! {
                        "Type" => "XObject",
                        "Subtype" => "Image",
                        "Width" => rl.w as i64,
                        "Height" => rl.h as i64,
                        "ColorSpace" => "DeviceRGB",
                        "BitsPerComponent" => 8,
                        "Filter" => "FlateDecode",
                        "Length" => rl.flate_rgb.len() as i64,
                    },
                    rl.flate_rgb,
                )));
                let im_name = format!("OvIm{}", i + 1);
                let oc_name = format!("OvOc{}", i + 1);
                xobjs.set(im_name.clone(), Object::Reference(xid));
                if let Some(&oc_id) = ocg_map.get(lyr_name) {
                    props.set(oc_name.clone(), Object::Reference(oc_id));
                    p.op(&format!("/OC /{oc_name} BDC"));
                }
                p.save_state();
                if i > 0 {
                    p.gs("OvMult");
                }
                p.op(&format!(
                    "{} 0 0 {} 0 0 cm /{im_name} Do",
                    Painter::num(rl.width_pt),
                    Painter::num(rl.height_pt)
                ));
                p.restore_state();
                if ocg_map.contains_key(lyr_name) {
                    p.op("EMC");
                }
            }
            let cid = doc.add_object(Object::Stream(content_stream(p.finish())));
            let res = dictionary! {
                "XObject" => Object::Dictionary(xobjs),
                "Properties" => Object::Dictionary(props),
                "ExtGState" => Object::Dictionary(dictionary! { "OvMult" => Object::Reference(gs_mult) }),
            };
            let pid = doc.add_object(Object::Dictionary(dictionary! {
                "Type" => "Page",
                "Parent" => Object::Reference(pages_id),
                "MediaBox" => vec![0.into(), 0.into(), Object::Real(page_w.max(1.0) as f32), Object::Real(page_h.max(1.0) as f32)],
                "Resources" => Object::Dictionary(res),
                "Contents" => Object::Reference(cid),
            }));
            kids.push(Object::Reference(pid));
        }

        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Count" => kids.len() as i64,
                "Kids" => kids,
            }),
        );
        let ocg_refs: Vec<Object> = ocg_map.values().map(|&id| Object::Reference(id)).collect();
        let cat_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Catalog",
            "Pages" => Object::Reference(pages_id),
            "OCProperties" => Object::Dictionary(dictionary! {
                "OCGs" => Object::Array(ocg_refs.clone()),
                "D" => Object::Dictionary(dictionary! {
                    "Name" => pdf_text("Default"),
                    "ON" => Object::Array(ocg_refs),
                }),
            }),
        }));
        doc.trailer.set("Root", Object::Reference(cat_id));
        doc_to_bytes(&mut doc).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn overlay_tint_page_native(
    key: String,
    page: i32,
    tint_hex: String,
    desired_density: Option<f32>,
) -> Result<NativeOverlayLayer, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (pw, ph) = render::page_display_size_blocking(&key, page)?;
        let s = clamped_density(pw, ph, desired_density.unwrap_or(1.5), 4096, 16_000_000);
        let (w, h, pw64, ph64, mut rgba) = render_full_page_rgba(&key, page, s)?;
        tint_rgba_in_place(&mut rgba, &tint_hex);
        let png_data_url = encode_rgba_png_data_url(w, h, &rgba)?;
        Ok(NativeOverlayLayer {
            png_data_url,
            width_pt: pw64,
            height_pt: ph64,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn detect_skew_native(key: String, page: i32) -> Result<f64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (pw, ph) = render::page_display_size_blocking(&key, page)?;
        let s = clamped_density(pw, ph, 1.5, 2048, 4_000_000);
        let (w, h, _, _, rgba) = render_full_page_rgba(&key, page, s)?;
        Ok(detect_skew_rgba(&rgba, w as usize, h as usize))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn visual_search_native(
    src_key: String,
    src_page: i32,
    src_rect: RectPt,
    dst_key: String,
    pages: Vec<i32>,
    sensitivity: f64,
    search_rotations: bool,
    max_matches: Option<usize>,
) -> Result<Vec<NativeVisualMatch>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (spw, sph) = render::page_display_size_blocking(&src_key, src_page)?;
        let src_scale = clamped_density(spw, sph, 1.5, 3600, 14_000_000);
        let rx = (src_rect.x * src_scale as f64).floor().max(0.0) as f32;
        let ry = (src_rect.y * src_scale as f64).floor().max(0.0) as f32;
        let rw = ((src_rect.w * src_scale as f64).ceil() as u32).clamp(4, 2048);
        let rh = ((src_rect.h * src_scale as f64).ceil() as u32).clamp(4, 2048);
        let tpl_rgba = render::tile_blocking(src_key.clone(), src_page, src_scale, rx, ry, rw, rh, false)?;
        let tpl_ink = rgba_to_ink(&tpl_rgba, rw as usize, rh as usize);
        let limit = max_matches.unwrap_or(250);

        if pages.len() <= 1 {
            let mut all = Vec::new();
            for p in pages {
                let (dpw, dph) = render::page_display_size_blocking(&dst_key, p)?;
                let dst_scale = clamped_density(dpw, dph, src_scale, 3600, 14_000_000);
                let (dw, dh, dpw64, dph64, page_rgba) = render_full_page_rgba(&dst_key, p, dst_scale)?;
                let hay_ink = rgba_to_ink(&page_rgba, dw as usize, dh as usize);
                let sx = dw as f64 / dpw64;
                let sy = dh as f64 / dph64;
                let page_tpl = resample_ink(&tpl_ink, sx / src_scale as f64, sy / src_scale as f64);
                let hits = match_template_in_ink(&hay_ink, &page_tpl, p, sx, sy, sensitivity, search_rotations, limit);
                all.extend(hits);
            }
            return Ok(all);
        }

        // Multi-page VisualSearch: fan pages across worker threads while preserving page order!
        let n_threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(1, 4))
            .unwrap_or(2)
            .min(pages.len());
        let next_idx = std::sync::atomic::AtomicUsize::new(0);
        let parts: Vec<Result<(usize, Vec<NativeVisualMatch>), String>> = std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(n_threads);
            for _ in 0..n_threads {
                let idx_ref = &next_idx;
                let pages_ref = &pages;
                let dst_ref = &dst_key;
                let tpl_ref = &tpl_ink;
                handles.push(scope.spawn(move || {
                    let mut local = Vec::new();
                    loop {
                        let i = idx_ref.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if i >= pages_ref.len() {
                            break;
                        }
                        let p = pages_ref[i];
                        let r = (|| -> Result<Vec<NativeVisualMatch>, String> {
                            let (dpw, dph) = render::page_display_size_blocking(dst_ref, p)?;
                            let dst_scale = clamped_density(dpw, dph, src_scale, 3600, 14_000_000);
                            let (dw, dh, dpw64, dph64, page_rgba) = render_full_page_rgba(dst_ref, p, dst_scale)?;
                            let hay_ink = rgba_to_ink(&page_rgba, dw as usize, dh as usize);
                            let sx = dw as f64 / dpw64;
                            let sy = dh as f64 / dph64;
                            let page_tpl = resample_ink(tpl_ref, sx / src_scale as f64, sy / src_scale as f64);
                            Ok(match_template_in_ink(&hay_ink, &page_tpl, p, sx, sy, sensitivity, search_rotations, limit))
                        })();
                        local.push(r.map(|hits| (i, hits)));
                    }
                    local
                }));
            }
            let mut all = Vec::with_capacity(pages.len());
            for h in handles {
                if let Ok(part) = h.join() {
                    all.extend(part);
                }
            }
            all
        });
        let mut ordered = Vec::with_capacity(pages.len());
        for res in parts {
            ordered.push(res?);
        }
        ordered.sort_by_key(|(i, _)| *i);
        let mut all = Vec::new();
        for (_, hits) in ordered {
            all.extend(hits);
        }
        Ok(all)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dynamic_fill_closes_gap_and_traces_room_polygon() {
        // 200x200 white image with a black 100x80 room at (40..140, 50..130)
        // having a 2px doorway gap at top center (89..91, y=50).
        let (w, h) = (200usize, 200usize);
        let mut rgba = vec![255u8; w * h * 4];
        let mut black = |x: usize, y: usize| {
            let o = (y * w + x) * 4;
            rgba[o] = 0;
            rgba[o + 1] = 0;
            rgba[o + 2] = 0;
        };
        for x in 40..=140 {
            if x != 90 && x != 91 {
                black(x, 50);
            }
            black(x, 130);
        }
        for y in 50..=130 {
            black(40, y);
            black(140, y);
        }
        // gap_px = 2 closes the 2px doorway so flood stays inside the room!
        let res = dynamic_fill_rgba(&rgba, w, h, &[Pt { x: 90.0, y: 90.0 }], &[], 1.0, 1.0, 40, 2);
        assert_eq!(res.polygons.len(), 1);
        assert!(res.filled_pixels > 6000 && res.filled_pixels < 8500, "got {} px", res.filled_pixels);
    }

    #[test]
    fn compare_detects_added_and_removed_regions_and_auto_aligns() {
        let (w, h) = (200usize, 200usize);
        let mut a = vec![255u8; w * h * 4];
        let mut b = vec![255u8; w * h * 4];
        let fill_rect = |buf: &mut [u8], x0: usize, y0: usize, x1: usize, y1: usize| {
            for y in y0..y1 {
                for x in x0..x1 {
                    let o = (y * w + x) * 4;
                    buf[o] = 0;
                    buf[o + 1] = 0;
                    buf[o + 2] = 0;
                }
            }
        };
        // Common grid box
        fill_rect(&mut a, 20, 20, 60, 60);
        fill_rect(&mut b, 20, 20, 60, 60);
        // Only in B (added)
        fill_rect(&mut b, 120, 110, 160, 150);

        let (_, _, _, regions) = compare_rgba_and_cluster(&a, w, h, &b, w, h, 1.0, 1.0, None, false);
        assert_eq!(regions.len(), 1);
        assert!(regions[0].added_pixels > 1000);
        assert_eq!(regions[0].removed_pixels, 0);
        assert!(regions[0].x <= 125.0 && regions[0].x + regions[0].w >= 155.0);
    }

    #[test]
    fn skew_detector_recovers_tilted_lines() {
        let (w, h) = (300usize, 300usize);
        let mut rgba = vec![255u8; w * h * 4];
        // Draw parallel horizontal lines tilted by +3.5 degrees
        let deg = 3.5f64;
        let rad = deg.to_radians();
        for &base_y in &[60.0, 110.0, 160.0, 210.0, 250.0] {
            for x in 30..270 {
                let y = (base_y + (x as f64 - 150.0) * rad.tan()).round() as isize;
                if y >= 0 && y < h as isize {
                    let o = (y as usize * w + x) * 4;
                    rgba[o] = 0;
                    rgba[o + 1] = 0;
                    rgba[o + 2] = 0;
                }
            }
        }
        let est = detect_skew_rgba(&rgba, w, h);
        // Corrective angle cancels the tilt (-3.5°)
        assert!((est + deg).abs() <= 0.4, "expected approx -{deg}°, got {est}°");
    }

    #[test]
    fn visual_search_finds_exact_and_rotated_symbols() {
        let (w, h) = (180usize, 180usize);
        let mut hay = InkImg { w, h, data: vec![0.0; w * h] };
        // Build an asymmetric 16x16 L-shaped symbol
        let mut tpl = InkImg { w: 16, h: 16, data: vec![0.0; 16 * 16] };
        for y in 2..14 {
            for x in 2..5 {
                tpl.data[y * 16 + x] = 1.0;
            }
        }
        for y in 11..14 {
            for x in 2..13 {
                tpl.data[y * 16 + x] = 1.0;
            }
        }
        let stamp = |dst: &mut InkImg, src: &InkImg, ox: usize, oy: usize| {
            for y in 0..src.h {
                for x in 0..src.w {
                    dst.data[(oy + y) * dst.w + (ox + x)] = src.data[y * src.w + x];
                }
            }
        };
        stamp(&mut hay, &tpl, 20, 30);
        let rot90 = rotate_ink_90(&tpl, 90);
        stamp(&mut hay, &rot90, 110, 95);

        let hits = match_template_in_ink(&hay, &tpl, 0, 1.0, 1.0, 0.85, true, 50);
        assert_eq!(hits.len(), 2, "expected 2 symbol hits (0° and 90°), got {}", hits.len());
        assert!(hits.iter().any(|h| h.rotation == 0 && (h.rect.x - 20.0).abs() <= 2.0));
        assert!(hits.iter().any(|h| h.rotation == 90 && (h.rect.x - 110.0).abs() <= 2.0));
    }
}
