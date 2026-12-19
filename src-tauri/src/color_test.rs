//! Colour-processing tests — see `color.rs`.
//!
//! Every one of these reads the rewritten *content stream* back rather than
//! trusting the return value: the whole feature is "what the page is painted
//! in", and the only place that lives is the operator text.

#[cfg(test)]
mod tests {
    use crate::color::{inventory, process, ColorOptions, ColorPair};
    use lopdf::{dictionary, Document, Object, ObjectId, Stream};

    fn opts(mode: &str) -> ColorOptions {
        ColorOptions {
            mode: mode.into(),
            pairs: Vec::new(),
            mask_color: None,
            tolerance: 0.0,
            from_color: None,
            to_color: None,
            scale_color: true,
            threshold: None,
            amount: 0.0,
            process_images: false,
        }
    }

    /// A one-page document whose content is `content` and whose page resources
    /// are `res`.
    fn doc_with(content: &[u8], res: lopdf::Dictionary) -> (Document, ObjectId) {
        finish(Document::with_version("1.7"), content, res)
    }

    /// The same, around a document that already holds the objects `res` points
    /// at. Building those in a *second* `Document` and copying them across would
    /// hand out ids that collide with this one's page tree.
    fn finish(mut doc: Document, content: &[u8], res: lopdf::Dictionary) -> (Document, ObjectId) {
        let pages_id = doc.new_object_id();
        let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, content.to_vec())));
        let page_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => Object::Dictionary(res),
            "Contents" => Object::Reference(content_id),
        }));
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![Object::Reference(page_id)], "Count" => 1i64 }),
        );
        let catalog = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
        doc.trailer.set("Root", Object::Reference(catalog));
        (doc, page_id)
    }

    fn page_text(doc: &Document, page_id: ObjectId) -> String {
        String::from_utf8_lossy(&doc.get_page_content(page_id).unwrap()).into_owned()
    }

    /// The three numbers of the first `rg` in the stream.
    fn first_rg(text: &str) -> [f64; 3] {
        let i = text.find(" rg").expect("an rg operator");
        let nums: Vec<f64> = text[..i].split_whitespace().rev().take(3).filter_map(|t| t.parse().ok()).collect();
        [nums[2], nums[1], nums[0]]
    }

    #[test]
    fn grayscale_rewrites_device_rgb() {
        let (mut doc, page) = doc_with(b"1 0 0 rg 0 0 100 100 re f", lopdf::Dictionary::new());
        let stats = process(&mut doc, &[0], &opts("grayscale")).unwrap();
        assert_eq!(stats.colors, 1);
        let t = page_text(&doc, page);
        let c = first_rg(&t);
        // Rec.601 luma of pure red.
        assert!((c[0] - 0.299).abs() < 1e-4 && c[0] == c[1] && c[1] == c[2], "got {c:?} from {t}");
        // The geometry is untouched — this is a recolour, not a redraw.
        assert!(t.contains("0 0 100 100 re"), "{t}");
    }

    #[test]
    fn grayscale_converts_cmyk_and_gray_operators() {
        let (mut doc, page) = doc_with(b"0 1 1 0 k 0.25 g 1 0 0 RG S", lopdf::Dictionary::new());
        process(&mut doc, &[0], &opts("grayscale")).unwrap();
        let t = page_text(&doc, page);
        // `k` and `g` both become `rg`; the stroke colour becomes `RG`.
        assert_eq!(t.matches(" rg").count(), 2, "{t}");
        assert_eq!(t.matches(" RG").count(), 1, "{t}");
        assert!(!t.contains(" k"), "{t}");
    }

    #[test]
    fn black_and_white_uses_the_threshold() {
        let mut o = opts("blackAndWhite");
        o.threshold = Some(0.4);
        // 0.5 grey is above 0.4 and comes out white; 0.3 is below and goes black.
        let (mut doc, page) = doc_with(b"0.5 g 0 0 1 1 re f 0.3 g 0 0 1 1 re f", lopdf::Dictionary::new());
        process(&mut doc, &[0], &o).unwrap();
        let t = page_text(&doc, page);
        assert!(t.starts_with("1 1 1 rg"), "{t}");
        assert!(t.contains("0 0 0 rg"), "{t}");
    }

    #[test]
    fn modify_leaves_unnamed_colours_alone() {
        let mut o = opts("modify");
        o.pairs = vec![ColorPair { from: "#ff0000".into(), to: "#0000ff".into() }];
        let (mut doc, page) = doc_with(b"1 0 0 rg 0 1 0 rg 0.9 0.05 0.05 rg", lopdf::Dictionary::new());
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.colors, 1, "only the exact red matches at tolerance 0");
        let t = page_text(&doc, page);
        assert!(t.starts_with("0 0 1 rg"), "{t}");
        assert!(t.contains("0 1 0 rg"), "green untouched: {t}");
        assert!(t.contains("0.9 0.05 0.05 rg"), "near-red untouched at tolerance 0: {t}");
    }

    #[test]
    fn modify_tolerance_catches_near_misses() {
        let mut o = opts("modify");
        o.pairs = vec![ColorPair { from: "#ff0000".into(), to: "#0000ff".into() }];
        o.tolerance = 0.1;
        let (mut doc, page) = doc_with(b"0.9 0.05 0.05 rg", lopdf::Dictionary::new());
        assert_eq!(process(&mut doc, &[0], &o).unwrap().colors, 1);
        assert!(page_text(&doc, page).starts_with("0 0 1 rg"));
    }

    #[test]
    fn colorize_ramps_by_luminance_and_flattens_without_scale() {
        let mut o = opts("colorize");
        o.from_color = Some("#000000".into());
        o.to_color = Some("#ff0000".into());
        let (mut doc, page) = doc_with(b"1 1 1 rg 0 0 0 rg", lopdf::Dictionary::new());
        process(&mut doc, &[0], &o).unwrap();
        let t = page_text(&doc, page);
        assert!(t.starts_with("1 0 0 rg"), "white lands on the light end: {t}");
        assert!(t.contains("0 0 0 rg"), "black lands on the dark end: {t}");

        o.scale_color = false;
        let (mut doc, page) = doc_with(b"1 1 1 rg 0 0 0 rg", lopdf::Dictionary::new());
        process(&mut doc, &[0], &o).unwrap();
        let t = page_text(&doc, page);
        assert_eq!(t.matches("1 0 0 rg").count(), 2, "everything flattens onto one colour: {t}");
    }

    #[test]
    fn hue_and_saturation_move_the_colour_they_should() {
        let mut o = opts("saturation");
        o.amount = -1.0;
        let (mut doc, page) = doc_with(b"1 0 0 rg", lopdf::Dictionary::new());
        process(&mut doc, &[0], &o).unwrap();
        let c = first_rg(&page_text(&doc, page));
        assert!((c[0] - c[1]).abs() < 1e-3 && (c[1] - c[2]).abs() < 1e-3, "fully desaturated: {c:?}");

        let mut o = opts("hue");
        o.amount = 120.0;
        let (mut doc, page) = doc_with(b"1 0 0 rg", lopdf::Dictionary::new());
        process(&mut doc, &[0], &o).unwrap();
        let c = first_rg(&page_text(&doc, page));
        assert!(c[1] > 0.9 && c[0] < 0.1 && c[2] < 0.1, "red turned 120° is green: {c:?}");
    }

    // ---- "no colour" -------------------------------------------------------

    #[test]
    fn an_empty_to_stops_the_marks_being_painted() {
        let mut o = opts("modify");
        o.pairs = vec![ColorPair { from: "#ff0000".into(), to: String::new() }];
        let (mut doc, page) = doc_with(b"1 0 0 rg 0 0 1 1 re f 0 1 0 rg 0 0 1 1 re f", lopdf::Dictionary::new());
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.removed, 1, "only the red fill goes: {stats:?}");
        let t = page_text(&doc, page);
        // The red path is still constructed — it just paints nothing now.
        assert!(t.contains("1 0 0 rg\n0 0 1 1 re\nn"), "red fill became a no-op: {t}");
        assert!(t.contains("0 1 0 rg\n0 0 1 1 re\nf"), "the green one is untouched: {t}");
    }

    #[test]
    fn clearing_a_fill_keeps_the_stroke_and_the_clip() {
        let mut o = opts("modify");
        o.pairs = vec![ColorPair { from: "#ff0000".into(), to: String::new() }];
        // `B` fills red and strokes blue; only the fill was named.
        let (mut doc, page) = doc_with(b"1 0 0 rg 0 0 1 RG 0 0 1 1 re B", lopdf::Dictionary::new());
        process(&mut doc, &[0], &o).unwrap();
        let t = page_text(&doc, page);
        assert!(t.trim_end().ends_with(" S") || t.trim_end().ends_with("\nS"), "fill dropped, stroke kept: {t}");

        // A path that clips as well as fills keeps its clip: `W f` -> `W n`.
        let (mut doc, page) = doc_with(b"1 0 0 rg 0 0 1 1 re W f", lopdf::Dictionary::new());
        process(&mut doc, &[0], &o).unwrap();
        let t = page_text(&doc, page);
        assert!(t.contains("W\nn"), "the clip survives the fill going: {t}");
    }

    #[test]
    fn clearing_a_colour_makes_text_in_it_invisible() {
        let mut o = opts("modify");
        o.pairs = vec![ColorPair { from: "#ff0000".into(), to: String::new() }];
        let (mut doc, page) = doc_with(b"BT 1 0 0 rg /F1 12 Tf (gone) Tj 0 0 1 rg (kept) Tj ET", lopdf::Dictionary::new());
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.removed, 1);
        let t = page_text(&doc, page);
        let hidden = t.find("3 Tr").expect("render mode 3 before the red run");
        let gone = t.find("(gone)").expect("the run is still there");
        assert!(hidden < gone, "made invisible before it draws: {t}");
        // and put back for the run that kept its colour
        let restored = t.rfind("0 Tr").expect("render mode restored");
        let kept = t.find("(kept)").expect("second run");
        assert!(restored < kept, "the blue run draws normally: {t}");
    }

    #[test]
    fn a_stroke_only_clear_leaves_fills_alone() {
        let mut o = opts("modify");
        o.pairs = vec![ColorPair { from: "#0000ff".into(), to: String::new() }];
        let (mut doc, page) = doc_with(b"1 0 0 rg 0 0 1 RG 0 0 1 1 re B", lopdf::Dictionary::new());
        process(&mut doc, &[0], &o).unwrap();
        let t = page_text(&doc, page);
        assert!(t.trim_end().ends_with("\nf"), "stroke dropped, fill kept: {t}");
    }

    #[test]
    fn a_cleared_colour_survives_q_and_Q() {
        let mut o = opts("modify");
        o.pairs = vec![ColorPair { from: "#ff0000".into(), to: String::new() }];
        // Red is cleared inside the q…Q; the fill after Q is the outer black one
        // and must still paint.
        let (mut doc, page) = doc_with(b"0 g q 1 0 0 rg 0 0 1 1 re f Q 0 0 1 1 re f", lopdf::Dictionary::new());
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.removed, 1, "only the one inside the q/Q: {stats:?}");
        let t = page_text(&doc, page);
        assert!(t.trim_end().ends_with("\nf"), "the fill after Q still paints: {t}");
    }

    /// The exact JSON the dialog sends for "replace this colour with nothing".
    ///
    /// The wire format is the seam this feature is most likely to lose a field
    /// at: the options are built in TypeScript, shipped through Tauri's JSON,
    /// and only then become `ColorOptions`. A field that fails to arrive does
    /// not error — it takes its `serde(default)`, and the pass quietly does
    /// nothing.
    #[test]
    fn the_dialogs_wire_format_round_trips() {
        // `r##` because the JSON itself contains `#`.
        let json = r##"{"mode":"modify","pairs":[{"from":"#000000","to":""}],"tolerance":0.05,"processImages":false}"##;
        let o: ColorOptions = serde_json::from_str(json).expect("deserialises");
        assert_eq!(o.pairs.len(), 1);
        assert_eq!(o.pairs[0].from, "#000000");
        assert_eq!(o.pairs[0].to, "");
        let (mut doc, page) = doc_with(b"0 0 0 rg 0 0 1 1 re f", lopdf::Dictionary::new());
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.removed, 1, "the black fill goes: {stats:?}");
        assert!(page_text(&doc, page).contains("re\nn"));
    }

    /// A translucent block: `/GS0 gs` sets the alpha, then the colour is an
    /// ordinary `rg`. The alpha lives in the graphics state and has nothing to
    /// do with the colour operator, so matching must be unaffected by it.
    #[test]
    fn a_translucent_fill_is_matched_like_any_other() {
        let mut doc0 = Document::with_version("1.7");
        let gs = doc0.add_object(Object::Dictionary(dictionary! {
            "Type" => "ExtGState",
            "ca" => Object::Real(0.5),
            "CA" => Object::Real(0.5),
        }));
        let res = dictionary! { "ExtGState" => Object::Dictionary(dictionary! { "GS0" => Object::Reference(gs) }) };
        let (mut doc, page) = finish(doc0, b"q /GS0 gs 1 0 0 rg 0 0 100 100 re f Q", res);
        let mut o = opts("modify");
        o.pairs = vec![ColorPair { from: "#ff0000".into(), to: String::new() }];
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.removed, 1, "the translucent block goes: {stats:?}");
        assert!(page_text(&doc, page).contains("re\nn"));
    }

    /// The same block inside a transparency-group Form XObject — how most
    /// authoring tools actually write one.
    #[test]
    fn a_translucent_block_inside_a_transparency_group_is_reached() {
        let mut doc0 = Document::with_version("1.7");
        let gs = doc0.add_object(Object::Dictionary(dictionary! { "Type" => "ExtGState", "ca" => Object::Real(0.4) }));
        let form = doc0.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Form",
                "BBox" => vec![0.into(), 0.into(), 100.into(), 100.into()],
                "Group" => Object::Dictionary(dictionary! { "S" => "Transparency", "CS" => "DeviceRGB", "I" => true }),
                "Resources" => Object::Dictionary(dictionary! {
                    "ExtGState" => Object::Dictionary(dictionary! { "GS0" => Object::Reference(gs) })
                }),
            },
            b"/GS0 gs 1 0 0 rg 0 0 100 100 re f".to_vec(),
        )));
        let res = dictionary! { "XObject" => Object::Dictionary(dictionary! { "Fm0" => Object::Reference(form) }) };
        let (mut doc, _p) = finish(doc0, b"q /Fm0 Do Q", res);
        let mut o = opts("modify");
        o.pairs = vec![ColorPair { from: "#ff0000".into(), to: String::new() }];
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.removed, 1, "reached inside the group: {stats:?}");
        let Ok(Object::Stream(s2)) = doc.get_object(form) else { panic!("form") };
        let t = String::from_utf8_lossy(&s2.get_plain_content().unwrap()).into_owned();
        assert!(t.contains("re\nn"), "the fill inside the form became a no-op: {t}");
    }

    // ---- colour spaces -----------------------------------------------------

    fn separation_res(doc: &mut Document) -> lopdf::Dictionary {
        // /Sep: one ink, tint 0..1 → DeviceRGB, 1 being pure red.
        let func = doc.add_object(Object::Dictionary(dictionary! {
            "FunctionType" => 2i64,
            "Domain" => vec![0.into(), 1.into()],
            "C0" => vec![Object::Real(1.0), Object::Real(1.0), Object::Real(1.0)],
            "C1" => vec![Object::Real(1.0), Object::Real(0.0), Object::Real(0.0)],
            "N" => 1i64,
        }));
        let cs = doc.add_object(Object::Array(vec![
            Object::Name(b"Separation".to_vec()),
            Object::Name(b"Spot".to_vec()),
            Object::Name(b"DeviceRGB".to_vec()),
            Object::Reference(func),
        ]));
        dictionary! { "ColorSpace" => Object::Dictionary(dictionary! { "CS0" => Object::Reference(cs) }) }
    }

    #[test]
    fn separation_tint_is_resolved_through_its_function() {
        let mut doc0 = Document::with_version("1.7");
        let res = separation_res(&mut doc0);
        let (mut doc, page) = finish(doc0, b"/CS0 cs 1 scn 0 0 1 1 re f", res);
        process(&mut doc, &[0], &opts("grayscale")).unwrap();
        let t = page_text(&doc, page);
        let c = first_rg(&t);
        assert!((c[0] - 0.299).abs() < 1e-3, "full tint is red, greyed to 0.299: {c:?} in {t}");
    }

    #[test]
    fn an_unreadable_colour_space_keeps_its_operator_and_its_space() {
        // /CS0 is a DeviceN with two inks — deliberately outside what `Func`
        // evaluates — so its `scn` must survive untouched.
        let mut doc0 = Document::with_version("1.7");
        let cs = doc0.add_object(Object::Array(vec![
            Object::Name(b"DeviceN".to_vec()),
            Object::Array(vec![Object::Name(b"A".to_vec()), Object::Name(b"B".to_vec())]),
            Object::Name(b"DeviceRGB".to_vec()),
            Object::Null,
        ]));
        let res = dictionary! { "ColorSpace" => Object::Dictionary(dictionary! { "CS0" => Object::Reference(cs) }) };
        let (mut doc, page) = finish(doc0, b"1 0 0 rg /CS0 cs 0.4 0.6 scn 0 0 1 1 re f", res);
        process(&mut doc, &[0], &opts("grayscale")).unwrap();
        let t = page_text(&doc, page);
        assert!(t.contains("0.4 0.6 scn"), "the unreadable colour is left alone: {t}");
        assert!(t.contains("/CS0 cs"), "and its colour space is still selected: {t}");
    }

    #[test]
    fn a_rewritten_colour_before_an_untouched_one_re_asserts_the_space() {
        // `/CS0 cs 1 scn` is resolvable and becomes `rg`, which leaves DeviceRGB
        // in force. The pattern `scn` after it is not rewritten, so `/CS0 cs`
        // has to be put back or it would read against the wrong space.
        let mut doc0 = Document::with_version("1.7");
        let mut res = separation_res(&mut doc0);
        res.set("Pattern", Object::Dictionary(dictionary! { "P0" => Object::Null }));
        let (mut doc, page) = finish(doc0, b"/CS0 cs 1 scn 0.5 scn /P0 scn", res);
        process(&mut doc, &[0], &opts("grayscale")).unwrap();
        let t = page_text(&doc, page);
        let restored = t.rfind("/CS0 cs").expect("re-asserted space");
        let pattern = t.rfind("/P0 scn").expect("pattern colour");
        assert!(restored < pattern, "the space is restored before the pattern: {t}");
        assert_eq!(t.matches("/CS0 cs").count(), 2, "once at the top, once restored: {t}");
    }

    // ---- forms and sharing -------------------------------------------------

    #[test]
    fn forms_are_processed_once_however_often_they_are_drawn() {
        let mut doc0 = Document::with_version("1.7");
        let form = doc0.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Form",
                "BBox" => vec![0.into(), 0.into(), 10.into(), 10.into()],
            },
            b"0.5 g 0 0 1 1 re f".to_vec(),
        )));
        let res = dictionary! { "XObject" => Object::Dictionary(dictionary! { "Fm0" => Object::Reference(form) }) };
        // drawn three times, and on two pages, to prove the transform does not compound
        let (mut doc, page) = finish(doc0, b"/Fm0 Do /Fm0 Do /Fm0 Do", res);
        let mut o = opts("luminosity");
        o.amount = 0.2;
        process(&mut doc, &[0], &o).unwrap();
        let Ok(Object::Stream(s)) = doc.get_object(form) else { panic!("form") };
        let t = String::from_utf8_lossy(&s.get_plain_content().unwrap()).into_owned();
        let c = first_rg(&t);
        assert!((c[0] - 0.7).abs() < 1e-3, "0.5 lifted by 0.2 once, not three times: {c:?}");
        assert!(page_text(&doc, page).contains("/Fm0 Do"), "the page still draws it");
    }

    #[test]
    fn a_form_without_resources_inherits_the_page_s() {
        let mut doc0 = Document::with_version("1.7");
        let form = doc0.add_object(Object::Stream(Stream::new(
            dictionary! { "Type" => "XObject", "Subtype" => "Form", "BBox" => vec![0.into(), 0.into(), 10.into(), 10.into()] },
            b"/CS0 cs 1 scn 0 0 1 1 re f".to_vec(),
        )));
        let mut res = separation_res(&mut doc0);
        res.set("XObject", Object::Dictionary(dictionary! { "Fm0" => Object::Reference(form) }));
        let (mut doc, _page) = finish(doc0, b"/Fm0 Do", res);
        process(&mut doc, &[0], &opts("grayscale")).unwrap();
        let Ok(Object::Stream(s)) = doc.get_object(form) else { panic!("form") };
        let t = String::from_utf8_lossy(&s.get_plain_content().unwrap()).into_owned();
        assert!((first_rg(&t)[0] - 0.299).abs() < 1e-3, "the page's /CS0 reached inside the form: {t}");
    }

    // ---- shadings ----------------------------------------------------------

    #[test]
    fn a_gradient_is_recoloured_and_declared_device_rgb() {
        let mut doc0 = Document::with_version("1.7");
        let func = doc0.add_object(Object::Dictionary(dictionary! {
            "FunctionType" => 2i64,
            "Domain" => vec![0.into(), 1.into()],
            "C0" => vec![Object::Real(0.0), Object::Real(0.0), Object::Real(0.0), Object::Real(0.0)],
            "C1" => vec![Object::Real(0.0), Object::Real(1.0), Object::Real(1.0), Object::Real(0.0)],
            "N" => 1i64,
        }));
        let sh = doc0.add_object(Object::Dictionary(dictionary! {
            "ShadingType" => 2i64,
            "ColorSpace" => Object::Name(b"DeviceCMYK".to_vec()),
            "Coords" => vec![0.into(), 0.into(), 100.into(), 0.into()],
            "Function" => Object::Reference(func),
        }));
        let res = dictionary! { "Shading" => Object::Dictionary(dictionary! { "Sh0" => Object::Reference(sh) }) };
        let (mut doc, _page) = finish(doc0, b"/Sh0 sh", res);
        process(&mut doc, &[0], &opts("grayscale")).unwrap();
        let Ok(Object::Dictionary(d)) = doc.get_object(sh) else { panic!("shading") };
        assert_eq!(d.get(b"ColorSpace").unwrap().as_name().unwrap(), b"DeviceRGB", "the space moved with the colours");
        let Ok(Object::Dictionary(f)) = doc.get_object(func) else { panic!("function") };
        // The function object itself is untouched — it may be shared — and the
        // shading points at an inline rewrite instead.
        assert_eq!(f.get(b"C1").unwrap().as_array().unwrap().len(), 4, "the original function is left alone");
        let Ok(Object::Dictionary(d)) = doc.get_object(sh) else { panic!("shading") };
        let Object::Dictionary(nf) = d.get(b"Function").unwrap() else { panic!("inline function") };
        let c1: Vec<f64> = nf.get(b"C1").unwrap().as_array().unwrap().iter().map(|o| o.as_float().unwrap() as f64).collect();
        assert_eq!(c1.len(), 3, "written as RGB");
        // CMYK (0,1,1,0) is red; greyed, 0.299.
        assert!((c1[0] - 0.299).abs() < 1e-3 && (c1[0] - c1[1]).abs() < 1e-6, "{c1:?}");
    }

    // ---- images ------------------------------------------------------------

    /// A 2×1 raw RGB image: one red pixel, one white.
    fn rgb_image(doc: &mut Document) -> (ObjectId, lopdf::Dictionary) {
        let img = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => 2i64,
                "Height" => 1i64,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8i64,
            },
            vec![255, 0, 0, 255, 255, 255],
        )));
        (img, dictionary! { "XObject" => Object::Dictionary(dictionary! { "Im0" => Object::Reference(img) }) })
    }

    #[test]
    fn images_are_left_alone_unless_asked_for() {
        let mut doc0 = Document::with_version("1.7");
        let (img, res) = rgb_image(&mut doc0);
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        let stats = process(&mut doc, &[0], &opts("grayscale")).unwrap();
        assert_eq!(stats.images, 0);
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.content, vec![255, 0, 0, 255, 255, 255], "untouched");
    }

    #[test]
    fn process_images_greys_the_samples_and_narrows_the_colour_space() {
        let mut doc0 = Document::with_version("1.7");
        let (img, res) = rgb_image(&mut doc0);
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        let mut o = opts("grayscale");
        o.process_images = true;
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.images, 1);
        assert_eq!(stats.images_skipped, 0);
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.dict.get(b"ColorSpace").unwrap().as_name().unwrap(), b"DeviceGray");
        let data = s.get_plain_content().unwrap();
        assert_eq!(data, vec![76, 255], "0.299·255 rounds to 76, white stays white");
    }

    #[test]
    fn black_and_white_images_come_back_bitonal() {
        let mut doc0 = Document::with_version("1.7");
        let (img, res) = rgb_image(&mut doc0);
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        let mut o = opts("blackAndWhite");
        o.process_images = true;
        process(&mut doc, &[0], &o).unwrap();
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.dict.get(b"BitsPerComponent").unwrap().as_i64().unwrap(), 1);
        // red → black (bit 0), white → white (bit 1): 0b01000000
        assert_eq!(s.get_plain_content().unwrap(), vec![0b0100_0000]);
    }

    #[test]
    fn masking_adds_an_smask_and_keeps_the_samples() {
        let mut doc0 = Document::with_version("1.7");
        let (img, res) = rgb_image(&mut doc0);
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        let mut o = opts("mask");
        o.mask_color = Some("#ffffff".into());
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.images, 1);
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.content, vec![255, 0, 0, 255, 255, 255], "the image data is never rewritten");
        let Ok(Object::Reference(sm)) = s.dict.get(b"SMask") else { panic!("no SMask") };
        let Ok(Object::Stream(m)) = doc.get_object(*sm) else { panic!() };
        assert_eq!(m.get_plain_content().unwrap(), vec![255, 0], "the white pixel is the transparent one");
    }

    #[test]
    fn masking_leaves_vectors_alone() {
        let mut o = opts("mask");
        o.mask_color = Some("#ffffff".into());
        let (mut doc, page) = doc_with(b"1 1 1 rg 0 0 1 1 re f", lopdf::Dictionary::new());
        process(&mut doc, &[0], &o).unwrap();
        assert!(page_text(&doc, page).starts_with("1 1 1 rg"), "vector colours are not a mask's business");
    }

    #[test]
    fn an_indexed_image_is_resolved_through_its_palette() {
        let mut doc0 = Document::with_version("1.7");
        let cs = Object::Array(vec![
            Object::Name(b"Indexed".to_vec()),
            Object::Name(b"DeviceRGB".to_vec()),
            Object::Integer(1),
            Object::String(vec![255, 0, 0, 0, 0, 255], lopdf::StringFormat::Literal),
        ]);
        let img = doc0.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 2i64, "Height" => 1i64,
                "ColorSpace" => cs,
                "BitsPerComponent" => 8i64,
            },
            vec![0, 1],
        )));
        let res = dictionary! { "XObject" => Object::Dictionary(dictionary! { "Im0" => Object::Reference(img) }) };
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        let mut o = opts("grayscale");
        o.process_images = true;
        process(&mut doc, &[0], &o).unwrap();
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        // red → 76, blue → 0.114·255 ≈ 29
        assert_eq!(s.get_plain_content().unwrap(), vec![76, 29]);
    }

    #[test]
    fn an_undecodable_image_is_counted_not_mangled() {
        let mut doc0 = Document::with_version("1.7");
        let img = doc0.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 2i64, "Height" => 1i64,
                "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8i64,
                "Filter" => "JPXDecode",
            },
            vec![1, 2, 3, 4],
        )));
        let res = dictionary! { "XObject" => Object::Dictionary(dictionary! { "Im0" => Object::Reference(img) }) };
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        let mut o = opts("grayscale");
        o.process_images = true;
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.images, 0);
        assert_eq!(stats.images_skipped, 1);
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.content, vec![1, 2, 3, 4], "not touched");
    }

    #[test]
    fn a_stencil_mask_is_not_an_image_to_process() {
        let mut doc0 = Document::with_version("1.7");
        let img = doc0.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 8i64, "Height" => 1i64,
                "ImageMask" => true, "BitsPerComponent" => 1i64,
            },
            vec![0b1010_1010],
        )));
        let res = dictionary! { "XObject" => Object::Dictionary(dictionary! { "Im0" => Object::Reference(img) }) };
        let (mut doc, _p) = finish(doc0, b"1 0 0 rg /Im0 Do", res);
        let mut o = opts("grayscale");
        o.process_images = true;
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.images_skipped, 0, "a stencil is painted in the fill colour, which was already handled");
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.content, vec![0b1010_1010]);
    }

    #[test]
    fn a_filter_chain_is_unwrapped_before_the_image_codec() {
        // `[/FlateDecode /DCTDecode]` — a JPEG that was Flate-wrapped on the way
        // in. Every raster on the sample drawing set is written this way, and
        // reading `/Filter` as a single name meant handing compressed bytes to a
        // JPEG decoder and calling the failure "an encoding we cannot read".
        use image::ImageEncoder;
        let mut jpeg: Vec<u8> = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 95)
            .write_image(&[255u8, 0, 0, 255, 255, 255], 2, 1, image::ExtendedColorType::Rgb8)
            .unwrap();
        let mut packed = Vec::new();
        {
            use std::io::Write;
            let mut enc = flate2::write::ZlibEncoder::new(&mut packed, flate2::Compression::default());
            enc.write_all(&jpeg).unwrap();
            enc.finish().unwrap();
        }
        let mut doc0 = Document::with_version("1.7");
        let img = doc0.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 2i64, "Height" => 1i64,
                "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8i64,
                "Filter" => vec![Object::Name(b"FlateDecode".to_vec()), Object::Name(b"DCTDecode".to_vec())],
            },
            packed,
        )));
        let res = dictionary! { "XObject" => Object::Dictionary(dictionary! { "Im0" => Object::Reference(img) }) };
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        let mut o = opts("grayscale");
        o.process_images = true;
        let stats = process(&mut doc, &[0], &o).unwrap();
        assert_eq!(stats.images_skipped, 0, "the chain unwrapped");
        assert_eq!(stats.images, 1);
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.dict.get(b"ColorSpace").unwrap().as_name().unwrap(), b"DeviceGray");
        assert_eq!(s.dict.get(b"Filter").unwrap().as_name().unwrap(), b"DCTDecode", "a JPEG source stays a JPEG");
        let img2 = image::load_from_memory_with_format(&s.content, image::ImageFormat::Jpeg).unwrap().to_luma8();
        // JPEG is lossy, so the greys are near rather than exact.
        assert!((img2.get_pixel(0, 0)[0] as i32 - 76).abs() < 24, "red greyed: {:?}", img2.get_pixel(0, 0));
        assert!(img2.get_pixel(1, 0)[0] > 200, "white stayed white");
    }

    #[test]
    fn an_ascii85_wrapped_raster_is_read() {
        let mut doc0 = Document::with_version("1.7");
        // "z" is ASCII85's shorthand for four zero bytes; two of them plus a
        // pair of encoded groups give six samples.
        let img = doc0.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image",
                "Width" => 2i64, "Height" => 1i64,
                "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8i64,
                "Filter" => vec![Object::Name(b"ASCII85Decode".to_vec())],
            },
            ascii85(&[255, 0, 0, 255, 255, 255]),
        )));
        let res = dictionary! { "XObject" => Object::Dictionary(dictionary! { "Im0" => Object::Reference(img) }) };
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        let mut o = opts("grayscale");
        o.process_images = true;
        assert_eq!(process(&mut doc, &[0], &o).unwrap().images, 1);
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.get_plain_content().unwrap(), vec![76, 255]);
    }

    /// Minimal ASCII85 encoder, for the test above only.
    fn ascii85(data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        for chunk in data.chunks(4) {
            let mut buf = [0u8; 4];
            buf[..chunk.len()].copy_from_slice(chunk);
            let n = u32::from_be_bytes(buf);
            let mut digits = [0u8; 5];
            let mut v = n;
            for i in (0..5).rev() {
                digits[i] = (v % 85) as u8 + b'!';
                v /= 85;
            }
            out.extend_from_slice(&digits[..chunk.len() + 1]);
        }
        out.extend_from_slice(b"~>");
        out
    }

    // ---- inline images -----------------------------------------------------

    #[test]
    fn an_inline_image_survives_a_rewrite() {
        // The failure this guards against is not colour at all: lopdf decodes
        // `BI … ID … EI` into a `Stream` operand and its writer emits that as an
        // indirect object, so any rewrite of the page used to corrupt it.
        let content = b"q 1 0 0 rg\nBI /W 2 /H 1 /CS /RGB /BPC 8 ID \xff\x00\x00\xff\xff\xff\nEI\nQ".to_vec();
        let (mut doc, page) = doc_with(&content, lopdf::Dictionary::new());
        let mut o = opts("grayscale");
        o.process_images = true;
        process(&mut doc, &[0], &o).unwrap();
        let raw = doc.get_page_content(page).unwrap();
        let t = String::from_utf8_lossy(&raw).into_owned();
        assert!(t.contains("BI "), "still an inline image: {t}");
        assert!(t.contains("\nID "), "{t}");
        assert!(t.contains("EI"), "{t}");
        assert!(!t.contains("endstream"), "not written as an indirect object: {t}");
        // and it re-parses, which is the whole point
        let ops = lopdf::content::Content::decode(&raw).expect("re-parses").operations;
        let bi = ops.iter().find(|o| o.operator == "BI").expect("the inline image");
        let Some(Object::Stream(s)) = bi.operands.first() else { panic!() };
        assert_eq!(s.dict.get(b"CS").unwrap().as_name().unwrap(), b"DeviceGray");
        assert_eq!(s.content, vec![76, 255]);
    }

    // ---- page ranges -------------------------------------------------------

    #[test]
    fn only_the_named_pages_are_touched() {
        let mut doc = Document::with_version("1.7");
        let pages_id = doc.new_object_id();
        let mut kids = Vec::new();
        for _ in 0..3 {
            let c = doc.add_object(Object::Stream(Stream::new(dictionary! {}, b"1 0 0 rg 0 0 1 1 re f".to_vec())));
            kids.push(Object::Reference(doc.add_object(Object::Dictionary(dictionary! {
                "Type" => "Page",
                "Parent" => Object::Reference(pages_id),
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Contents" => Object::Reference(c),
            }))));
        }
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => 3i64 }),
        );
        let catalog = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
        doc.trailer.set("Root", Object::Reference(catalog));

        process(&mut doc, &[1], &opts("grayscale")).unwrap();
        let ids: Vec<ObjectId> = doc.get_pages().values().copied().collect();
        assert!(page_text(&doc, ids[0]).starts_with("1 0 0 rg"), "page 1 untouched");
        assert!(page_text(&doc, ids[1]).starts_with("0.299"), "page 2 processed");
        assert!(page_text(&doc, ids[2]).starts_with("1 0 0 rg"), "page 3 untouched");
    }

    #[test]
    fn an_out_of_range_page_is_an_error_not_a_silent_no_op() {
        let (mut doc, _p) = doc_with(b"1 0 0 rg", lopdf::Dictionary::new());
        assert!(process(&mut doc, &[7], &opts("grayscale")).is_err());
    }

    // ---- the real files ----------------------------------------------------

    /// A drawing off the sample set, greyscaled end to end: it must still parse,
    /// no longer paint in colour, and — the part that only a real file exercises
    /// — its rasters must actually have been read. Every image on this sheet is
    /// a `[/FlateDecode /DCTDecode]` chain, so `images_skipped` here is the
    /// regression test for reading `/Filter` as a single name.
    #[test]
    fn a_real_drawing_greyscales_and_still_parses() {
        let Ok(path) = std::env::var("FOENIX_SAMPLE_PDF") else { return };
        let Ok(bytes) = std::fs::read(&path) else { return };
        let mut doc = Document::load_mem(&bytes).expect("parses");
        let mut o = opts("grayscale");
        o.process_images = true;
        let stats = process(&mut doc, &[0], &o).expect("processed");
        assert!(stats.colors > 100, "a whole sheet's worth of colour: {stats:?}");
        assert!(stats.images > 0, "the sheet's rasters were read: {stats:?}");
        assert_eq!(stats.images_skipped, 0, "and none were given up on: {stats:?}");

        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        let doc = Document::load_mem(&out).expect("re-parses");
        let page = *doc.get_pages().values().next().unwrap();
        let text = page_text(&doc, page);
        assert!(text.contains(" rg") || text.contains(" g"), "still paints something");
        // Every `rg` it does write must be neutral.
        for (i, _) in text.match_indices(" rg") {
            let nums: Vec<f64> = text[..i].split_whitespace().rev().take(3).filter_map(|t| t.parse().ok()).collect();
            if nums.len() == 3 {
                assert!((nums[0] - nums[1]).abs() < 1e-3 && (nums[1] - nums[2]).abs() < 1e-3, "colour left on the page: {nums:?}");
            }
        }
    }

    // ---- experimental Modify Colors ----------------------------------------
    //
    // The whole difference from plain Modify Colors is that the substitution
    // reaches the pixels. These tests pin both halves of that: that it does, and
    // that the plain mode still does not.

    /// A substitution list, ready to hand to `process`.
    fn subst(mode: &str, from: &str, to: &str) -> ColorOptions {
        let mut o = opts(mode);
        o.pairs = vec![ColorPair { from: from.into(), to: to.into() }];
        o.process_images = true;
        o
    }

    #[test]
    fn plain_modify_still_leaves_images_alone() {
        let mut doc0 = Document::with_version("1.7");
        let (img, res) = rgb_image(&mut doc0);
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        // Ticked on deliberately: `modify` refuses images whatever the flag says,
        // and that refusal is the contract the mode's name rests on.
        let stats = process(&mut doc, &[0], &subst("modify", "#ff0000", "#0000ff")).unwrap();
        assert_eq!(stats.images, 0);
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.content, vec![255, 0, 0, 255, 255, 255], "untouched");
    }

    #[test]
    fn experimental_modify_recolours_the_vectors_and_the_pixels() {
        let mut doc0 = Document::with_version("1.7");
        let (img, res) = rgb_image(&mut doc0);
        let (mut doc, page) = finish(doc0, b"1 0 0 rg 0 0 1 1 re f /Im0 Do", res);
        let stats = process(&mut doc, &[0], &subst("modifyImages", "#ff0000", "#0000ff")).unwrap();
        assert_eq!(stats.images, 1);
        assert!(stats.colors >= 1, "the vector half still ran: {stats:?}");
        assert!(page_text(&doc, page).starts_with("0 0 1 rg"), "{}", page_text(&doc, page));
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.dict.get(b"ColorSpace").unwrap().as_name().unwrap(), b"DeviceRGB", "not narrowed to grey");
        assert_eq!(s.get_plain_content().unwrap(), vec![0, 0, 255, 255, 255, 255], "the red pixel moved, the white one did not");
    }

    #[test]
    fn experimental_modify_leaves_images_alone_when_images_is_unticked() {
        let mut doc0 = Document::with_version("1.7");
        let (img, res) = rgb_image(&mut doc0);
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        let mut o = subst("modifyImages", "#ff0000", "#0000ff");
        o.process_images = false;
        assert_eq!(process(&mut doc, &[0], &o).unwrap().images, 0);
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.content, vec![255, 0, 0, 255, 255, 255]);
    }

    /// "No colour" on a raster: there is no alpha in a colour space, so it
    /// becomes an /SMask beside the samples — the same answer Mask Images gives.
    #[test]
    fn experimental_modify_clears_pixels_into_an_smask() {
        let mut doc0 = Document::with_version("1.7");
        let (img, res) = rgb_image(&mut doc0);
        let (mut doc, page) = finish(doc0, b"1 1 1 rg 0 0 1 1 re f /Im0 Do", res);
        let stats = process(&mut doc, &[0], &subst("modifyImages", "#ffffff", "")).unwrap();
        assert_eq!(stats.images, 1);
        assert!(stats.removed >= 1, "the vector fill in that colour stopped painting: {stats:?}");
        assert!(!page_text(&doc, page).contains(" re f"), "{}", page_text(&doc, page));
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert_eq!(s.get_plain_content().unwrap(), vec![255, 0, 0, 255, 255, 255], "no colour moved — only alpha was added");
        let Ok(Object::Reference(sm)) = s.dict.get(b"SMask") else { panic!("no SMask") };
        let Ok(Object::Stream(m)) = doc.get_object(*sm) else { panic!() };
        assert_eq!(m.get_plain_content().unwrap(), vec![255, 0], "the white pixel is the transparent one");
    }

    #[test]
    fn a_substitution_that_matches_no_pixel_adds_no_smask() {
        let mut doc0 = Document::with_version("1.7");
        let (img, res) = rgb_image(&mut doc0);
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);
        process(&mut doc, &[0], &subst("modifyImages", "#00ff00", "")).unwrap();
        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        assert!(s.dict.get(b"SMask").is_err(), "an all-opaque soft mask is a megabyte of nothing");
    }

    // ---- the image palette --------------------------------------------------

    /// An 8×1 raw RGB strip: five white, then three near-identical reds — the
    /// shape a JPEG makes of one ink.
    fn noisy_image(doc: &mut Document) -> lopdf::Dictionary {
        let mut px: Vec<u8> = Vec::new();
        for _ in 0..5 {
            px.extend_from_slice(&[255, 255, 255]);
        }
        px.extend_from_slice(&[200, 0, 0]);
        px.extend_from_slice(&[200, 0, 0]);
        px.extend_from_slice(&[208, 0, 0]);
        let img = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => 8i64,
                "Height" => 1i64,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8i64,
            },
            px,
        )));
        dictionary! { "XObject" => Object::Dictionary(dictionary! { "Im0" => Object::Reference(img) }) }
    }

    #[test]
    fn the_image_palette_is_only_measured_when_asked_for() {
        let mut doc0 = Document::with_version("1.7");
        let res = noisy_image(&mut doc0);
        let (doc, _p) = finish(doc0, b"/Im0 Do", res);
        let inv = inventory(&doc, 0, 200, false).unwrap();
        assert_eq!(inv.images, 1, "the count is always there");
        assert!(inv.image_colors.is_empty(), "decoding costs seconds on a real sheet — nobody pays it unasked");
    }

    /// The point of clustering: a colour smeared across neighbouring values by
    /// compression comes back as one entry, at the centre of the cluster, so the
    /// `from` box holds the value most likely to catch the whole line.
    #[test]
    fn the_image_palette_reports_one_entry_per_ink() {
        let mut doc0 = Document::with_version("1.7");
        let res = noisy_image(&mut doc0);
        let (doc, _p) = finish(doc0, b"/Im0 Do", res);
        let inv = inventory(&doc, 0, 200, true).unwrap();
        let got: Vec<&str> = inv.image_colors.iter().map(|c| c.color.as_str()).collect();
        assert_eq!(got, vec!["#ffffff", "#c80000"], "{:?}", inv.image_colors);
        assert!(inv.image_colors.iter().all(|c| c.usage == "image"), "named apart from the vector list");
        // Weighted by pixels covered, not by how many buckets the noise made.
        assert_eq!(inv.image_colors[0].count, 5);
        assert_eq!(inv.image_colors[1].count, 3);
    }

    /// The round trip the mode exists for, on a real sheet: measure a colour
    /// that is only inside a scan, then replace it and find it gone. Neither
    /// half means much alone — a palette nothing can act on is a list, and a
    /// substitution with nothing to name is a colour wheel.
    #[test]
    fn a_real_drawing_can_have_a_colour_inside_its_scan_replaced() {
        let Ok(path) = std::env::var("FOENIX_SAMPLE_PDF") else { return };
        let Ok(bytes) = std::fs::read(&path) else { return };
        let doc = Document::load_mem(&bytes).expect("parses");
        let inv = inventory(&doc, 1, 200, true).expect("read");
        assert!(inv.images > 0, "page 2 of the sample is a scan");
        // The sheet's orange highlight: nowhere in the vector list, because it
        // is painted in pixels — which is the whole complaint this mode answers.
        let ink = inv
            .image_colors
            .iter()
            .find(|c| c.color == "#f57b00")
            .unwrap_or_else(|| panic!("the highlight was not measured: {:?}", inv.image_colors));
        assert!(!inv.colors.iter().any(|c| c.color == ink.color), "and it is not a vector colour");

        let mut doc = Document::load_mem(&bytes).unwrap();
        let mut o = subst("modifyImages", &ink.color, "#0000ff");
        o.tolerance = 0.12;
        let stats = process(&mut doc, &[1], &o).expect("processed");
        assert!(stats.images > 0, "the rasters were rewritten: {stats:?}");

        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        let after = inventory(&Document::load_mem(&out).expect("re-parses"), 1, 200, true).expect("read back");
        assert!(
            !after.image_colors.iter().any(|c| c.color == ink.color),
            "the orange is still in the scan: {:?}",
            after.image_colors
        );
        assert!(
            after.image_colors.iter().any(|c| c.color.starts_with("#0000") || c.color.starts_with("#0102")),
            "and the blue that replaced it is: {:?}",
            after.image_colors
        );
    }

    #[test]
    fn a_stencil_mask_contributes_no_image_colours() {
        let mut doc0 = Document::with_version("1.7");
        let img = doc0.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => 8i64,
                "Height" => 1i64,
                "ImageMask" => true,
                "BitsPerComponent" => 1i64,
            },
            vec![0b1010_1010],
        )));
        let res = dictionary! { "XObject" => Object::Dictionary(dictionary! { "Im0" => Object::Reference(img) }) };
        let (doc, _p) = finish(doc0, b"1 0 0 rg /Im0 Do", res);
        let inv = inventory(&doc, 0, 200, true).unwrap();
        assert!(inv.image_colors.is_empty(), "its samples are a shape; its colour is the fill, already in the vector list");
        assert!(inv.colors.iter().any(|c| c.color == "#ff0000"), "{:?}", inv.colors);
    }

    #[test]
    fn ccitt_group4_scan_is_decoded_and_recoloured() {
        use fax::{encoder::Encoder, Color, VecWriter};

        // Encode a 16x4 1-bit scan: left half black ink, right half white paper.
        let mut enc = Encoder::new(VecWriter::new());
        for _ in 0..4 {
            let line = (0..8).map(|_| Color::Black).chain((0..8).map(|_| Color::White));
            enc.encode_line(line, 16).unwrap();
        }
        let g4_bytes = enc.finish().unwrap().finish();

        let mut doc0 = Document::with_version("1.7");
        let img = doc0.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => 16i64,
                "Height" => 4i64,
                "ColorSpace" => "DeviceGray",
                "BitsPerComponent" => 1i64,
                "Filter" => "CCITTFaxDecode",
                "DecodeParms" => Object::Dictionary(dictionary! {
                    "K" => -1i64,
                    "Columns" => 16i64,
                    "Rows" => 4i64,
                }),
            },
            g4_bytes,
        )));
        let res = dictionary! { "XObject" => Object::Dictionary(dictionary! { "Im0" => Object::Reference(img) }) };
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);

        let mut o = opts("colorize");
        o.from_color = Some("#0000ff".into());
        o.to_color = Some("#ffffff".into());
        o.process_images = true;
        let stats = process(&mut doc, &[0], &o).expect("colorize ccitt g4");
        assert_eq!(stats.images, 1, "CCITT G4 scan must be decoded & recoloured: {stats:?}");
        assert_eq!(stats.images_skipped, 0, "no skipped images: {stats:?}");

        let Ok(Object::Stream(s)) = doc.get_object(img) else { panic!() };
        let px = s.get_plain_content().expect("plain rgb");
        assert_eq!(px.len(), 16 * 4 * 3);
        // Pixel (0,0) was black ink -> colorized to pure blue (0, 0, 255)
        assert_eq!(&px[0..3], &[0, 0, 255], "black ink becomes blue");
        // Pixel (15,0) was white paper -> stays white (255, 255, 255)
        assert_eq!(&px[15 * 3..16 * 3], &[255, 255, 255], "white paper stays white");
    }

    #[test]
    fn cmyk_jpeg_without_app14_is_decoded_and_greyscaled() {
        // Minimal valid 8x8 4-component baseline JPEG with NO Adobe APP14 marker:
        // C=0 (255 Adobe-inverted = no cyan), M=0, Y=0, K=255 (0 Adobe-inverted = black) -> pure cyan if C=0,M=255,Y=255,K=255.
        // Build a valid 1-MCU 4-component baseline JPEG directly (4 identical 8x8 blocks, all-zero AC).
        let mut jpg: Vec<u8> = Vec::new();
        jpg.extend_from_slice(&[0xFF, 0xD8]); // SOI
        // DQT table 0: all 1s
        jpg.extend_from_slice(&[0xFF, 0xDB, 0x00, 0x43, 0x00]);
        jpg.extend_from_slice(&[1u8; 64]);
        // SOF0: 8-bit, 8x8, 4 components (IDs 1..=4, 1x1 sampling, QT 0)
        jpg.extend_from_slice(&[
            0xFF, 0xC0, 0x00, 0x14, 0x08, 0x00, 0x08, 0x00, 0x08, 0x04,
            0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00, 0x04, 0x11, 0x00,
        ]);
        // DHT DC table 0: 1-bit code 0 -> category 0 (DC diff = 0 -> level 128)
        jpg.extend_from_slice(&[
            0xFF, 0xC4, 0x00, 0x14, 0x00,
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00,
        ]);
        // DHT AC table 0: 1-bit code 0 -> EOB (0x00)
        jpg.extend_from_slice(&[
            0xFF, 0xC4, 0x00, 0x14, 0x10,
            0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00,
        ]);
        // SOS: 4 components, DC=0/AC=0
        jpg.extend_from_slice(&[
            0xFF, 0xDA, 0x00, 0x0E, 0x04,
            0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x04, 0x00,
            0x00, 0x3F, 0x00,
        ]);
        // Scan data: 4 blocks, each DC=cat0 (bit 0) + AC=EOB (bit 0) => 8 zero bits = 0x00!
        jpg.push(0x00);
        jpg.extend_from_slice(&[0xFF, 0xD9]); // EOI

        let mut doc0 = Document::with_version("1.7");
        let img = doc0.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => 8i64,
                "Height" => 8i64,
                "ColorSpace" => "DeviceCMYK",
                "BitsPerComponent" => 8i64,
                "Filter" => "DCTDecode",
                "Decode" => vec![1.into(), 0.into(), 1.into(), 0.into(), 1.into(), 0.into(), 1.into(), 0.into()],
            },
            jpg,
        )));
        let res = dictionary! { "XObject" => Object::Dictionary(dictionary! { "Im0" => Object::Reference(img) }) };
        let (mut doc, _p) = finish(doc0, b"/Im0 Do", res);

        let mut o = opts("grayscale");
        o.process_images = true;
        let stats = process(&mut doc, &[0], &o).expect("grayscale cmyk jpeg");
        assert_eq!(stats.images, 1, "CMYK JPEG must decode & greyscale: {stats:?}");
        assert_eq!(stats.images_skipped, 0, "no skipped images: {stats:?}");
    }
}
