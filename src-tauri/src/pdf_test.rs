//! Headless smoke tests for the PDF engine.

#[cfg(test)]
mod tests {
    use crate::model::{Markup, Pt, SavePayload};
    use crate::pdf::{
        apply_payload_and_save, extract_foenix_data_impl as extract_foenix_data,
        flatten_selection_sync as flatten_selection, insert_pages_sync as insert_pages, page_op_sync as page_op,
        PageOp,
    };
    use lopdf::{dictionary, Document, Object, Stream};
    use tauri::ipc::{InvokeResponseBody, IpcResponse, Response};

    fn bytes_of(res: Response) -> Vec<u8> {
        match res.body().expect("body") {
            InvokeResponseBody::Raw(b) => b,
            _ => panic!("expected raw response"),
        }
    }

    /// Build a minimal 2-page PDF in memory.
    fn make_pdf(pages: u32) -> Vec<u8> {
        let mut doc = Document::with_version("1.4");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        }));
        let mut kids = Vec::new();
        for _ in 0..pages {
            let content = Stream::new(dictionary! {}, b"BT /F1 12 Tf 72 720 Td (Hello) Tj ET".to_vec());
            let content_id = doc.add_object(Object::Stream(content));
            let page = dictionary! {
                "Type" => "Page",
                "Parent" => Object::Reference(pages_id),
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Resources" => Object::Dictionary(dictionary! { "Font" => Object::Dictionary(dictionary! { "F1" => Object::Reference(font_id) }) }),
                "Contents" => Object::Reference(content_id),
            };
            kids.push(Object::Reference(doc.add_object(Object::Dictionary(page))));
        }
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => kids,
                "Count" => pages as i64,
            }),
        );
        let catalog_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Catalog",
            "Pages" => Object::Reference(pages_id),
        }));
        doc.trailer.set("Root", Object::Reference(catalog_id));
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    /// Saving twice must not leave two copies of the same markup, and deleting a
    /// markup must actually remove its annotation from the file.
    ///
    /// The old save only ever *appended* to `/Annots`. Three saves put three
    /// identical `/PolyLine`s on a page, and a markup deleted between saves left
    /// its annotation in the file for good — not in the Markups List, so
    /// unselectable, and not page content, so nothing else could remove it
    /// either. the sample CAD sheet page 2 has exactly that: one markup in the XMP, three
    /// copies of it on the page.
    #[test]
    fn saving_twice_does_not_duplicate_annotations() {
        let dir = std::env::temp_dir();
        let first = dir.join("foenix-dup-1.pdf");
        let second = dir.join("foenix-dup-2.pdf");
        let payload = sample_payload();

        let doc = Document::load_mem(&make_pdf(1)).unwrap();
        apply_payload_and_save(doc, first.to_str().unwrap(), &payload, false).unwrap();
        let once = annot_count(&std::fs::read(&first).unwrap());
        assert!(once > 0, "the first save wrote annotations");

        // reopen and save again, exactly as the app does
        let doc = Document::load_mem(&std::fs::read(&first).unwrap()).unwrap();
        apply_payload_and_save(doc, second.to_str().unwrap(), &payload, false).unwrap();
        assert_eq!(annot_count(&std::fs::read(&second).unwrap()), once, "a second save must replace, not append");

        // now delete every markup and save: the annotations must go with them
        let mut empty = sample_payload();
        empty.markups.clear();
        let doc = Document::load_mem(&std::fs::read(&second).unwrap()).unwrap();
        let third = dir.join("foenix-dup-3.pdf");
        apply_payload_and_save(doc, third.to_str().unwrap(), &empty, false).unwrap();
        assert_eq!(annot_count(&std::fs::read(&third).unwrap()), 0, "a deleted markup's annotation must not survive the save");

        for p in [first, second, third] {
            let _ = std::fs::remove_file(p);
        }
    }

    /// The sample set carried the damage this bug did: the sample CAD sheet page 2 held
    /// three identical `/PolyLine`s for the one markup its XMP lists. Saving it
    /// must clean that up rather than make it four — and once a save has
    /// cleaned the sample itself, it must at least stay one per markup.
    #[test]
    fn a_real_file_s_duplicate_annotations_are_cleaned_up_on_save() {
        let Ok(path) = std::env::var("FOENIX_SAMPLE_PDF") else { return };
        let Ok(bytes) = std::fs::read(&path) else { return };
        let Ok(Some(payload)) = extract_foenix_data(None, Some(bytes.clone())) else { return };

        let out = std::env::temp_dir().join("foenix-real-dedupe.pdf");
        let doc = Document::load_mem(&bytes).unwrap();
        apply_payload_and_save(doc, out.to_str().unwrap(), &payload, false).unwrap();
        let saved = std::fs::read(&out).unwrap();
        assert_eq!(annot_count(&saved), payload.markups.len(), "one annotation per markup, no more");

        // and saving that again is stable rather than growing
        let doc = Document::load_mem(&saved).unwrap();
        let out2 = std::env::temp_dir().join("foenix-real-dedupe-2.pdf");
        apply_payload_and_save(doc, out2.to_str().unwrap(), &payload, false).unwrap();
        assert_eq!(annot_count(&std::fs::read(&out2).unwrap()), payload.markups.len(), "stable across saves");

        let _ = std::fs::remove_file(out);
        let _ = std::fs::remove_file(out2);
    }

    /// Viewing a document must not show it our annotations — pdf.js would paint
    /// them onto the canvas under the overlay that is already drawing them —
    /// while everything else on the page survives untouched.
    #[test]
    fn stripping_for_view_takes_only_our_annotations() {
        let mut doc = Document::load_mem(&make_pdf(1)).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        let link = doc.add_object(Object::Dictionary(lopdf::dictionary! {
            "Type" => "Annot", "Subtype" => "Link",
            "Rect" => vec![0.into(), 0.into(), 10.into(), 10.into()],
        }));
        if let Ok(Object::Dictionary(d)) = doc.get_object_mut(page_id) {
            d.set("Annots", vec![Object::Reference(link)]);
        }
        let out = std::env::temp_dir().join("foenix-strip.pdf");
        apply_payload_and_save(doc, out.to_str().unwrap(), &sample_payload(), false).unwrap();
        let saved = std::fs::read(&out).unwrap();
        let with_ours = annot_count(&saved);
        assert!(with_ours > 1, "the saved file has our markups and the link: {with_ours}");

        let mut doc = Document::load_mem(&saved).unwrap();
        let stripped = crate::pdf::strip_for_view(&mut doc).expect("something was ours");
        let after = Document::load_mem(&stripped).unwrap();
        let page_id = *after.get_pages().values().next().unwrap();
        let subtypes = annot_subtypes(&after, page_id);
        assert_eq!(subtypes, vec!["Link".to_string()], "only the foreign annotation is left: {subtypes:?}");

        // and the markup layer itself is untouched — it is read from the XMP
        let payload = extract_foenix_data(None, Some(stripped)).unwrap().expect("XMP survives");
        assert_eq!(payload.markups.len(), sample_payload().markups.len(), "the markups are still in the file");

        let _ = std::fs::remove_file(out);
    }

    /// A file with none of ours is passed through rather than reserialised — the
    /// difference between a free call and a 42MB round trip on every open.
    #[test]
    fn stripping_a_foreign_file_reports_no_change() {
        let mut doc = Document::load_mem(&make_pdf(2)).unwrap();
        assert!(crate::pdf::strip_for_view(&mut doc).is_none(), "nothing of ours, nothing to do");
    }

    /// An annotation this app did not write is none of its business.
    #[test]
    fn a_foreign_annotation_survives_a_save() {
        let mut doc = Document::load_mem(&make_pdf(1)).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        let link = doc.add_object(Object::Dictionary(lopdf::dictionary! {
            "Type" => "Annot",
            "Subtype" => "Link",
            "Rect" => vec![0.into(), 0.into(), 10.into(), 10.into()],
        }));
        if let Ok(Object::Dictionary(d)) = doc.get_object_mut(page_id) {
            d.set("Annots", vec![Object::Reference(link)]);
        }
        let out = std::env::temp_dir().join("foenix-foreign.pdf");
        apply_payload_and_save(doc, out.to_str().unwrap(), &sample_payload(), false).unwrap();
        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let page_id = *saved.get_pages().values().next().unwrap();
        let subtypes = annot_subtypes(&saved, page_id);
        assert!(subtypes.iter().any(|s| s == "Link"), "the link survived: {subtypes:?}");
        assert!(subtypes.len() > 1, "and our markups were written beside it: {subtypes:?}");
        let _ = std::fs::remove_file(out);
    }

    fn annot_subtypes(doc: &Document, page_id: lopdf::ObjectId) -> Vec<String> {
        let Ok(d) = doc.get_dictionary(page_id) else { return vec![] };
        let arr = match d.get(b"Annots") {
            Ok(Object::Array(a)) => a.clone(),
            Ok(Object::Reference(id)) => match doc.get_object(*id) {
                Ok(Object::Array(a)) => a.clone(),
                _ => vec![],
            },
            _ => vec![],
        };
        arr.iter()
            .filter_map(|o| match o {
                Object::Reference(id) => doc.get_object(*id).ok()?.as_dict().ok(),
                Object::Dictionary(x) => Some(x),
                _ => None,
            })
            .filter_map(|d| d.get(b"Subtype").ok()?.as_name().ok())
            .map(|n| String::from_utf8_lossy(n).into_owned())
            .collect()
    }

    fn annot_count(bytes: &[u8]) -> usize {
        let doc = Document::load_mem(bytes).unwrap();
        doc.get_pages().values().map(|id| annot_subtypes(&doc, *id).len()).sum()
    }

    fn sample_payload() -> SavePayload {
        let markups = vec![
            Markup {
                id: "m1".into(),
                kind: "line".into(),
                page: 0,
                points: vec![Pt { x: 50.0, y: 50.0 }, Pt { x: 200.0, y: 120.0 }],
                author: "Tester".into(),
                arrow_end: true,
                line_start: Some("diamond".into()),
                line_end: Some("slash".into()),
                ..Default::default()
            },
            Markup {
                id: "m2".into(),
                kind: "cloud".into(),
                page: 0,
                points: vec![Pt { x: 100.0, y: 100.0 }, Pt { x: 300.0, y: 100.0 }, Pt { x: 300.0, y: 250.0 }, Pt { x: 100.0, y: 250.0 }],
                subject: "Revision A".into(),
                ..Default::default()
            },
            Markup {
                id: "m3".into(),
                kind: "textbox".into(),
                page: 1,
                points: vec![Pt { x: 72.0, y: 500.0 }],
                text: Some("Hello world\nSecond line".into()),
                width: Some(160.0),
                height: Some(50.0),
                ..Default::default()
            },
            Markup {
                id: "m4".into(),
                kind: "measure-area".into(),
                page: 1,
                points: vec![Pt { x: 10.0, y: 10.0 }, Pt { x: 100.0, y: 10.0 }, Pt { x: 100.0, y: 100.0 }],
                label: "A-001".into(),
                ..Default::default()
            },
        ];
        SavePayload {
            markups,
            calibrations: serde_json::json!([{"id":"c1","page":-1,"label":"1/4\" = 1'-0\"","pdfDistance":18.0,"realDistance":1.0,"unit":"ft"}]),
            bookmarks: vec![crate::model::Bookmark {
                id: "b1".into(),
                title: "Start".into(),
                page: 0,
                children: vec![],
                is_pdf_outline: false,
            }],
            meta: crate::model::DocMeta {
                title: "Test Doc".into(),
                author: "Tester".into(),
                ..Default::default()
            },
            custom_columns: vec![],
            layers: serde_json::json!([]),
            ..Default::default()
        }
    }

    #[test]
    fn save_and_roundtrip() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.pdf");
        let out = dir.join("out.pdf");
        std::fs::write(&src, make_pdf(2)).unwrap();

        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, out.to_str().unwrap(), &sample_payload(), false).unwrap();

        // verify annotations exist
        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let pages = saved.get_pages();
        let p1 = saved.get_dictionary(*pages.get(&1).unwrap()).unwrap();
        let annots = p1.get(b"Annots").expect("page 1 should have annots");
        let count = match annots {
            Object::Array(a) => a.len(),
            Object::Reference(id) => match saved.get_object(*id).unwrap() {
                Object::Array(a) => a.len(),
                _ => 0,
            },
            _ => 0,
        };
        assert_eq!(count, 2, "page 1 should have 2 annotations");

        // round-trip foenix data
        let payload = extract_foenix_data(Some(out.to_str().unwrap().to_string()), None).unwrap().expect("foenix data");
        assert_eq!(payload.markups.len(), 4);
        assert_eq!(payload.markups[0].line_start.as_deref(), Some("diamond"));
        assert_eq!(payload.markups[0].line_end.as_deref(), Some("slash"));
        assert_eq!(payload.markups[1].subject, "Revision A");
        assert_eq!(payload.markups[2].text.as_deref(), Some("Hello world\nSecond line"));
        assert_eq!(payload.meta.title, "Test Doc");

        // line endings written as ISO 32000 /LE names on the line annotation
        let annots_obj = p1.get(b"Annots").unwrap();
        let annot_refs: Vec<lopdf::ObjectId> = match annots_obj {
            Object::Array(a) => a.iter().filter_map(|o| o.as_reference().ok()).collect(),
            Object::Reference(id) => match saved.get_object(*id).unwrap() {
                Object::Array(a) => a.iter().filter_map(|o| o.as_reference().ok()).collect(),
                _ => vec![],
            },
            _ => vec![],
        };
        let mut le_found = false;
        for r in annot_refs {
            if let Ok(d) = saved.get_dictionary(r) {
                if let Ok(Object::Array(le)) = d.get(b"LE") {
                    assert_eq!(le.len(), 2);
                    assert_eq!(le[0], Object::Name(b"Diamond".to_vec()));
                    assert_eq!(le[1], Object::Name(b"Slash".to_vec()));
                    le_found = true;
                }
            }
        }
        assert!(le_found, "line annotation should carry /LE names");

        // bookmarks written
        let catalog = saved.catalog().unwrap();
        assert!(catalog.get(b"Outlines").is_ok(), "outlines should exist");

        // flatten path
        let flat = dir.join("flat.pdf");
        let doc2 = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        apply_payload_and_save(doc2, flat.to_str().unwrap(), &sample_payload(), true).unwrap();
        let flat_doc = Document::load_mem(&std::fs::read(&flat).unwrap()).unwrap();
        let fp1 = flat_doc.get_dictionary(*flat_doc.get_pages().get(&1).unwrap()).unwrap();
        assert!(fp1.get(b"Annots").is_err(), "flattened page should have no annots");
        let payload2 = extract_foenix_data(Some(flat.to_str().unwrap().to_string()), None).unwrap();
        assert!(payload2.is_none(), "flatten should drop foenix data");
    }

    /// A hatched rectangle must round-trip through the XMP payload and be painted
    /// into the flattened page content as clipped stroke geometry.
    /// A page whose own content leaves a scale in force (`cm` at the top level,
    /// never restored) and a `q` open — as CAD output does; the sample CAD sheet opens with
    /// `0.06 0 0 0.06 0 0 cm`. A flattened markup appended after it used to
    /// inherit that scale and come out at 6% of its size in the corner of the
    /// sheet, which read as the markup disappearing.
    #[test]
    fn flatten_draws_in_default_space_after_cad_content() {
        let mut doc = Document::load_mem(&make_pdf(1)).unwrap();
        let page = *doc.get_pages().get(&1).unwrap();
        let cad = Stream::new(dictionary! {}, b"0.06 0 0 0.06 0 0 cm q 1 0 0 1 50 50 cm 0 0 100 100 re f".to_vec());
        let cad_id = doc.add_object(Object::Stream(cad));
        doc.get_dictionary_mut(page).unwrap().set("Contents", Object::Reference(cad_id));
        let mut src = Vec::new();
        doc.save_to(&mut src).unwrap();

        let rect = Markup {
            id: "r".into(),
            kind: "rectangle".into(),
            page: 0,
            points: vec![Pt { x: 300.0, y: 200.0 }, Pt { x: 500.0, y: 350.0 }],
            color: "#ff0000".into(),
            line_width: 6.0,
            ..Default::default()
        };
        let flat = |input: Vec<u8>| flatten_selection(None, Some(input), SavePayload { markups: vec![rect.clone()], ..sample_payload() }).unwrap();
        // twice: the second flatten must not wrap the page again
        let out = flat(flat(src));
        let odoc = Document::load_mem(&out).unwrap();
        let opage = *odoc.get_pages().get(&1).unwrap();
        let raw = odoc.get_page_content(opage).unwrap();
        let ops = lopdf::content::Content::decode(&raw).unwrap().operations;

        // walk the CTM; every `re` of the markup (width 200) must be drawn at scale 1
        let mut stack = vec![1.0_f64];
        let mut scale = 1.0_f64;
        let mut markup_rects = 0;
        for op in &ops {
            match op.operator.as_str() {
                "q" => stack.push(scale),
                "Q" => scale = stack.pop().unwrap_or(1.0),
                "cm" => scale *= op.operands[0].as_float().map(f64::from).unwrap_or_else(|_| op.operands[0].as_i64().unwrap() as f64),
                "re" => {
                    let w = op.operands[2].as_float().map(f64::from).unwrap_or_else(|_| op.operands[2].as_i64().unwrap() as f64);
                    if (w - 200.0).abs() < 1e-6 {
                        markup_rects += 1;
                        assert!((scale - 1.0).abs() < 1e-9, "flattened markup drawn under a leftover scale of {scale}");
                    }
                }
                _ => {}
            }
        }
        assert_eq!(markup_rects, 2, "both flattens painted the rectangle");
        let contents = odoc.get_dictionary(opage).unwrap().get(b"Contents").unwrap().as_array().unwrap().len();
        // [open, cad, close(+1 for the open q), flat1, flat2]
        assert_eq!(contents, 5, "the page is wrapped once, not once per flatten");
    }

    #[test]
    /// Flattening a *selection* is not the export flatten with a smaller list:
    /// it must paint the chosen markups into the page and leave everything it
    /// was not asked about alone. The page's own annotations and the foenix XMP
    /// are what the export path deliberately destroys, so those are what this
    /// pins down.
    fn flatten_selection_paints_one_markup_and_keeps_the_rest() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("flatsel_src.pdf");
        let annotated = dir.join("flatsel_annots.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        let rect = |id: &str, x: f64| Markup {
            id: id.into(),
            kind: "rectangle".into(),
            page: 0,
            points: vec![Pt { x, y: 100.0 }, Pt { x: x + 60.0, y: 160.0 }],
            color: "#ff0000".into(),
            line_width: 3.0,
            ..Default::default()
        };
        let payload = SavePayload {
            markups: vec![rect("keep", 100.0), rect("flat", 300.0)],
            ..sample_payload()
        };

        // a document that has both annotations and the foenix XMP, as a saved one does
        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, annotated.to_str().unwrap(), &payload, false).unwrap();
        let before = std::fs::read(&annotated).unwrap();
        let bdoc = Document::load_mem(&before).unwrap();
        let bpage = *bdoc.get_pages().get(&1).unwrap();
        let count_annots = |d: &Document, page: lopdf::ObjectId| -> usize {
            d.get_dictionary(page)
                .ok()
                .and_then(|dict| dict.get(b"Annots").ok())
                .and_then(|o| d.dereference(o).ok())
                .and_then(|(_, obj)| obj.as_array().ok())
                .map(|a| a.len())
                .unwrap_or(0)
        };
        let annots_before = count_annots(&bdoc, bpage);
        assert_eq!(annots_before, 2, "both markups are annotations to begin with");

        // flatten only "flat"
        let mut textbox = rect("flat", 300.0);
        textbox.kind = "textbox".into();
        textbox.text = Some("flattened".into());
        textbox.font_size = 12.0;
        let only_flat = SavePayload { markups: vec![textbox], ..sample_payload() };
        let out = flatten_selection(None, Some(before.clone()), only_flat).unwrap();
        let odoc = Document::load_mem(&out).unwrap();
        let opage = *odoc.get_pages().get(&1).unwrap();

        // 1. it painted: the stroke colour and width of "flat" are in the content
        let content = String::from_utf8_lossy(&odoc.get_page_content(opage).unwrap()).to_string();
        assert!(content.contains("flattened"), "the flattened markup's text is painted:\n{content}");
        // the original page content is still there underneath
        assert!(content.contains("Hello"), "the page's own content survives");

        // 2. the page's annotations are NOT dropped — that is the export path's job
        let annots_after = count_annots(&odoc, opage);
        assert_eq!(annots_after, annots_before, "a partial flatten must not remove /Annots");

        // 3. the foenix XMP survives, so the markups the app kept are still readable
        let flat_path = dir.join("flatsel_out.pdf");
        std::fs::write(&flat_path, &out).unwrap();
        let back = extract_foenix_data(Some(flat_path.to_str().unwrap().to_string()), None)
            .unwrap()
            .expect("a partial flatten leaves the XMP for the next save to rewrite");
        assert_eq!(back.markups.len(), 2, "XMP is untouched by a partial flatten");

        // 4. the page's OWN /F1 still points at the page's own font.
        //    Flattening merges our fonts into this very dictionary, and /F1 is
        //    the commonest font name in any PDF — naming ours the same silently
        //    repoints the page's existing text at Helvetica.
        let font_of = |d: &Document, page: lopdf::ObjectId, name: &[u8]| -> Option<lopdf::ObjectId> {
            let res = d.get_dictionary(page).ok()?.get(b"Resources").ok()?.clone();
            let res = match res {
                Object::Dictionary(x) => x,
                Object::Reference(id) => d.get_object(id).ok()?.as_dict().ok()?.clone(),
                _ => return None,
            };
            let fonts = match res.get(b"Font").ok()? {
                Object::Dictionary(x) => x.clone(),
                Object::Reference(id) => d.get_object(*id).ok()?.as_dict().ok()?.clone(),
                _ => return None,
            };
            fonts.get(name).ok()?.as_reference().ok()
        };
        let page_f1_before = font_of(&bdoc, bpage, b"F1").expect("fixture page maps /F1");
        let page_f1_after = font_of(&odoc, opage, b"F1").expect("/F1 must still exist after flattening");
        assert_eq!(page_f1_after, page_f1_before, "flatten must not repoint the page's own /F1");
        assert!(font_of(&odoc, opage, b"FxF1").is_some(), "our own font is merged under a prefixed name");
        // ours uses the prefixed name; the page's own "Hello" still uses its /F1
        assert!(content.contains("/FxF1"), "our painted text uses the prefixed font name:\n{content}");
        assert!(content.contains("/F1 12 Tf"), "the page's own text still selects its own /F1");
    }

    #[test]
    fn hatch_roundtrip_and_flatten() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("hatch_src.pdf");
        let out = dir.join("hatch.pdf");
        let flat = dir.join("hatch_flat.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        // ANSI31: a single 45-degree family spaced 1/8"
        let hatch = crate::model::Hatch {
            name: "ANSI31".into(),
            solid: false,
            scale: 1.0,
            angle: 0.0,
            color: Some("#0000ff".into()),
            line_width: Some(0.5),
            lines: vec![crate::model::PatLine { angle: 45.0, x: 0.0, y: 0.0, dx: 0.0, dy: 0.125, dash: vec![] }],
        };
        let payload = SavePayload {
            markups: vec![Markup {
                id: "h1".into(),
                kind: "rectangle".into(),
                page: 0,
                points: vec![Pt { x: 100.0, y: 100.0 }, Pt { x: 300.0, y: 260.0 }],
                color: "#ff0000".into(),
                hatch: Some(hatch),
                ..Default::default()
            }],
            ..sample_payload()
        };

        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, out.to_str().unwrap(), &payload, false).unwrap();

        let back = extract_foenix_data(Some(out.to_str().unwrap().to_string()), None).unwrap().expect("foenix data");
        let h = back.markups[0].hatch.as_ref().expect("hatch survives the round trip");
        assert_eq!(h.name, "ANSI31");
        assert_eq!(h.lines.len(), 1);
        assert_eq!(h.lines[0].angle, 45.0);
        assert_eq!(h.lines[0].dy, 0.125);

        // flatten paints the hatch into the page content stream
        let doc2 = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        apply_payload_and_save(doc2, flat.to_str().unwrap(), &payload, true).unwrap();
        let flat_doc = Document::load_mem(&std::fs::read(&flat).unwrap()).unwrap();
        let page_id = *flat_doc.get_pages().get(&1).unwrap();
        let content = String::from_utf8_lossy(&flat_doc.get_page_content(page_id).unwrap()).to_string();
        assert!(content.contains("W n"), "hatch must clip to the shape");
        // 200x160pt box at 1/8" (9pt) spacing across the 45-degree diagonal
        let strokes = content.matches(" l\nS").count() + content.matches(" l\nS\n").count();
        assert!(strokes > 20, "expected many hatch strokes, found {strokes}");
    }

    /// A filled circle ending maps to /LE Circle plus an /IC interior colour, and
    /// a measure-length markup carries its endings too.
    #[test]
    fn filled_line_endings() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("le_src.pdf");
        let out = dir.join("le.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        let payload = SavePayload {
            markups: vec![
                Markup {
                    id: "l1".into(),
                    kind: "line".into(),
                    points: vec![Pt { x: 50.0, y: 50.0 }, Pt { x: 250.0, y: 90.0 }],
                    color: "#ff0000".into(),
                    line_start: Some("circleFilled".into()),
                    line_end: Some("circle".into()),
                    ending_fill: Some("#0000ff".into()),
                    ..Default::default()
                },
                Markup {
                    id: "m1".into(),
                    kind: "measure-length".into(),
                    points: vec![Pt { x: 50.0, y: 200.0 }, Pt { x: 250.0, y: 200.0 }],
                    color: "#008000".into(),
                    line_start: Some("squareFilled".into()),
                    line_end: Some("diamondOpen".into()),
                    ..Default::default()
                },
            ],
            ..sample_payload()
        };

        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, out.to_str().unwrap(), &payload, false).unwrap();

        let back = extract_foenix_data(Some(out.to_str().unwrap().to_string()), None).unwrap().expect("data");
        assert_eq!(back.markups[0].line_start.as_deref(), Some("circleFilled"));
        assert_eq!(back.markups[0].ending_fill.as_deref(), Some("#0000ff"));
        assert_eq!(back.markups[1].line_start.as_deref(), Some("squareFilled"));
        assert_eq!(back.markups[1].line_end.as_deref(), Some("diamondOpen"));

        // both filled/open circle variants use /Circle; /IC is what fills it
        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let p1 = saved.get_dictionary(*saved.get_pages().get(&1).unwrap()).unwrap();
        let refs: Vec<lopdf::ObjectId> = match p1.get(b"Annots").unwrap() {
            Object::Array(a) => a.iter().filter_map(|o| o.as_reference().ok()).collect(),
            Object::Reference(id) => match saved.get_object(*id).unwrap() {
                Object::Array(a) => a.iter().filter_map(|o| o.as_reference().ok()).collect(),
                _ => vec![],
            },
            _ => vec![],
        };
        let mut saw_circle_ic = false;
        let mut saw_polyline_le = false;
        for r in refs {
            let d = saved.get_dictionary(r).unwrap();
            let sub = d.get(b"Subtype").and_then(|o| o.as_name()).unwrap_or(b"");
            if sub == b"Line" {
                if let Ok(Object::Array(le)) = d.get(b"LE") {
                    assert_eq!(le[0], Object::Name(b"Circle".to_vec()));
                    assert_eq!(le[1], Object::Name(b"Circle".to_vec()));
                }
                if let Ok(Object::Array(ic)) = d.get(b"IC") {
                    assert_eq!(ic.len(), 3, "/IC is an RGB triple");
                    assert!(ic[2].as_float().unwrap() > 0.9, "blue interior colour");
                    saw_circle_ic = true;
                }
            }
            if sub == b"PolyLine" {
                if let Ok(Object::Array(le)) = d.get(b"LE") {
                    assert_eq!(le[0], Object::Name(b"Square".to_vec()));
                    assert_eq!(le[1], Object::Name(b"Diamond".to_vec()));
                    saw_polyline_le = true;
                }
            }
        }
        assert!(saw_circle_ic, "filled circle ending should write /IC");
        assert!(saw_polyline_le, "measure-length should write /LE");
    }

    /// A callout with several leaders, a custom tip and no box must round-trip,
    /// and every leader tip has to fall inside the annotation rect or it is clipped.
    #[test]
    fn callout_leaders_and_box() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("co_src.pdf");
        let out = dir.join("co.pdf");
        let flat = dir.join("co_flat.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        let payload = SavePayload {
            markups: vec![Markup {
                id: "c1".into(),
                kind: "callout".into(),
                page: 0,
                // primary leader tip, then the box top-left
                points: vec![Pt { x: 60.0, y: 500.0 }, Pt { x: 300.0, y: 300.0 }],
                width: Some(140.0),
                height: Some(40.0),
                text: Some("note".into()),
                color: "#ff0000".into(),
                line_start: Some("circleFilled".into()),
                ending_fill: Some("#0000ff".into()),
                leader_width: Some(3.0),
                callout_boxed: Some(false),
                leaders: Some(vec![vec![Pt { x: 500.0, y: 700.0 }], vec![Pt { x: 40.0, y: 60.0 }]]),
                ..Default::default()
            }],
            ..sample_payload()
        };

        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, out.to_str().unwrap(), &payload, false).unwrap();

        let back = extract_foenix_data(Some(out.to_str().unwrap().to_string()), None).unwrap().expect("data");
        let m = &back.markups[0];
        assert_eq!(m.line_start.as_deref(), Some("circleFilled"));
        assert_eq!(m.leader_width, Some(3.0));
        assert_eq!(m.callout_boxed, Some(false));
        assert_eq!(m.leaders.as_ref().unwrap().len(), 2, "both extra leaders survive");
        assert_eq!(m.leaders.as_ref().unwrap()[0][0].x, 500.0);

        // the annotation rect has to cover the extra leader tips
        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let p1 = saved.get_dictionary(*saved.get_pages().get(&1).unwrap()).unwrap();
        let refs: Vec<lopdf::ObjectId> = match p1.get(b"Annots").unwrap() {
            Object::Array(a) => a.iter().filter_map(|o| o.as_reference().ok()).collect(),
            Object::Reference(id) => match saved.get_object(*id).unwrap() {
                Object::Array(a) => a.iter().filter_map(|o| o.as_reference().ok()).collect(),
                _ => vec![],
            },
            _ => vec![],
        };
        let d = saved.get_dictionary(refs[0]).unwrap();
        let rect: Vec<f64> = match d.get(b"Rect").unwrap() {
            Object::Array(a) => a.iter().map(|o| o.as_float().unwrap_or(0.0) as f64).collect(),
            _ => vec![],
        };
        // page is 612x792; tips at model y=700 -> pdf y=92, and y=60 -> pdf y=732
        assert!(rect[0] <= 40.0 && rect[2] >= 500.0, "rect spans the leader tips in x: {rect:?}");
        assert!(rect[1] <= 92.0 && rect[3] >= 732.0, "rect spans the leader tips in y: {rect:?}");

        // flattening paints one leader per tip
        let doc2 = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        apply_payload_and_save(doc2, flat.to_str().unwrap(), &payload, true).unwrap();
        let fd = Document::load_mem(&std::fs::read(&flat).unwrap()).unwrap();
        let page_id = *fd.get_pages().get(&1).unwrap();
        let content = String::from_utf8_lossy(&fd.get_page_content(page_id).unwrap()).to_string();
        assert!(content.contains("3 w"), "leader width applied");
        assert!(content.contains("0 0 1 rg"), "filled tip uses the tip colour");
    }

    #[test]
    fn page_operations() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("ops.pdf");
        std::fs::write(&src, make_pdf(4)).unwrap();
        let path = Some(src.to_str().unwrap().to_string());

        let res = page_op(path.clone(), None, PageOp::Delete { pages: vec![1] }).unwrap();
        let doc = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(doc.get_pages().len(), 3);

        let res = page_op(path.clone(), None, PageOp::Rotate { pages: vec![0], angle: 90 }).unwrap();
        let doc = Document::load_mem(&bytes_of(res)).unwrap();
        let p1 = doc.get_dictionary(*doc.get_pages().get(&1).unwrap()).unwrap();
        assert_eq!(p1.get(b"Rotate").unwrap(), &Object::Integer(90));

        let res = page_op(path.clone(), None, PageOp::InsertBlank { at: 0, count: 2, width: 612.0, height: 792.0, before: false }).unwrap();
        let doc = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(doc.get_pages().len(), 6);

        let res = page_op(path.clone(), None, PageOp::Extract { pages: vec![0, 2] }).unwrap();
        let doc = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(doc.get_pages().len(), 2);
    }

    /// Inserting a blank sheet into a nested page tree must put it where it was
    /// asked for. It used to go to the end of the document — the root's Kids
    /// array is the page list only when the tree is flat, and a real drawing set
    /// is never flat, so "insert blank page after" looked like it did nothing on
    /// exactly the files it matters on.
    #[test]
    fn insert_blank_into_a_nested_page_tree() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("nested-insert.pdf");
        std::fs::write(&src, make_nested_pdf("N", 6, 2)).unwrap();
        let path = Some(src.to_str().unwrap().to_string());

        let res = page_op(path, None, PageOp::InsertBlank { at: 1, count: 1, width: 612.0, height: 792.0, before: false }).unwrap();
        let doc = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(doc.get_pages().len(), 7);

        let pages = doc.get_pages();
        let blanks: Vec<u32> = pages
            .iter()
            .filter(|(_, id)| doc.get_page_content(**id).map(|c| c.is_empty()).unwrap_or(false))
            .map(|(n, _)| *n)
            .collect();
        assert_eq!(blanks, vec![3], "the blank sheet belongs after page 2");

        // the sheets around it kept their order, and the flattening pushed the
        // inherited MediaBox/Resources onto them on the way past
        let tags: Vec<String> = pages
            .iter()
            .filter(|(n, _)| **n != 3)
            .map(|(_, id)| {
                let s = String::from_utf8_lossy(&doc.get_page_content(*id).unwrap()).to_string();
                let a = s.find('(').unwrap() + 1;
                s[a..a + s[a..].find(')').unwrap()].to_string()
            })
            .collect();
        assert_eq!(tags, vec!["N0", "N1", "N2", "N3", "N4", "N5"]);
        for (n, id) in &pages {
            let d = doc.get_dictionary(*id).unwrap();
            assert!(d.get(b"MediaBox").is_ok(), "page {n} lost its inherited MediaBox");
            assert!(d.get(b"Resources").is_ok(), "page {n} lost its inherited Resources");
        }
    }

    /// "Insert blank page before" lands in front of the page it was asked on —
    /// including the first, which "after" can never reach.
    #[test]
    fn insert_blank_before_a_page() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("insert-before.pdf");
        std::fs::write(&src, make_nested_pdf("B", 4, 2)).unwrap();
        let path = Some(src.to_str().unwrap().to_string());

        for (at, want) in [(0u32, 1u32), (2, 3)] {
            let op = PageOp::InsertBlank { at, count: 1, width: 612.0, height: 792.0, before: true };
            let doc = Document::load_mem(&bytes_of(page_op(path.clone(), None, op).unwrap())).unwrap();
            let blanks: Vec<u32> = doc
                .get_pages()
                .iter()
                .filter(|(_, id)| doc.get_page_content(**id).map(|c| c.is_empty()).unwrap_or(false))
                .map(|(n, _)| *n)
                .collect();
            assert_eq!(blanks, vec![want], "blank before page {} belongs at {want}", at + 1);
        }
    }

    /// A PDF whose pages are individually identifiable by their content, so a
    /// test can assert on page *order* and not just page count.
    fn make_tagged_pdf(tag: &str, pages: u32, inherit: bool) -> Vec<u8> {
        let mut doc = Document::with_version("1.4");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
        }));
        let resources = Object::Dictionary(dictionary! {
            "Font" => Object::Dictionary(dictionary! { "F1" => Object::Reference(font_id) })
        });
        let mut kids = Vec::new();
        for i in 0..pages {
            let text = format!("BT /F1 12 Tf 72 720 Td ({tag}{i}) Tj ET");
            let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, text.into_bytes())));
            let mut page = dictionary! {
                "Type" => "Page",
                "Parent" => Object::Reference(pages_id),
                "Contents" => Object::Reference(content_id),
            };
            // when `inherit`, MediaBox/Resources live only on the Pages node —
            // flattening the tree must push them down or the pages break
            if !inherit {
                page.set("MediaBox", vec![0.into(), 0.into(), 612.into(), 792.into()]);
                page.set("Resources", resources.clone());
            }
            kids.push(Object::Reference(doc.add_object(Object::Dictionary(page))));
        }
        let mut root = dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => pages as i64 };
        if inherit {
            root.set("MediaBox", vec![0.into(), 0.into(), 612.into(), 792.into()]);
            root.set("Resources", resources);
        }
        doc.objects.insert(pages_id, Object::Dictionary(root));
        let catalog_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Catalog", "Pages" => Object::Reference(pages_id),
        }));
        doc.trailer.set("Root", Object::Reference(catalog_id));
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    /// A page tree that is **not** one flat Kids array: the pages sit under
    /// intermediate `Pages` nodes, which is the shape every CAD exporter gives a
    /// drawing set of any size, and `MediaBox`/`Resources` are left on the root
    /// to be inherited. Splicing into the root's Kids by page index is wrong
    /// here — the indices are subtree slots, not pages.
    fn make_nested_pdf(tag: &str, pages: u32, per_node: u32) -> Vec<u8> {
        let mut doc = Document::with_version("1.4");
        let root_id = doc.new_object_id();
        let font_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
        }));
        let resources = Object::Dictionary(dictionary! {
            "Font" => Object::Dictionary(dictionary! { "F1" => Object::Reference(font_id) })
        });
        let mut nodes = Vec::new();
        for chunk in 0..pages.div_ceil(per_node) {
            let node_id = doc.new_object_id();
            let mut kids = Vec::new();
            for i in chunk * per_node..((chunk + 1) * per_node).min(pages) {
                let text = format!("BT /F1 12 Tf 72 720 Td ({tag}{i}) Tj ET");
                let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, text.into_bytes())));
                let page = dictionary! {
                    "Type" => "Page",
                    "Parent" => Object::Reference(node_id),
                    "Contents" => Object::Reference(content_id),
                };
                kids.push(Object::Reference(doc.add_object(Object::Dictionary(page))));
            }
            let count = kids.len() as i64;
            doc.objects.insert(
                node_id,
                Object::Dictionary(dictionary! {
                    "Type" => "Pages",
                    "Parent" => Object::Reference(root_id),
                    "Kids" => kids,
                    "Count" => count,
                }),
            );
            nodes.push(Object::Reference(node_id));
        }
        doc.objects.insert(
            root_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => nodes,
                "Count" => pages as i64,
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Resources" => resources,
            }),
        );
        let catalog_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Catalog", "Pages" => Object::Reference(root_id),
        }));
        doc.trailer.set("Root", Object::Reference(catalog_id));
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    /// The tag drawn on each page, in page order — e.g. ["A0", "A1", "B2"].
    fn page_tags(doc: &Document) -> Vec<String> {
        doc.get_pages()
            .keys()
            .map(|n| {
                let content = doc.get_page_content(*doc.get_pages().get(n).unwrap()).unwrap();
                let s = String::from_utf8_lossy(&content).to_string();
                let start = s.find('(').expect("no text on page") + 1;
                let end = s[start..].find(')').unwrap() + start;
                s[start..end].to_string()
            })
            .collect()
    }

    #[test]
    fn reorder_pages() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("reorder.pdf");
        std::fs::write(&src, make_tagged_pdf("A", 4, false)).unwrap();
        let path = Some(src.to_str().unwrap().to_string());

        // move page 1 to the end: [0,1,2,3] -> [0,2,3,1]
        let res = page_op(path.clone(), None, PageOp::Reorder { order: vec![0, 2, 3, 1] }).unwrap();
        let doc = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(doc.get_pages().len(), 4);
        assert_eq!(page_tags(&doc), vec!["A0", "A2", "A3", "A1"]);

        // a permutation is required — partial or duplicated lists are rejected
        assert!(page_op(path.clone(), None, PageOp::Reorder { order: vec![0, 1] }).is_err());
        assert!(page_op(path.clone(), None, PageOp::Reorder { order: vec![0, 0, 1, 2] }).is_err());
        assert!(page_op(path.clone(), None, PageOp::Reorder { order: vec![0, 1, 2, 9] }).is_err());
    }

    /// A reorder computed against a document that has since gained or lost
    /// pages must be refused rather than silently applied to the wrong page
    /// set. This is what a stale source looks like from the engine's side: the
    /// frontend built the permutation from an in-memory doc that no longer
    /// matches what it handed over (see `docSource` on the TS side).
    /// Count the operators that actually mark the page.
    fn marking_ops(doc: &Document, page: u32) -> usize {
        let id = *doc.get_pages().get(&page).unwrap();
        crate::content::page_operations(doc, id)
            .unwrap()
            .iter()
            .filter(|o| {
                matches!(
                    o.operator.as_str(),
                    "S" | "s" | "f" | "F" | "f*" | "B" | "B*" | "b" | "b*" | "Tj" | "TJ" | "'" | "\"" | "Do"
                )
            })
            .count()
    }

    /// A placed snapshot must survive the save as a Form XObject the size of the
    /// box it was placed in, and survive a flatten as page content.
    ///
    /// Every assertion here is a bug that shipped: the annotation rect was sized
    /// from the anchor point alone (clipping the artwork to a ~12pt corner), the
    /// subtype fell through to FreeText, and the flatten path had no snapshot arm
    /// at all, so flattening silently threw the capture away.
    #[test]
    fn snapshot_markup_saves_and_flattens() {
        use base64::Engine;
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("snap_src.pdf");
        let out = dir.join("snap.pdf");
        let flat = dir.join("snap_flat.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        // the capture: a real one-page PDF, exactly as the Snapshot tool produces
        let captured = crate::pdf::snapshot_region_bytes(Some(src.to_str().unwrap().to_string()), None, 0, [60.0, 60.0, 260.0, 160.0], None).unwrap();
        let data_url = format!("data:application/pdf;base64,{}", base64::engine::general_purpose::STANDARD.encode(&captured.pdf));

        let payload = SavePayload {
            markups: vec![Markup {
                id: "s1".into(),
                kind: "snapshot".into(),
                page: 0,
                points: vec![Pt { x: 120.0, y: 300.0 }],
                width: Some(200.0),
                height: Some(100.0),
                image_data: Some(data_url),
                ..Default::default()
            }],
            ..sample_payload()
        };
        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, out.to_str().unwrap(), &payload, false).unwrap();

        // --- saved as an annotation ---
        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let page_id = *saved.get_pages().get(&1).unwrap();
        let annots: Vec<lopdf::ObjectId> = match saved.get_dictionary(page_id).unwrap().get(b"Annots").unwrap() {
            Object::Array(a) => a.iter().filter_map(|o| o.as_reference().ok()).collect(),
            Object::Reference(id) => match saved.get_object(*id).unwrap() {
                Object::Array(a) => a.iter().filter_map(|o| o.as_reference().ok()).collect(),
                _ => vec![],
            },
            _ => vec![],
        };
        let snap_annot = annots
            .iter()
            .map(|r| saved.get_dictionary(*r).unwrap())
            .find(|d| matches!(d.get(b"NM"), Ok(Object::String(s, _)) if s == b"s1"))
            .expect("snapshot annotation");

        assert_eq!(snap_annot.get(b"Subtype").unwrap(), &Object::Name(b"Stamp".to_vec()));

        // /Rect must cover the whole 200x100 box, not just the anchor. Page is
        // 792 tall, so the box spans y 300..400 top-down => 392..492 in user space.
        let rect: Vec<f64> = match snap_annot.get(b"Rect").unwrap() {
            Object::Array(a) => a.iter().map(|o| o.as_float().map(|f| f as f64).or_else(|_| o.as_i64().map(|i| i as f64)).unwrap()).collect(),
            _ => panic!("no rect"),
        };
        assert!(rect[0] <= 120.0 && rect[2] >= 320.0, "rect does not span the box width: {rect:?}");
        assert!(rect[1] <= 392.0 && rect[3] >= 492.0, "rect does not span the box height: {rect:?}");

        // the appearance draws a Form XObject, and it is a form (vector), not an image
        let ap = match snap_annot.get(b"AP").unwrap() {
            Object::Dictionary(d) => d.get(b"N").unwrap().as_reference().unwrap(),
            Object::Reference(id) => saved.get_dictionary(*id).unwrap().get(b"N").unwrap().as_reference().unwrap(),
            _ => panic!("no AP"),
        };
        let ap_stream = match saved.get_object(ap).unwrap() {
            Object::Stream(s) => s,
            _ => panic!("AP is not a stream"),
        };
        let ap_content = String::from_utf8_lossy(&ap_stream.decompressed_content().unwrap_or_else(|_| ap_stream.content.clone())).to_string();
        assert!(ap_content.contains("/Sn1 Do"), "appearance does not draw the snapshot form: {ap_content}");
        let xobjs = match ap_stream.dict.get(b"Resources").unwrap() {
            Object::Dictionary(d) => d.get(b"XObject").unwrap().as_dict().unwrap().clone(),
            _ => panic!("no resources"),
        };
        let form_id = xobjs.get(b"Sn1").unwrap().as_reference().unwrap();
        let form = match saved.get_object(form_id).unwrap() {
            Object::Stream(s) => s,
            _ => panic!("Sn1 is not a stream"),
        };
        assert_eq!(form.dict.get(b"Subtype").unwrap(), &Object::Name(b"Form".to_vec()));

        // --- flattened into the page ---
        let doc2 = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        apply_payload_and_save(doc2, flat.to_str().unwrap(), &payload, true).unwrap();
        let flat_doc = Document::load_mem(&std::fs::read(&flat).unwrap()).unwrap();
        let fpage = *flat_doc.get_pages().get(&1).unwrap();
        assert!(flat_doc.get_dictionary(fpage).unwrap().get(b"Annots").is_err(), "flatten must drop annotations");
        let content = String::from_utf8_lossy(&flat_doc.get_page_content(fpage).unwrap()).to_string();
        assert!(content.contains("/FxSn1 Do"), "flatten dropped the snapshot: {content}");
        // and the name it draws is actually in the page resources
        let res = flat_doc.get_dictionary(fpage).unwrap().get(b"Resources").unwrap();
        let res = match res {
            Object::Dictionary(d) => d.clone(),
            Object::Reference(id) => flat_doc.get_dictionary(*id).unwrap().clone(),
            _ => panic!("no resources"),
        };
        let xo = res.get(b"XObject").unwrap().as_dict().unwrap();
        assert!(xo.get(b"FxSn1").is_ok(), "flattened page has no /FxSn1 resource");
    }

    /// `place_unit_box` must put the unit square exactly where the markup's box
    /// is, for every page rotation **and wherever the page's box begins** —
    /// that is the whole reason it exists rather than a hard-coded
    /// `w 0 0 h x y cm`, which is only right at /Rotate 0 on a page cornered at
    /// the origin.
    #[test]
    fn snapshot_placement_follows_page_rotation() {
        let pt = Pt { x: 120.0, y: 300.0 };
        let (bw, bh) = (200.0_f64, 100.0_f64);
        let at_origin = crate::annotate::PageBox::size(612.0, 792.0);
        // the same page, with a CAD-style box centred on (0,0) rather than
        // starting at the origin
        let offset = crate::annotate::PageBox { x0: -306.0, y0: -396.0, x1: 306.0, y1: 396.0 };

        for pbox in [at_origin, offset] {
            for rot in [0_i64, 90, 180, 270] {
                let op = crate::annotate::place_unit_box(&pt, bw, bh, rot, pbox);
                let n: Vec<f64> = op.trim_end_matches(" cm").split(' ').map(|s| s.parse().unwrap()).collect();
                let (a, b, c, d, e, f) = (n[0], n[1], n[2], n[3], n[4], n[5]);
                let map = |u: f64, v: f64| (a * u + c * v + e, b * u + d * v + f);

                // the unit square's corners must land on the box's corners in user space
                let want_tl = crate::annotate::to_pdf(&pt, rot, pbox);
                let want_tr = crate::annotate::to_pdf(&Pt { x: pt.x + bw, y: pt.y }, rot, pbox);
                let want_bl = crate::annotate::to_pdf(&Pt { x: pt.x, y: pt.y + bh }, rot, pbox);
                let want_br = crate::annotate::to_pdf(&Pt { x: pt.x + bw, y: pt.y + bh }, rot, pbox);
                for (got, want, name) in [
                    (map(0.0, 1.0), want_tl, "top-left"),
                    (map(1.0, 1.0), want_tr, "top-right"),
                    (map(0.0, 0.0), want_bl, "bottom-left"),
                    (map(1.0, 0.0), want_br, "bottom-right"),
                ] {
                    assert!(
                        (got.0 - want.0).abs() < 0.01 && (got.1 - want.1).abs() < 0.01,
                        "box {pbox:?} rot {rot}: {name} landed at {got:?}, expected {want:?}",
                    );
                }
            }
        }

        // unrotated and at the origin, it is still the plain axis-aligned
        // placement it always was
        assert_eq!(
            place_nums(&crate::annotate::place_unit_box(&pt, bw, bh, 0, at_origin)),
            vec![bw, 0.0, 0.0, bh, pt.x, at_origin.h() - pt.y - bh]
        );
        // …and off a box that starts elsewhere, it is that plus the corner
        assert_eq!(
            place_nums(&crate::annotate::place_unit_box(&pt, bw, bh, 0, offset)),
            vec![bw, 0.0, 0.0, bh, offset.x0 + pt.x, offset.y1 - pt.y - bh]
        );
    }

    fn place_nums(op: &str) -> Vec<f64> {
        op.trim_end_matches(" cm").split(' ').map(|s| s.parse().unwrap()).collect()
    }

    /// A page whose `/MediaBox` does not start at the origin, with one filled
    /// square at user (0,0)–(50,50) and a label on it.
    ///
    /// This is not a contrived shape: many CAD-exported drawings use a centred
    /// `/MediaBox` such as `[-1191.97 -841.89 1191.97 841.89]`. Producers
    /// that centre the sheet on the origin are common enough that a region tool
    /// which assumes the box starts at (0,0) picks the wrong half of the sheet
    /// on every file they make.
    fn offset_box_pdf() -> Vec<u8> {
        let mut doc = Document::with_version("1.4");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica", "Encoding" => "WinAnsiEncoding",
        }));
        let content_id = doc.add_object(Object::Stream(Stream::new(
            dictionary! {},
            b"0 0 50 50 re f BT /F1 12 Tf 5 20 Td (TARGET) Tj ET".to_vec(),
        )));
        let page_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            // 600x800, centred so that user (0,0) is 100 in from the left edge
            // and 700 down from the top
            "MediaBox" => vec![(-100).into(), (-100).into(), 500.into(), 700.into()],
            "Resources" => Object::Dictionary(dictionary! { "Font" => Object::Dictionary(dictionary! { "F1" => Object::Reference(font_id) }) }),
            "Contents" => Object::Reference(content_id),
        }));
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![Object::Reference(page_id)], "Count" => 1i64 }),
        );
        let catalog_id = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
        doc.trailer.set("Root", Object::Reference(catalog_id));
        doc.max_id = doc.objects.keys().map(|k| k.0).max().unwrap_or(1);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    /// The region tools take **PDF user space**, and the frontend converts with
    /// pdf.js's own viewport before calling — the same rule the content editor
    /// already follows. This is the test that pins the contract down: on a page
    /// whose box does not start at the origin, the region a user dragged over
    /// the square lands on the square.
    #[test]
    fn snapshot_takes_the_region_it_was_given_in_user_space() {
        let pdf = offset_box_pdf();
        // the square, in the page's own coordinates
        let on_it = crate::pdf::snapshot_region_bytes(None, Some(pdf.clone()), 0, [-10.0, -10.0, 60.0, 60.0], None).unwrap();
        assert!(on_it.ops >= 2, "the square and its label should both be captured, got {}", on_it.ops);
        assert_eq!(on_it.width.round(), 70.0);
        assert_eq!(on_it.height.round(), 70.0);

        // Where a view-space rect would have been read as user space: this is
        // the empty part of the sheet the old conversion picked instead.
        let beside_it = crate::pdf::snapshot_region_bytes(None, Some(pdf.clone()), 0, [90.0, 90.0, 160.0, 160.0], None).unwrap();
        assert_eq!(beside_it.ops, 0, "that part of the sheet is empty");

        // and erase agrees with it — the two must name the same region, or Cut
        // Content captures one area and erases another
        let erased = bytes_of(crate::pdf::erase_region_bytes(None, Some(pdf.clone()), 0, [-10.0, -10.0, 60.0, 60.0]).unwrap());
        assert!(!content_of(&erased).contains("TARGET"), "the label inside the region went with it");
    }

    /// A markup must land where it was drawn even when the page's box does not
    /// start at the origin — the same fault that made Snapshot capture the
    /// wrong area, in the half of the app that writes markups out.
    ///
    /// The app itself never showed it: markups are reloaded from the XMP in
    /// view space, so they came back where they were put. It showed up in every
    /// *other* viewer, and Flatten painted it in permanently.
    #[test]
    fn markups_land_on_a_page_whose_box_is_not_at_the_origin() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();

        // The square this covers is drawn at user (0,0)-(50,50), which on this
        // page is 100 in from the left edge and 700 down from the top.
        let markup = Markup {
            id: "m1".into(),
            kind: "rectangle".into(),
            page: 0,
            points: vec![Pt { x: 100.0, y: 650.0 }, Pt { x: 150.0, y: 700.0 }],
            color: "#ff0000".into(),
            ..Default::default()
        };

        let rect_of = |src_bytes: Vec<u8>, name: &str| -> Vec<f64> {
            let src = dir.join(format!("{name}_in.pdf"));
            let outp = dir.join(format!("{name}_out.pdf"));
            std::fs::write(&src, src_bytes).unwrap();
            let payload = SavePayload { markups: vec![markup.clone()], ..sample_payload() };
            let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
            apply_payload_and_save(doc, outp.to_str().unwrap(), &payload, false).unwrap();
            let out = Document::load_mem(&std::fs::read(&outp).unwrap()).unwrap();
            let page_id = *out.get_pages().get(&1).unwrap();
            let annots = out.get_dictionary(page_id).unwrap().get(b"Annots").unwrap();
            let annots = match annots {
                Object::Reference(id) => out.get_object(*id).unwrap(),
                o => o,
            };
            let Object::Array(list) = annots else { panic!("no annots") };
            let a = match &list[0] {
                Object::Reference(id) => out.get_object(*id).unwrap(),
                o => o,
            };
            let Object::Array(r) = a.as_dict().unwrap().get(b"Rect").unwrap() else { panic!("no rect") };
            r.iter().map(crate::pdf::as_f64_pub).collect()
        };

        // 1. a box centred on the origin
        let r = rect_of(offset_box_pdf(), "offset");
        let (cx, cy) = ((r[0] + r[2]) / 2.0, (r[1] + r[3]) / 2.0);
        assert!(
            (cx - 25.0).abs() < 1.0 && (cy - 25.0).abs() < 1.0,
            "the markup is over the square at user (25,25), not at ({cx},{cy}) — /Rect {r:?}",
        );

        // 2. …and a /CropBox inside the media box, which is what a reader
        //    displays and therefore what the app's coordinates are measured from
        let mut doc = Document::load_mem(&offset_box_pdf()).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        crate::pdf::with_dict_pub(&mut doc, page_id, |d| {
            d.set(
                "CropBox",
                Object::Array(vec![(-60).into(), (-60).into(), 300.into(), 500.into()]),
            )
        });
        let mut cropped = Vec::new();
        doc.save_to(&mut cropped).unwrap();
        // the crop box's top-left is user (-60, 500), so the same square is now
        // 60 in and 500 down — the markup has to be dragged to match
        let cropped_markup = Markup {
            points: vec![Pt { x: 60.0, y: 450.0 }, Pt { x: 110.0, y: 500.0 }],
            ..markup.clone()
        };
        let src = dir.join("crop_in.pdf");
        let outp = dir.join("crop_out.pdf");
        std::fs::write(&src, &cropped).unwrap();
        let payload = SavePayload { markups: vec![cropped_markup], ..sample_payload() };
        let d = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(d, outp.to_str().unwrap(), &payload, false).unwrap();
        let out = Document::load_mem(&std::fs::read(&outp).unwrap()).unwrap();
        let pid = *out.get_pages().get(&1).unwrap();
        let annots = match out.get_dictionary(pid).unwrap().get(b"Annots").unwrap() {
            Object::Reference(id) => out.get_object(*id).unwrap(),
            o => o,
        };
        let Object::Array(list) = annots else { panic!("no annots") };
        let a = match &list[0] {
            Object::Reference(id) => out.get_object(*id).unwrap(),
            o => o,
        };
        let Object::Array(r) = a.as_dict().unwrap().get(b"Rect").unwrap() else { panic!("no rect") };
        let r: Vec<f64> = r.iter().map(crate::pdf::as_f64_pub).collect();
        let (cx, cy) = ((r[0] + r[2]) / 2.0, (r[1] + r[3]) / 2.0);
        assert!(
            (cx - 25.0).abs() < 1.0 && (cy - 25.0).abs() < 1.0,
            "with a crop box the markup is still over the square, not at ({cx},{cy}) — /Rect {r:?}",
        );
    }

    /// A capture takes the markup layer with it, and that layer has to land on
    /// the content it covers — including on a page whose box is not at the
    /// origin, where the two used to be a half-page apart inside the same
    /// captured PDF.
    #[test]
    fn a_capture_paints_its_markups_over_the_content_they_cover() {
        // a rectangle over the square at user (0,0)-(50,50), which on this page
        // is view (100,650)-(150,700)
        let markup = Markup {
            id: "m1".into(),
            kind: "rectangle".into(),
            page: 0,
            points: vec![Pt { x: 100.0, y: 650.0 }, Pt { x: 150.0, y: 700.0 }],
            color: "#ff0000".into(),
            ..Default::default()
        };
        let out = crate::pdf::snapshot_region_bytes(
            None,
            Some(offset_box_pdf()),
            0,
            [-20.0, -20.0, 80.0, 80.0],
            Some(crate::pdf::SnapshotInclude { markups: vec![markup], calibrations: serde_json::json!([]), annotations: false }),
        )
        .unwrap();

        let doc = Document::load_mem(&out.pdf).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        let xo = doc
            .get_dictionary(page_id)
            .unwrap()
            .get(b"Resources")
            .and_then(|o| match o {
                Object::Reference(id) => doc.get_object(*id).cloned(),
                o => Ok(o.clone()),
            })
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"XObject")
            .unwrap()
            .as_dict()
            .unwrap()
            .clone();
        let form_id = xo.get(b"FxMarkups").expect("markup layer").as_reference().unwrap();
        let Object::Stream(form) = doc.get_object(form_id).unwrap() else { panic!("not a form") };
        let data = form.decompressed_content().unwrap_or_else(|_| form.content.clone());
        let ops = lopdf::content::Content::decode(&data).unwrap().operations;

        // the extent of everything the markup layer draws, in page user space
        let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for op in &ops {
            let nums: Vec<f64> = op.operands.iter().map(crate::pdf::as_f64_pub).collect();
            match op.operator.as_str() {
                "m" | "l" if nums.len() >= 2 => {
                    x0 = x0.min(nums[0]);
                    y0 = y0.min(nums[1]);
                    x1 = x1.max(nums[0]);
                    y1 = y1.max(nums[1]);
                }
                "re" if nums.len() >= 4 => {
                    x0 = x0.min(nums[0]);
                    y0 = y0.min(nums[1]);
                    x1 = x1.max(nums[0] + nums[2]);
                    y1 = y1.max(nums[1] + nums[3]);
                }
                _ => {}
            }
        }
        assert!(x0 < f64::MAX, "the markup layer drew nothing");
        assert!(
            x0.abs() < 2.0 && y0.abs() < 2.0 && (x1 - 50.0).abs() < 2.0 && (y1 - 50.0).abs() < 2.0,
            "the markup was painted at [{x0} {y0} {x1} {y1}], not over the square at [0 0 50 50]",
        );
    }

    /// Optional real drawing fixture (set `FOENIX_SAMPLE_PDF=/path/to/sheet.pdf`),
    /// where content-stream editing exercises nested form XObjects, clipping,
    /// rotated text, and thousands of paths.
    fn sample_real_pdf() -> Option<String> {
        let p = std::env::var("FOENIX_SAMPLE_PDF").ok()?;
        std::path::Path::new(&p).exists().then_some(p)
    }

    #[test]
    fn snapshot_keeps_only_the_region() {
        let Some(real_pdf) = sample_real_pdf() else {
            eprintln!("FOENIX_SAMPLE_PDF unset — skipping");
            return;
        };
        let path = Some(real_pdf.clone());
        let doc = Document::load(&real_pdf).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        let (pw, ph) = crate::pdf::page_media_size_pub(&doc, page_id);
        let total = marking_ops(&doc, 1);
        assert!(total > 100, "expected a busy sheet, got {total} markings");

        // the whole page: everything survives
        let all = crate::pdf::snapshot_region_bytes(path.clone(), None, 0, [0.0, 0.0, pw, ph], None).unwrap();
        assert_eq!(all.width.round(), pw.round());
        assert_eq!(all.height.round(), ph.round());
        assert!(all.ops as f64 > total as f64 * 0.9, "whole-page snapshot lost content: {} of {total}", all.ops);
        // and it is a real, parseable one-page PDF
        let snap = Document::load_mem(&all.pdf).unwrap();
        assert_eq!(snap.get_pages().len(), 1);

        // a quarter of the sheet keeps strictly less
        let quarter = crate::pdf::snapshot_region_bytes(path.clone(), None, 0, [0.0, 0.0, pw / 2.0, ph / 2.0], None).unwrap();
        assert!(quarter.ops < all.ops, "a quarter kept as much as the whole page");
        assert!(quarter.ops > 0, "a quarter of a busy sheet captured nothing");
        assert_eq!(quarter.width.round(), (pw / 2.0).round());
        assert!(Document::load_mem(&quarter.pdf).is_ok());

        // a sliver in the margin captures little or nothing, and stays valid
        let sliver = crate::pdf::snapshot_region_bytes(path, None, 0, [0.0, 0.0, 4.0, 4.0], None).unwrap();
        assert!(sliver.ops <= quarter.ops);
        assert!(Document::load_mem(&sliver.pdf).is_ok());
    }

    /// A capture carries only the resources it draws with. It used to inherit
    /// the whole sheet's `/Resources` — every font and form on the drawing — so
    /// a snapshot of one detail was megabytes, once per capture, and every one
    /// of them rode along in the markup JSON and in every save after that.
    #[test]
    fn snapshot_prunes_unused_resources() {
        let Some(real_pdf) = sample_real_pdf() else {
            eprintln!("FOENIX_SAMPLE_PDF unset — skipping");
            return;
        };
        let path = Some(real_pdf.clone());
        let doc = Document::load(&real_pdf).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        let (pw, ph) = crate::pdf::page_media_size_pub(&doc, page_id);

        let small = crate::pdf::snapshot_region_bytes(path.clone(), None, 0, [pw * 0.05, ph * 0.05, pw * 0.15, ph * 0.15], None).unwrap();
        let whole = crate::pdf::snapshot_region_bytes(path, None, 0, [0.0, 0.0, pw, ph], None).unwrap();

        // A corner of the sheet costs a fraction of the sheet. Before pruning it
        // was 1.9MB against 2.1MB — the capture carried the whole drawing's dead
        // geometry, every font and every form, and then rode along base64'd in
        // the markup JSON. 10% is a loose bound on a ~2% measurement; it is here
        // to catch a regression to "keeps everything", not to pin a ratio.
        assert!(
            (small.pdf.len() as f64) < (whole.pdf.len() as f64) * 0.10,
            "a corner capture is {} bytes against {} for the whole page — it is not being pruned",
            small.pdf.len(),
            whole.pdf.len(),
        );

        // ...and the whole-page capture still carries everything it draws with:
        // over-pruning is the failure mode that matters, and it shows up here.
        let src_fonts = doc
            .get_dictionary(page_id)
            .ok()
            .and_then(|d| d.get(b"Resources").ok())
            .and_then(|o| match o {
                Object::Reference(id) => doc.get_object(*id).ok(),
                other => Some(other),
            })
            .and_then(|o| o.as_dict().ok())
            .and_then(|d| d.get(b"Font").ok())
            .and_then(|o| o.as_dict().ok())
            .map(|d| d.len())
            .unwrap_or(0);
        let whole_doc = Document::load_mem(&whole.pdf).unwrap();
        let wp = *whole_doc.get_pages().get(&1).unwrap();
        let whole_fonts = whole_doc
            .get_dictionary(wp)
            .unwrap()
            .get(b"Resources")
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"Font")
            .and_then(|o| o.as_dict())
            .map(|d| d.len())
            .unwrap_or(0);
        assert_eq!(whole_fonts, src_fonts, "a whole-page capture must keep every font the page uses");

        // and it is still self-consistent: every name its content uses resolves
        for out in [&small, &whole] {
            let snap = Document::load_mem(&out.pdf).unwrap();
            let sp = *snap.get_pages().get(&1).unwrap();
            let ops = crate::content::page_operations(&snap, sp).unwrap();
            let mut used = crate::content::UsedNames::default();
            crate::content::used_names(&ops, &mut used);
            let res = snap.get_dictionary(sp).unwrap().get(b"Resources").unwrap().as_dict().unwrap();
            for (cat, names) in [
                (&b"XObject"[..], &used.xobject),
                (&b"Font"[..], &used.font),
                (&b"ExtGState"[..], &used.ext_g_state),
            ] {
                for n in names.iter() {
                    let sub = res.get(cat).ok().and_then(|o| o.as_dict().ok());
                    assert!(
                        sub.map(|d| d.get(n).is_ok()).unwrap_or(false),
                        "content names /{} in {} but the capture dropped it",
                        String::from_utf8_lossy(n),
                        String::from_utf8_lossy(cat),
                    );
                }
            }
        }
    }

    /// Flattening twice onto the same page must not reuse an XObject name.
    ///
    /// The counter restarted at 1 on every call. That was invisible while
    /// flatten happened once on export, but a per-markup flatten runs repeatedly
    /// on a live document: the second snapshot claimed `/FxSn1`, `merge_resources`
    /// overwrote the entry, and the first snapshot's `/FxSn1 Do` — already in the
    /// page content — started drawing the second one's artwork.
    #[test]
    fn flattening_twice_does_not_reuse_an_xobject_name() {
        use base64::Engine;
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("twice_src.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        let capture = |rect: [f64; 4]| {
            let out = crate::pdf::snapshot_region_bytes(Some(src.to_str().unwrap().to_string()), None, 0, rect, None).unwrap();
            format!("data:application/pdf;base64,{}", base64::engine::general_purpose::STANDARD.encode(&out.pdf))
        };
        let snap_markup = |id: &str, x: f64, url: String| Markup {
            id: id.into(),
            kind: "snapshot".into(),
            page: 0,
            points: vec![Pt { x, y: 300.0 }],
            width: Some(120.0),
            height: Some(80.0),
            image_data: Some(url),
            ..Default::default()
        };

        // flatten one snapshot, then flatten a second onto the result
        let first = dir.join("twice_a.pdf");
        let second = dir.join("twice_b.pdf");
        let p1 = SavePayload { markups: vec![snap_markup("s1", 40.0, capture([40.0, 40.0, 200.0, 140.0]))], ..sample_payload() };
        apply_payload_and_save(Document::load_mem(&std::fs::read(&src).unwrap()).unwrap(), first.to_str().unwrap(), &p1, true).unwrap();
        let p2 = SavePayload { markups: vec![snap_markup("s2", 300.0, capture([250.0, 250.0, 400.0, 350.0]))], ..sample_payload() };
        apply_payload_and_save(Document::load_mem(&std::fs::read(&first).unwrap()).unwrap(), second.to_str().unwrap(), &p2, true).unwrap();

        let doc = Document::load_mem(&std::fs::read(&second).unwrap()).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        let res = match doc.get_dictionary(page_id).unwrap().get(b"Resources").unwrap() {
            Object::Dictionary(d) => d.clone(),
            Object::Reference(id) => doc.get_dictionary(*id).unwrap().clone(),
            _ => panic!("no resources"),
        };
        let xo = res.get(b"XObject").expect("page should carry both snapshots").as_dict().unwrap();
        let names: Vec<String> = xo.iter().map(|(k, _)| String::from_utf8_lossy(k).to_string()).collect();
        assert_eq!(xo.len(), 2, "the second flatten overwrote the first's XObject: {names:?}");

        // both names are drawn, and each resolves to a different object
        let content = String::from_utf8_lossy(&doc.get_page_content(page_id).unwrap()).to_string();
        for n in &names {
            assert!(content.contains(&format!("/{n} Do")), "resource /{n} is never drawn");
        }
        let ids: Vec<_> = xo.iter().filter_map(|(_, v)| v.as_reference().ok()).collect();
        assert_eq!(ids.len(), 2);
        assert_ne!(ids[0], ids[1], "both names point at the same form");
    }

    /// A capture can take the markup layer and the PDF's own annotations as well
    /// as the page — "snapshot" normally means what you see. Both go in as
    /// vector, both are optional, and neither may be painted twice.
    #[test]
    fn snapshot_can_include_markups_and_annotations() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("incl_src.pdf");
        let annotated = dir.join("incl_annot.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        // a file that already carries one of our markups as a saved annotation
        let payload = SavePayload {
            markups: vec![Markup {
                id: "keep-me".into(),
                kind: "rectangle".into(),
                page: 0,
                points: vec![Pt { x: 80.0, y: 80.0 }, Pt { x: 200.0, y: 180.0 }],
                color: "#ff0000".into(),
                ..Default::default()
            }],
            ..sample_payload()
        };
        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, annotated.to_str().unwrap(), &payload, false).unwrap();
        let path = Some(annotated.to_str().unwrap().to_string());
        // PDF user space, y up — the region tools take what pdf.js's
        // `convertToPdfPoint` hands them. The markup this covers is at view
        // (80,80)-(200,180) on a 612x792 page, i.e. user y 612..712.
        let region = [60.0, 532.0, 300.0, 732.0];

        let content_of = |out: &crate::pdf::SnapshotOut| {
            let d = Document::load_mem(&out.pdf).unwrap();
            let p = *d.get_pages().get(&1).unwrap();
            let raw = d.get_page_content(p).unwrap();
            (String::from_utf8_lossy(&raw).to_string(), d)
        };

        // 1. nothing extra: the page content only
        let plain = crate::pdf::snapshot_region_bytes(path.clone(), None, 0, region, None).unwrap();
        let (plain_ops, _) = content_of(&plain);
        assert!(!plain_ops.contains("/FxMarkups"), "markups appeared without being asked for");
        assert!(!plain_ops.contains("/FxAn1"), "annotations appeared without being asked for");

        // 2. markups only
        let with_marks = crate::pdf::snapshot_region_bytes(
            path.clone(),
            None,
            0,
            region,
            Some(crate::pdf::SnapshotInclude { markups: payload.markups.clone(), calibrations: serde_json::json!([]), annotations: false }),
        )
        .unwrap();
        let (mark_ops, mark_doc) = content_of(&with_marks);
        assert!(mark_ops.contains("/FxMarkups Do"), "the markup layer was not drawn: {mark_ops}");
        assert!(with_marks.ops > plain.ops, "including a markup did not count as content");
        // the markup form carries its own fonts, so it cannot collide with the page's
        let xo = mark_doc
            .get_dictionary(*mark_doc.get_pages().get(&1).unwrap())
            .unwrap()
            .get(b"Resources")
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"XObject")
            .unwrap()
            .as_dict()
            .unwrap()
            .clone();
        let form_id = xo.get(b"FxMarkups").unwrap().as_reference().unwrap();
        let Object::Stream(form) = mark_doc.get_object(form_id).unwrap() else { panic!("not a form") };
        assert!(form.dict.get(b"Resources").unwrap().as_dict().unwrap().get(b"Font").is_ok(), "markup form has no fonts of its own");

        // 3. annotations only — the saved copy of the same markup is drawn
        let with_annots = crate::pdf::snapshot_region_bytes(
            path.clone(),
            None,
            0,
            region,
            Some(crate::pdf::SnapshotInclude { markups: vec![], calibrations: serde_json::json!([]), annotations: true }),
        )
        .unwrap();
        let (annot_ops, _) = content_of(&with_annots);
        assert!(annot_ops.contains("/FxAn1 Do"), "the annotation layer was not drawn: {annot_ops}");

        // 4. both — the markup must NOT be painted twice, once per source. /NM
        //    is how the annotation is recognised as the markup we already have.
        let both = crate::pdf::snapshot_region_bytes(
            path,
            None,
            0,
            region,
            Some(crate::pdf::SnapshotInclude { markups: payload.markups.clone(), calibrations: serde_json::json!([]), annotations: true }),
        )
        .unwrap();
        let (both_ops, _) = content_of(&both);
        assert!(both_ops.contains("/FxMarkups Do"), "markup layer missing when both are on");
        assert!(!both_ops.contains("/FxAn1 Do"), "the markup was painted twice — once as a markup, once as its own annotation");
    }

    /// A form XObject with no `/Resources` of its own inherits the page's, so a
    /// font only *it* names is still live. Pruning has to walk into the form to
    /// see that, or the capture keeps the form and loses its font.
    #[test]
    fn snapshot_keeps_resources_a_nested_form_inherits() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src_path = dir.join("inherit_src.pdf");

        // page draws only /Fm1; the text inside it is what names /F1
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(Object::Dictionary(
            dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica" },
        ));
        let unused_font = doc.add_object(Object::Dictionary(
            dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Courier" },
        ));
        // no /Resources on the form: /F1 must come from the page
        let form_id = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Form",
                "BBox" => vec![0.into(), 0.into(), 300.into(), 300.into()],
            },
            b"BT /F1 24 Tf 20 100 Td (inside the form) Tj ET".to_vec(),
        )));
        let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, b"q 1 0 0 1 40 500 cm /Fm1 Do Q".to_vec())));
        let page = dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => Object::Dictionary(dictionary! {
                "Font" => Object::Dictionary(dictionary! { "F1" => Object::Reference(font_id), "F9" => Object::Reference(unused_font) }),
                "XObject" => Object::Dictionary(dictionary! { "Fm1" => Object::Reference(form_id) }),
            }),
            "Contents" => Object::Reference(content_id),
        };
        let page_ref = doc.add_object(Object::Dictionary(page));
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![Object::Reference(page_ref)], "Count" => 1i64 }),
        );
        let catalog = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
        doc.trailer.set("Root", Object::Reference(catalog));
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        std::fs::write(&src_path, &bytes).unwrap();

        // capture the area the form is drawn in, in PDF user space (y up): the
        // form is placed at 40,500 and paints its text 100 above that
        let out = crate::pdf::snapshot_region_bytes(Some(src_path.to_str().unwrap().to_string()), None, 0, [30.0, 492.0, 400.0, 792.0], None).unwrap();
        let snap = Document::load_mem(&out.pdf).unwrap();
        let sp = *snap.get_pages().get(&1).unwrap();
        let res = snap.get_dictionary(sp).unwrap().get(b"Resources").unwrap().as_dict().unwrap();
        let fonts = res.get(b"Font").expect("the form's inherited font must survive").as_dict().unwrap();
        assert!(fonts.get(b"F1").is_ok(), "pruning dropped the font the nested form inherits");
        assert!(fonts.get(b"F9").is_err(), "pruning kept a font nothing references");
        assert!(res.get(b"XObject").unwrap().as_dict().unwrap().get(b"Fm1").is_ok(), "the form itself was dropped");
    }

    /// A polygon snapshot captures only what is encased inside the polygon —
    /// dropping content and resources sitting in the cutaway corner of its
    /// bounding box — and writes a top-level `W* n` clipping path so straddling
    /// geometry stops cleanly at the polygon's edges.
    #[test]
    fn snapshot_polygon_clips_and_excludes_cutaway_content() {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let f1 = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica", "Encoding" => "WinAnsiEncoding",
        }));
        let f2 = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Courier", "Encoding" => "WinAnsiEncoding",
        }));
        // L-shaped polygon occupies [100..300, 100..300] minus [200..300, 200..300].
        // Draw content inside the L, content in the cutaway corner (using /F2),
        // and a horizontal line straddling the L.
        let ops = concat!(
            "120 120 40 40 re f\n",
            "BT /F1 12 Tf 110 150 Td (INSIDE) Tj ET\n",
            "220 220 40 40 re f\n",
            "BT /F2 12 Tf 220 250 Td (CUTAWAY) Tj ET\n",
            "50 150 m 350 150 l S\n",
        );
        let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, ops.as_bytes().to_vec())));
        let page_ref = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => Object::Dictionary(dictionary! {
                "Font" => Object::Dictionary(dictionary! { "F1" => Object::Reference(f1), "F2" => Object::Reference(f2) }),
            }),
            "Contents" => Object::Reference(content_id),
        }));
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![Object::Reference(page_ref)], "Count" => 1i64 }),
        );
        let catalog = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
        doc.trailer.set("Root", Object::Reference(catalog));
        doc.max_id = doc.objects.keys().map(|k| k.0).max().unwrap_or(1);
        let mut pdf = Vec::new();
        doc.save_to(&mut pdf).unwrap();

        let l_poly = [[100.0, 100.0], [300.0, 100.0], [300.0, 200.0], [200.0, 200.0], [200.0, 300.0], [100.0, 300.0]];
        let out = crate::pdf::snapshot_polygon_bytes(None, Some(pdf), 0, &l_poly, None).unwrap();
        assert!((out.width - 200.0).abs() < 0.01 && (out.height - 200.0).abs() < 0.01, "unexpected size: {}x{}", out.width, out.height);
        assert!(out.ops >= 3, "expected inside rect + text + straddling line, got {}", out.ops);

        let snap_ops = content_of(&out.pdf);
        let clip_pos = snap_ops.find("W*").expect("polygon snapshot must emit a W* clip path");
        let cm_pos = snap_ops.find("cm").expect("polygon snapshot must translate to origin");
        assert!(clip_pos < cm_pos, "polygon clip should sit in snapshot [0..w, 0..h] before cm:\n{snap_ops}");
        assert!(snap_ops.contains("INSIDE"), "text inside polygon was lost:\n{snap_ops}");
        assert!(snap_ops.contains("120 120 40 40 re"), "rect inside polygon was lost:\n{snap_ops}");
        assert!(snap_ops.contains("50 150 m"), "straddling line was lost:\n{snap_ops}");
        assert!(!snap_ops.contains("CUTAWAY"), "text in cutaway corner survived:\n{snap_ops}");
        assert!(!snap_ops.contains("220 220 40 40 re"), "rect in cutaway corner survived:\n{snap_ops}");

        let snap_doc = Document::load_mem(&out.pdf).unwrap();
        let sp = *snap_doc.get_pages().get(&1).unwrap();
        let fonts = snap_doc
            .get_dictionary(sp)
            .unwrap()
            .get(b"Resources")
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"Font")
            .unwrap()
            .as_dict()
            .unwrap();
        assert!(fonts.get(b"F1").is_ok(), "live font /F1 was pruned");
        assert!(fonts.get(b"F2").is_err(), "cutaway-only font /F2 should have been pruned");
    }

    /// A polygon over empty space (even if its bounding box overlaps content in
    /// the cutaway corner) or a degenerate/collinear polygon captures 0 ops.
    #[test]
    fn snapshot_polygon_empty_and_degenerate() {
        let pdf = make_content_pdf(b"220 220 40 40 re f BT /F1 12 Tf 220 250 Td (OUTSIDE) Tj ET");
        let l_poly = [[100.0, 100.0], [300.0, 100.0], [300.0, 200.0], [200.0, 200.0], [200.0, 300.0], [100.0, 300.0]];
        let empty = crate::pdf::snapshot_polygon_bytes(None, Some(pdf.clone()), 0, &l_poly, None).unwrap();
        assert_eq!(empty.ops, 0, "content only in the cutaway corner must not count as inside");

        let collinear = [[100.0, 100.0], [200.0, 200.0], [300.0, 300.0]];
        let degen = crate::pdf::snapshot_polygon_bytes(None, Some(pdf.clone()), 0, &collinear, None).unwrap();
        assert_eq!(degen.ops, 0, "collinear polygon must capture 0 ops");

        let too_few = [[100.0, 100.0], [200.0, 200.0]];
        let small = crate::pdf::snapshot_polygon_bytes(None, Some(pdf), 0, &too_few, None).unwrap();
        assert_eq!(small.ops, 0, "2-point polygon must capture 0 ops");
    }

    /// Polygon text filtering splits a single text show operator along a
    /// diagonal edge, keeping glyphs whose centres are inside and dropping the rest.
    #[test]
    fn snapshot_polygon_splits_text_across_diagonal() {
        // Helvetica 12pt at (72, 700): "HELLO" centres end at x≈106.7, "WORLD"
        // starts at x≈120.3, all at y≈704. The triangle's bounding box covers the
        // entire string [60..160], while its hypotenuse cuts y=704 at x=110.
        let pdf = make_content_pdf(b"BT /F1 12 Tf 72 700 Td (HELLO WORLD) Tj ET");
        let tri = [[60.0, 690.0], [160.0, 690.0], [60.0, 718.0]];
        let out = crate::pdf::snapshot_polygon_bytes(None, Some(pdf), 0, &tri, None).unwrap();
        let snap_ops = content_of(&out.pdf);
        assert!(snap_ops.contains("HELLO"), "word inside triangle was dropped:\n{snap_ops}");
        assert!(!snap_ops.contains("WORLD"), "word outside diagonal edge survived:\n{snap_ops}");
    }

    /// Polygon snapshot respects `/Rotate`, filters annotations against the
    /// polygon rather than its bounding box, clips markups + annotations under
    /// the same top-level `W* n`, and survives `import_snapshot_form`.
    #[test]
    fn snapshot_polygon_markups_annotations_and_rotation() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let annotated = dir.join("poly_rot_annot.pdf");

        // Build a 1-page PDF with /Rotate 90 and two saved annotations:
        // one inside the L-polygon and one in its cutaway corner.
        let mut base = Document::load_mem(&make_pdf(1)).unwrap();
        let page_id = *base.get_pages().get(&1).unwrap();
        if let Ok(Object::Dictionary(d)) = base.get_object_mut(page_id) {
            d.set("Rotate", Object::Integer(90));
        }
        let pbox = crate::annotate::PageBox::size(612.0, 792.0);
        let in_markup = Markup {
            id: "annot-in".into(),
            kind: "rectangle".into(),
            page: 0,
            points: vec![Pt { x: 120.0, y: 120.0 }, Pt { x: 160.0, y: 160.0 }],
            color: "#ff0000".into(),
            ..Default::default()
        };
        let cut_markup = Markup {
            id: "annot-cut".into(),
            kind: "rectangle".into(),
            page: 0,
            points: vec![Pt { x: 220.0, y: 220.0 }, Pt { x: 260.0, y: 260.0 }],
            color: "#00ff00".into(),
            ..Default::default()
        };
        let payload = SavePayload { markups: vec![in_markup.clone(), cut_markup], ..sample_payload() };
        apply_payload_and_save(base, annotated.to_str().unwrap(), &payload, false).unwrap();

        // L-shaped polygon in view space covering [100..350, 100..300] minus [200..350, 200..300]
        // (width 250, height 200 in view space -> swapped to 200x250 in user space).
        let view_poly = [
            Pt { x: 100.0, y: 100.0 },
            Pt { x: 350.0, y: 100.0 },
            Pt { x: 350.0, y: 200.0 },
            Pt { x: 200.0, y: 200.0 },
            Pt { x: 200.0, y: 300.0 },
            Pt { x: 100.0, y: 300.0 },
        ];
        let user_poly: Vec<[f64; 2]> = view_poly
            .iter()
            .map(|pt| {
                let (ux, uy) = crate::annotate::to_pdf(pt, 90, pbox);
                [ux, uy]
            })
            .collect();

        // 1. Annotations only: only the one inside the L-polygon is captured (not the cutaway one).
        let out = crate::pdf::snapshot_polygon_bytes(
            Some(annotated.to_str().unwrap().to_string()),
            None,
            0,
            &user_poly,
            Some(crate::pdf::SnapshotInclude { markups: vec![], calibrations: serde_json::json!([]), annotations: true }),
        )
        .unwrap();
        assert!((out.width - 250.0).abs() < 0.01 && (out.height - 200.0).abs() < 0.01, "rotated size mismatch: {}x{}", out.width, out.height);
        let snap_doc = Document::load_mem(&out.pdf).unwrap();
        let sp = *snap_doc.get_pages().get(&1).unwrap();
        assert_eq!(snap_doc.get_dictionary(sp).unwrap().get(b"Rotate").unwrap().as_i64().unwrap(), 90);
        let ops = content_of(&out.pdf);
        assert!(ops.contains("W*"), "polygon clip missing");
        assert!(ops.contains("/FxAn1 Do"), "annotation inside polygon missing:\n{ops}");
        assert!(!ops.contains("/FxAn2 Do"), "annotation in cutaway corner should have been skipped:\n{ops}");

        // 2. Markups + annotations: markup layer is drawn under the clip, and its
        //    matching annotation is skipped rather than drawn twice.
        let both = crate::pdf::snapshot_polygon_bytes(
            Some(annotated.to_str().unwrap().to_string()),
            None,
            0,
            &user_poly,
            Some(crate::pdf::SnapshotInclude { markups: vec![in_markup], calibrations: serde_json::json!([]), annotations: true }),
        )
        .unwrap();
        let both_ops = content_of(&both.pdf);
        let clip_at = both_ops.find("W*").expect("polygon clip missing");
        let mark_at = both_ops.find("/FxMarkups Do").expect("markup layer missing");
        assert!(clip_at < mark_at, "markup layer must draw after polygon clip:\n{both_ops}");
        assert!(!both_ops.contains("/FxAn1 Do"), "included markup must not be painted twice via /FxAn1:\n{both_ops}");

        // 3. Import as Form XObject (save/flatten path) preserves the polygon clip.
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&out.pdf);
        let data_url = format!("data:application/pdf;base64,{b64}");
        let mut target = Document::load_mem(&make_pdf(1)).unwrap();
        let form_id = crate::pdf::import_snapshot_form(&mut target, &data_url).unwrap().expect("snapshot form");
        let Object::Stream(form) = target.get_object(form_id).unwrap() else { panic!("expected stream") };
        let form_bytes = form.decompressed_content().unwrap_or_else(|_| form.content.clone());
        let form_ops = String::from_utf8_lossy(&form_bytes);
        assert!(form_ops.contains("W*"), "imported Form XObject lost polygon clip:\n{form_ops}");
    }

    #[test]
    fn erase_removes_only_the_region() {
        let Some(real_pdf) = sample_real_pdf() else {
            eprintln!("FOENIX_SAMPLE_PDF unset — skipping");
            return;
        };
        let path = Some(real_pdf.clone());
        let doc = Document::load(&real_pdf).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        let (pw, ph) = crate::pdf::page_media_size_pub(&doc, page_id);
        let before = marking_ops(&doc, 1);

        // erase the top-left quadrant (frontend coords: top-left origin, y down)
        let res = crate::pdf::erase_region_bytes(path.clone(), None, 0, [0.0, 0.0, pw / 2.0, ph / 2.0]).unwrap();
        let erased = Document::load_mem(&bytes_of(res)).unwrap();
        let after = marking_ops(&erased, 1);
        assert!(after < before, "erase removed nothing ({before} -> {after})");
        assert!(after > 0, "erase took the whole page out ({before} -> {after})");
        assert_eq!(erased.get_pages().len(), doc.get_pages().len(), "erase must not change the page set");

        // erasing nothing leaves the markings intact
        let none = crate::pdf::erase_region_bytes(path.clone(), None, 0, [-50.0, -50.0, -10.0, -10.0]).unwrap();
        let untouched = Document::load_mem(&bytes_of(none)).unwrap();
        assert_eq!(marking_ops(&untouched, 1), before, "an off-page region changed the content");

        // erasing everything leaves a valid, empty page
        let all = crate::pdf::erase_region_bytes(path, None, 0, [0.0, 0.0, pw, ph]).unwrap();
        let blank = Document::load_mem(&bytes_of(all)).unwrap();
        assert!(marking_ops(&blank, 1) < before / 10, "full-page erase left content behind");
        assert_eq!(blank.get_pages().len(), doc.get_pages().len());
    }

    /// Erase a region of a page built from `ops`, and give back the content
    /// stream it leaves behind.
    fn erased_content(ops: &[u8], rect: [f64; 4]) -> String {
        let pdf = make_content_pdf(ops);
        content_of(&bytes_of(crate::pdf::erase_region_bytes(None, Some(pdf), 0, rect).unwrap()))
    }

    /// A marking is not all-or-nothing: a line that runs through the region
    /// loses the span inside it and keeps the rest.
    ///
    /// This is the bug the tool was reported with — "it erases pieces of the PDF
    /// outside the selection area". A grid line runs the width of the sheet and
    /// a wall runs the length of the building, so deciding a whole path by
    /// whether it *touches* the region took out metres of drawing for a 50mm
    /// square.
    #[test]
    fn erase_cuts_a_line_where_it_leaves_the_region() {
        let out = erased_content(b"20 400 m 580 400 l S", [200.0, 380.0, 260.0, 420.0]);
        assert!(out.contains("20 400 m") && out.contains("580 400 l"), "the line was thrown away whole: {out}");
        assert!(strokes(&out), "the line stopped painting altogether: {out}");
        assert!(out.contains("W*"), "the span inside the region is still painted — no clip was written: {out}");
    }

    /// A content stream comes back one operator to a line, so a paint operator is
    /// a line of its own — `contains("S")` would match the `S` in `/Fm1` or in a
    /// string just as happily.
    fn strokes(content: &str) -> bool {
        content.lines().any(|l| l.trim() == "S")
    }

    /// …and a path the region only shares a *bounding box* with is not touched at
    /// all. A diagonal across the sheet has a box that covers the sheet; testing
    /// the box erases it from anywhere.
    #[test]
    fn erase_leaves_a_path_the_region_only_shares_a_box_with() {
        let out = erased_content(b"0 0 m 500 500 l S", [0.0, 400.0, 100.0, 500.0]);
        assert!(out.contains("0 0 m") && out.contains("500 500 l") && strokes(&out), "the diagonal went: {out}");
        assert!(!out.contains("W*"), "an untouched path should not be clipped: {out}");
    }

    /// What is wholly inside is still *deleted*, not clipped — Erase is a
    /// removal, and for everything the user actually selected it stays one.
    #[test]
    fn erase_deletes_what_is_wholly_inside() {
        let out = erased_content(b"100 100 m 150 150 l S", [50.0, 50.0, 200.0, 200.0]);
        assert!(!out.contains("150 150"), "the geometry is still in the file: {out}");
        assert!(!out.contains("W*"), "a marking wholly inside needs no clip: {out}");
    }

    /// Text is cut glyph by glyph. A line of text is one operator, and a note or
    /// a dimension string easily runs past the region someone dragged over one
    /// word of it.
    ///
    /// The glyphs that go are gone from the file — the one kind of marking that
    /// can be cut in half and still be a removal — and the ones that stay do not
    /// move, because each dropped glyph leaves a `TJ` number worth its advance.
    #[test]
    fn erase_splits_a_text_run_at_the_region_edge() {
        // Helvetica 12pt: "HELLO " is ~42.7pt wide, so the region covers WORLD
        let out = erased_content(b"BT /F1 12 Tf 72 700 Td (HELLO WORLD) Tj ET", [116.0, 690.0, 300.0, 715.0]);
        assert!(out.contains("HELLO"), "the words outside the region went with the ones inside: {out}");
        assert!(!out.contains("WORLD"), "the word inside the region is still in the file: {out}");
        assert!(out.contains("TJ"), "the run must keep its advance so the rest of the line does not shift: {out}");

        // the other half of the same line: erasing the first word keeps the second
        let out = erased_content(b"BT /F1 12 Tf 72 700 Td (HELLO WORLD) Tj ET", [60.0, 690.0, 110.0, 715.0]);
        assert!(out.contains("WORLD") && !out.contains("HELLO"), "the split went the wrong way: {out}");
    }

    /// Text only *near* the region stays. A glyph used to go if its
    /// ascent-to-descent box touched the region at all, so a box drawn snug
    /// round one line of a note took the descenders' worth of the line above
    /// with it, and the letter beside the edge went too. Now a glyph is the
    /// region's when its centre is.
    #[test]
    fn erase_leaves_text_that_only_brushes_the_region() {
        // 12pt lines 14pt apart; the region hugs the middle line (baseline 686)
        let lines = b"BT /F1 12 Tf 72 700 Td (ABOVE) Tj 0 -14 Td (MIDDLE) Tj 0 -14 Td (BELOW) Tj ET";
        let out = erased_content(lines, [60.0, 684.0, 200.0, 697.0]);
        assert!(!out.contains("MIDDLE"), "the line inside the region is still in the file: {out}");
        assert!(out.contains("ABOVE"), "the line above went because its descent box reached the region: {out}");
        assert!(out.contains("BELOW"), "the line below went because its ascent box reached the region: {out}");

        // H is 8.7pt wide: a region ending 2pt into it leaves it, one past its
        // middle takes it and nothing else
        let out = erased_content(b"BT /F1 12 Tf 72 700 Td (HELLO) Tj ET", [60.0, 690.0, 74.0, 715.0]);
        assert!(out.contains("(HELLO)"), "2pt of the H is not the letter: {out}");
        let out = erased_content(b"BT /F1 12 Tf 72 700 Td (HELLO) Tj ET", [60.0, 690.0, 79.0, 715.0]);
        assert!(out.contains("(ELLO)") && !out.contains("HELLO"), "most of the H is the H, and only it: {out}");
    }

    /// Turned text is tested by where its letters are, not by the upright box
    /// round each one — at 45° that box is half as big again and reaches
    /// regions the letter never comes near.
    /// A measurement that starts inside a viewport reads in the viewport's scale;
    /// one beside it reads in the page scale — AEC PDF multiple-scale viewports.
    #[test]
    fn measurement_reads_in_the_viewport_it_starts_in() {
        // page at 1/4" = 1'-0" (18 pt a foot); a viewport at 1" = 1'-0" (72 pt a foot)
        let cals = serde_json::json!([
            {"id":"p","page":-1,"label":"1/4\" = 1'-0\"","pdfDistance":18.0,"realDistance":1.0,"unit":"ft"},
            {"id":"v","page":0,"label":"1\" = 1'-0\"","pdfDistance":72.0,"realDistance":1.0,"unit":"ft",
             "viewport":{"x":100.0,"y":100.0,"w":200.0,"h":200.0},"name":"Detail A"}
        ]);
        let line = |x: f64, page: u32| Markup {
            id: "m".into(),
            kind: "measure-length".into(),
            page,
            points: vec![Pt { x, y: 150.0 }, Pt { x: x + 72.0, y: 150.0 }],
            ..Default::default()
        };
        // 72 pt inside the viewport is one foot; outside it, four
        assert_eq!(crate::pdf::compute_label_for(&line(120.0, 0), &cals), "1.00'");
        assert_eq!(crate::pdf::compute_label_for(&line(20.0, 0), &cals), "4.00'");
        // the same spot on another page has no viewport
        assert_eq!(crate::pdf::compute_label_for(&line(120.0, 1), &cals), "4.00'");
    }

    #[test]
    fn erase_leaves_turned_text_beside_the_region() {
        // 45° text starting at (300, 300); the region sits just off its left side
        let out = erased_content(b"BT /F1 20 Tf 0.7071 0.7071 -0.7071 0.7071 300 300 Tm (WWWW) Tj ET", [270.0, 300.0, 296.0, 330.0]);
        assert!(out.contains("WWWW"), "a turned word lost letters to a region beside it: {out}");
    }

    /// A whole sheet is often drawn inside one Form XObject. Measuring a
    /// placement by the unit square made that form either invisible to the tool
    /// or, once the CTM scaled it up, an all-or-nothing marking — so an erase
    /// anywhere on such a page either did nothing or blanked the lot.
    #[test]
    fn erase_clips_a_form_rather_than_dropping_the_page_with_it() {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let form_id = doc.add_object(Object::Stream(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Form",
                "BBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            },
            b"20 20 m 580 760 l S".to_vec(),
        )));
        let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, b"q /Fm1 Do Q".to_vec())));
        let page_ref = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => Object::Dictionary(dictionary! {
                "XObject" => Object::Dictionary(dictionary! { "Fm1" => Object::Reference(form_id) }),
            }),
            "Contents" => Object::Reference(content_id),
        }));
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![Object::Reference(page_ref)], "Count" => 1i64 }),
        );
        let catalog = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
        doc.trailer.set("Root", Object::Reference(catalog));
        doc.max_id = doc.objects.keys().map(|k| k.0).max().unwrap_or(1);
        let mut pdf = Vec::new();
        doc.save_to(&mut pdf).unwrap();

        // a small region in the middle of the sheet
        let out = content_of(&bytes_of(crate::pdf::erase_region_bytes(None, Some(pdf.clone()), 0, [280.0, 380.0, 340.0, 420.0]).unwrap()));
        assert!(out.contains("/Fm1 Do"), "the whole sheet went for a region in the middle of it: {out}");
        assert!(out.contains("W*"), "the region was left painting inside the form: {out}");

        // and a region that covers the form takes it out of the file entirely
        let all = content_of(&bytes_of(crate::pdf::erase_region_bytes(None, Some(pdf), 0, [0.0, 0.0, 612.0, 792.0]).unwrap()));
        assert!(!all.contains("/Fm1 Do"), "a form wholly inside the region should be dropped, not clipped: {all}");
    }

    /// Snapshot and erase are complements: what one keeps, the other removes.
    #[test]
    fn snapshot_and_erase_partition_the_page() {
        let Some(real_pdf) = sample_real_pdf() else {
            return;
        };
        let path = Some(real_pdf.clone());
        let doc = Document::load(&real_pdf).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        let (pw, ph) = crate::pdf::page_media_size_pub(&doc, page_id);
        let before = marking_ops(&doc, 1);
        let region = [pw * 0.1, ph * 0.1, pw * 0.6, ph * 0.6];

        let snap = crate::pdf::snapshot_region_bytes(path.clone(), None, 0, region, None).unwrap();
        let erased = Document::load_mem(&bytes_of(crate::pdf::erase_region_bytes(path, None, 0, region).unwrap())).unwrap();
        let left = marking_ops(&erased, 1);
        // every marking is either captured or left behind; overlap at the border
        // means the split is not exact, so allow a small margin
        let diff = (snap.ops + left) as i64 - before as i64;
        assert!(diff.abs() <= (before / 20) as i64, "snapshot {} + remaining {left} != {before}", snap.ops);
    }

    /// An erase off the engine's cached parse must produce exactly what an erase
    /// that re-read the file produces.
    ///
    /// This is the whole safety case for `doccache.rs`. The cached path is the
    /// one the app actually takes from the second erase onward, and it is the one
    /// with no bytes to check itself against — if a cached document could drift
    /// from the bytes the frontend holds for it, an erase would quietly come out
    /// against content the user is not looking at.
    #[test]
    fn a_cached_document_erases_to_the_same_result_as_a_cold_one() {
        let pdf = make_tagged_pdf("C", 2, false);
        let region = [0.0, 0.0, 200.0, 400.0];

        let cold = bytes_of(crate::pdf::erase_region_bytes(None, Some(pdf.clone()), 0, region).unwrap());

        // the same sequence the command runs: hold the parse, take it back out,
        // erase in place
        let cache = crate::doccache::DocCache::default();
        cache.put("k", Document::load_mem(&pdf).unwrap());
        let mut doc = cache.take("k").expect("the cache should be holding it");
        crate::pdf::erase_in_doc(&mut doc, 0, region).unwrap();
        let mut warm = Vec::new();
        doc.save_to(&mut warm).unwrap();

        assert_eq!(content_of(&warm), content_of(&cold), "a cached erase drifted from a cold one");
        assert_eq!(page_tags(&Document::load_mem(&warm).unwrap()), page_tags(&Document::load_mem(&cold).unwrap()));
    }

    /// Taking a document out is what makes a failed command safe: the entry is
    /// gone, so the next call re-reads rather than finding a half-edited parse.
    #[test]
    fn the_cache_hands_a_document_over_rather_than_lending_it() {
        let cache = crate::doccache::DocCache::default();
        cache.put("a", Document::load_mem(&make_tagged_pdf("A", 1, false)).unwrap());
        assert!(cache.take("a").is_some());
        assert!(cache.take("a").is_none(), "a taken document must not still be held");

        cache.put("b", Document::load_mem(&make_tagged_pdf("B", 1, false)).unwrap());
        cache.release("b");
        assert!(cache.take("b").is_none(), "release must drop the entry");

        // and a key nobody put anything under is a miss the frontend can retry
        let err = crate::pdf::take_doc(&cache, &Some("nope".into()), &None, &None).unwrap_err();
        assert_eq!(err, crate::doccache::CACHE_MISS);
    }

    /// Repeated erases on one page must not leave the replaced streams behind.
    ///
    /// They used to: the rewrite added a stream and re-pointed `/Contents`, and
    /// the old one stayed in the file forever — written out by every save, parsed
    /// by every load. Five passes over a page meant five copies of that page's
    /// operators riding along, which is why the tool got slower the more it was
    /// used.
    #[test]
    fn repeated_erases_do_not_pile_up_dead_content_streams() {
        let pdf = make_tagged_pdf("E", 3, false);
        let streams = |d: &Document| d.objects.values().filter(|o| matches!(o, Object::Stream(_))).count();
        let start = streams(&Document::load_mem(&pdf).unwrap());

        let mut cur = pdf;
        for _ in 0..4 {
            cur = bytes_of(crate::pdf::erase_region_bytes(None, Some(cur), 0, [0.0, 0.0, 50.0, 50.0]).unwrap());
        }
        let after = Document::load_mem(&cur).unwrap();
        assert_eq!(streams(&after), start, "each erase left its predecessor's stream in the file");
        // the other pages still draw what they always drew
        assert_eq!(page_tags(&after).len(), 3);
    }

    /// A content stream two pages share is not the erased page's to delete.
    #[test]
    fn erasing_keeps_a_content_stream_another_page_is_using() {
        let mut doc = Document::with_version("1.4");
        let pages_id = doc.new_object_id();
        let shared = doc.add_object(Object::Stream(Stream::new(dictionary! {}, b"0 0 20 20 re f\n".to_vec())));
        let page = |d: &mut Document| {
            d.add_object(Object::Dictionary(dictionary! {
                "Type" => "Page",
                "Parent" => Object::Reference(pages_id),
                "MediaBox" => vec![0.into(), 0.into(), 300.into(), 300.into()],
                "Contents" => Object::Reference(shared),
            }))
        };
        let (p1, p2) = (page(&mut doc), page(&mut doc));
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![Object::Reference(p1), Object::Reference(p2)],
                "Count" => 2i64,
            }),
        );
        let catalog = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
        doc.trailer.set("Root", Object::Reference(catalog));
        let mut src = Vec::new();
        doc.save_to(&mut src).unwrap();

        let erased = Document::load_mem(&bytes_of(crate::pdf::erase_region_bytes(None, Some(src), 0, [0.0, 0.0, 100.0, 100.0]).unwrap())).unwrap();
        let ids: Vec<_> = erased.get_pages().values().copied().collect();
        assert!(erased.get_page_content(ids[0]).unwrap().is_empty(), "page 1 should have lost its square");
        let second = String::from_utf8_lossy(&erased.get_page_content(ids[1]).unwrap()).to_string();
        assert!(second.contains("re"), "page 2 lost the stream it was sharing: {second:?}");
    }

    #[test]
    fn reorder_rejects_a_stale_page_count() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("stale.pdf");
        std::fs::write(&src, make_tagged_pdf("S", 6, false)).unwrap();
        let path = Some(src.to_str().unwrap().to_string());

        // caller thinks there are 7 pages (e.g. one was just pasted in memory)
        let err = match page_op(path.clone(), None, PageOp::Reorder { order: (0..7).collect() }) {
            Ok(_) => panic!("a stale page count must not be accepted"),
            Err(e) => e,
        };
        assert!(err.contains("needs all 6 pages, got 7"), "unexpected error: {err}");

        // and the matching permutation still works on the same file
        let ok = page_op(path, None, PageOp::Reorder { order: vec![0, 1, 2, 3, 5, 4] }).unwrap();
        let doc = Document::load_mem(&bytes_of(ok)).unwrap();
        assert_eq!(page_tags(&doc), vec!["S0", "S1", "S2", "S3", "S5", "S4"]);
    }

    #[test]
    fn reorder_preserves_inherited_attributes() {
        // MediaBox/Resources on the Pages node only: flattening the tree drops
        // that node, so they must be copied onto each page first.
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("inherit.pdf");
        std::fs::write(&src, make_tagged_pdf("I", 3, true)).unwrap();
        let path = Some(src.to_str().unwrap().to_string());

        let res = page_op(path, None, PageOp::Reorder { order: vec![2, 0, 1] }).unwrap();
        let doc = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(page_tags(&doc), vec!["I2", "I0", "I1"]);
        for id in doc.get_pages().values() {
            let d = doc.get_dictionary(*id).unwrap();
            assert!(d.get(b"MediaBox").is_ok(), "MediaBox lost when the tree was flattened");
            assert!(d.get(b"Resources").is_ok(), "Resources lost when the tree was flattened");
        }
    }

    #[test]
    fn insert_pages_between_documents() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("target.pdf");
        std::fs::write(&target, make_tagged_pdf("T", 3, false)).unwrap();
        let path = Some(target.to_str().unwrap().to_string());
        let source = make_tagged_pdf("S", 4, false);

        // paste source page 2 into the middle of the target (before page index 1)
        let res = insert_pages(path.clone(), None, None, Some(source.clone()), vec![2], 1).unwrap();
        let doc = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(doc.get_pages().len(), 4);
        assert_eq!(page_tags(&doc), vec!["T0", "S2", "T1", "T2"]);

        // at the front, at the end, and past the end (clamped)
        let front = Document::load_mem(&bytes_of(
            insert_pages(path.clone(), None, None, Some(source.clone()), vec![0], 0).unwrap(),
        ))
        .unwrap();
        assert_eq!(page_tags(&front), vec!["S0", "T0", "T1", "T2"]);
        let back = Document::load_mem(&bytes_of(
            insert_pages(path.clone(), None, None, Some(source.clone()), vec![3], 3).unwrap(),
        ))
        .unwrap();
        assert_eq!(page_tags(&back), vec!["T0", "T1", "T2", "S3"]);
        let clamped = Document::load_mem(&bytes_of(
            insert_pages(path.clone(), None, None, Some(source.clone()), vec![1], 99).unwrap(),
        ))
        .unwrap();
        assert_eq!(page_tags(&clamped), vec!["T0", "T1", "T2", "S1"]);

        // several pages at once keep their source order
        let multi = Document::load_mem(&bytes_of(
            insert_pages(path.clone(), None, None, Some(source.clone()), vec![0, 2], 2).unwrap(),
        ))
        .unwrap();
        assert_eq!(page_tags(&multi), vec!["T0", "T1", "S0", "S2", "T2"]);

        // the pasted page keeps working when its source inherited its attributes
        let inherited = make_tagged_pdf("H", 2, true);
        let res = insert_pages(path.clone(), None, None, Some(inherited), vec![1], 0).unwrap();
        let doc = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(page_tags(&doc), vec!["H1", "T0", "T1", "T2"]);
        let first = doc.get_dictionary(*doc.get_pages().get(&1).unwrap()).unwrap();
        assert!(first.get(b"MediaBox").is_ok());
        assert!(first.get(b"Resources").is_ok());

        assert!(insert_pages(path.clone(), None, None, Some(source.clone()), vec![], 0).is_err());
        assert!(insert_pages(path, None, None, Some(source), vec![9], 0).is_err());
    }


    #[test]
    fn create_blank_pdf() {
        let res = crate::pdf::create_pdf(612.0, 792.0, 3).unwrap();
        let doc = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(doc.get_pages().len(), 3);
        let p1 = doc.get_dictionary(*doc.get_pages().get(&1).unwrap()).unwrap();
        let mb = p1.get(b"MediaBox").unwrap().as_array().unwrap();
        let num = |o: &Object| match o {
            Object::Integer(i) => *i as f64,
            Object::Real(r) => *r as f64,
            _ => panic!("expected number"),
        };
        assert_eq!(num(&mb[2]), 612.0);
        assert_eq!(num(&mb[3]), 792.0);

        // invalid sizes rejected
        assert!(crate::pdf::create_pdf(0.0, 792.0, 1).is_err());
        assert!(crate::pdf::create_pdf(612.0, 99999.0, 1).is_err());
        // page count clamped to >= 1
        let res = crate::pdf::create_pdf(612.0, 792.0, 0).unwrap();
        assert_eq!(Document::load_mem(&bytes_of(res)).unwrap().get_pages().len(), 1);
    }

    /// A freehand stroke must save as an /Ink annotation carrying *one* stroke
    /// in /InkList (an array of arrays — not the flat /Vertices list every other
    /// multi-point markup uses), and its appearance must be curved: the screen
    /// draws a quadratic through the midpoints, so a straight-segment appearance
    /// would mean the stroke changed shape the moment it was saved.
    #[test]
    fn pen_saves_as_ink_with_a_curved_appearance() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("pen_src.pdf");
        let out = dir.join("pen_out.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        let stroke = Markup {
            id: "ink1".into(),
            kind: "pen".into(),
            page: 0,
            points: (0..12)
                .map(|i| Pt { x: 60.0 + i as f64 * 9.0, y: 200.0 + (i as f64 * 0.7).sin() * 20.0 })
                .collect(),
            color: "#1122ff".into(),
            line_width: 2.5,
            ..Default::default()
        };
        let payload = SavePayload { markups: vec![stroke.clone()], ..sample_payload() };
        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, out.to_str().unwrap(), &payload, false).unwrap();

        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let page = *saved.get_pages().get(&1).unwrap();
        let annots = saved
            .get_dictionary(page)
            .unwrap()
            .get(b"Annots")
            .and_then(|o| saved.dereference(o))
            .map(|(_, o)| o.as_array().unwrap().clone())
            .unwrap();
        assert_eq!(annots.len(), 1, "one stroke, one annotation");
        let (_, annot) = saved.dereference(&annots[0]).unwrap();
        let annot = annot.as_dict().unwrap();
        assert_eq!(annot.get(b"Subtype").unwrap().as_name().unwrap(), b"Ink");

        let list = annot.get(b"InkList").unwrap().as_array().unwrap();
        assert_eq!(list.len(), 1, "one markup is one stroke");
        let flat = list[0].as_array().unwrap();
        assert_eq!(flat.len(), stroke.points.len() * 2, "x y per captured point");

        // the appearance stream draws curves, not a chain of `l`
        let ap = annot
            .get(b"AP")
            .and_then(|o| saved.dereference(o))
            .map(|(_, o)| o.as_dict().unwrap().clone())
            .unwrap();
        let (_, n) = saved.dereference(ap.get(b"N").unwrap()).unwrap();
        let stream = n.as_stream().unwrap();
        // an uncompressed appearance has no filter, and lopdf errors rather than
        // handing the raw bytes back
        let raw = stream.decompressed_content().unwrap_or_else(|_| stream.content.clone());
        let content = String::from_utf8_lossy(&raw).to_string();
        let curves = content.split_whitespace().filter(|t| *t == "c").count();
        assert_eq!(curves, stroke.points.len() - 2, "one cubic per interior point");
        assert!(content.split_whitespace().any(|t| t == "S"), "the stroke is painted");

        // and flattening paints the same curve into the page content
        let only_ink = SavePayload { markups: vec![stroke.clone()], ..sample_payload() };
        let res = flatten_selection(None, Some(std::fs::read(&out).unwrap()), only_ink).unwrap();
        let flat_doc = Document::load_mem(&res).unwrap();
        let fpage = *flat_doc.get_pages().get(&1).unwrap();
        let painted = String::from_utf8_lossy(&flat_doc.get_page_content(fpage).unwrap()).to_string();
        assert!(painted.split_whitespace().any(|t| t == "c"), "flattened ink keeps its curves");
    }

    /// Flattening a translucent markup must carry its opacity into the page as
    /// a graphics state. As an annotation the opacity rides on `/CA`, and there
    /// is no annotation left after a flatten — so without this a 45%
    /// highlighter came out solid yellow over the text it was meant to mark.
    /// The state must also be *scoped*: an unbalanced `gs` would make every
    /// markup painted after it on that page translucent as well.
    #[test]
    fn flatten_carries_opacity_as_a_graphics_state() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("alpha_src.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        let mut faint = Markup {
            id: "hl".into(),
            kind: "highlighter".into(),
            page: 0,
            points: vec![Pt { x: 60.0, y: 100.0 }, Pt { x: 200.0, y: 100.0 }, Pt { x: 320.0, y: 104.0 }],
            color: "#ffe066".into(),
            line_width: 12.0,
            opacity: 0.45,
            ..Default::default()
        };
        let solid = Markup { id: "ln".into(), kind: "line".into(), opacity: 1.0, ..faint.clone() };
        faint.id = "hl".into();

        let payload = SavePayload { markups: vec![faint, solid], ..sample_payload() };
        let res = flatten_selection(None, Some(std::fs::read(&src).unwrap()), payload).unwrap();
        let doc = Document::load_mem(&res).unwrap();
        let page = *doc.get_pages().get(&1).unwrap();

        let content = String::from_utf8_lossy(&doc.get_page_content(page).unwrap()).to_string();
        let gs_uses: Vec<&str> = content.split_whitespace().filter(|t| t.starts_with("/FxGs")).collect();
        assert_eq!(gs_uses.len(), 1, "only the translucent markup needs a graphics state");
        let name = gs_uses[0].trim_start_matches('/');

        // the state is in the page's own /ExtGState, and says what it should
        let res_dict = doc
            .get_dictionary(page)
            .unwrap()
            .get(b"Resources")
            .and_then(|o| doc.dereference(o))
            .map(|(_, o)| o.as_dict().unwrap().clone())
            .unwrap();
        let gstates = res_dict
            .get(b"ExtGState")
            .and_then(|o| doc.dereference(o))
            .map(|(_, o)| o.as_dict().unwrap().clone())
            .expect("page carries an /ExtGState");
        let entry = gstates.get(name.as_bytes()).unwrap().as_dict().unwrap();
        assert!((entry.get(b"ca").unwrap().as_float().unwrap() - 0.45).abs() < 1e-4);
        assert!((entry.get(b"CA").unwrap().as_float().unwrap() - 0.45).abs() < 1e-4);

        // and it is scoped: the q that opens it is closed before the next markup
        let at = content.find(&format!("/{name} gs")).unwrap();
        let after = &content[at..];
        assert!(after.contains('Q'), "the graphics state is restored, not left set for what follows");
    }

    /// Helper: the annotation dictionaries on page 1 of a saved file.
    fn annots_of(doc: &Document, page_id: lopdf::ObjectId) -> Vec<lopdf::Dictionary> {
        let refs: Vec<lopdf::ObjectId> = match doc.get_dictionary(page_id).unwrap().get(b"Annots").unwrap() {
            Object::Array(a) => a.iter().filter_map(|o| o.as_reference().ok()).collect(),
            Object::Reference(id) => match doc.get_object(*id).unwrap() {
                Object::Array(a) => a.iter().filter_map(|o| o.as_reference().ok()).collect(),
                _ => vec![],
            },
            _ => vec![],
        };
        refs.iter().map(|r| doc.get_dictionary(*r).unwrap().clone()).collect()
    }

    fn rect_of(annot: &lopdf::Dictionary) -> Vec<f64> {
        match annot.get(b"Rect").unwrap() {
            Object::Array(a) => a
                .iter()
                .map(|o| o.as_float().map(|f| f as f64).or_else(|_| o.as_i64().map(|i| i as f64)).unwrap())
                .collect(),
            _ => panic!("no rect"),
        }
    }

    fn ap_content(doc: &Document, annot: &lopdf::Dictionary) -> String {
        let ap = annot.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let stream = doc.get_object(ap).unwrap().as_stream().unwrap();
        String::from_utf8_lossy(&stream.decompressed_content().unwrap_or_else(|_| stream.content.clone())).to_string()
    }

    /// A markup's own `rotation` must reach the file.
    ///
    /// It was a screen-only transform: the SVG overlay turned the shape and
    /// nothing else did, so a turned rectangle saved, flattened and printed
    /// upright, and every other viewer showed it the way it had been drawn
    /// rather than the way it looked. The turn is written as a `cm` around the
    /// appearance body — a rectangle is two corners, and turning *those* would
    /// come back as the upright box of its own diagonal — and `/Rect` has to
    /// grow to where the turned shape actually lands.
    #[test]
    fn a_turned_markup_is_saved_turned() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("rot_src.pdf");
        let out = dir.join("rot_out.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        // 200x100 box centred on (200,150) in view space, turned a quarter turn:
        // it becomes 100 wide and 200 tall about the same centre.
        let payload = SavePayload {
            markups: vec![Markup {
                id: "r1".into(),
                kind: "rectangle".into(),
                page: 0,
                points: vec![Pt { x: 100.0, y: 100.0 }, Pt { x: 300.0, y: 200.0 }],
                rotation: 90.0,
                line_width: 2.0,
                ..Default::default()
            }],
            ..sample_payload()
        };
        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, out.to_str().unwrap(), &payload, false).unwrap();

        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let page_id = *saved.get_pages().get(&1).unwrap();
        let annot = annots_of(&saved, page_id)
            .into_iter()
            .find(|d| matches!(d.get(b"NM"), Ok(Object::String(s, _)) if s == b"r1"))
            .expect("the rectangle's annotation");

        // view x 150..250, y 50..250 → user space y = 792 - y, plus tight lw/2 pad
        let r = rect_of(&annot);
        let pad = 1.0;
        assert!((r[0] - (150.0 - pad)).abs() < 0.5, "left edge follows the turn: {r:?}");
        assert!((r[2] - (250.0 + pad)).abs() < 0.5, "right edge follows the turn: {r:?}");
        assert!((r[1] - (792.0 - 250.0 - pad)).abs() < 0.5, "bottom edge follows the turn: {r:?}");
        assert!((r[3] - (792.0 - 50.0 + pad)).abs() < 0.5, "top edge follows the turn: {r:?}");

        // and the appearance turns the geometry rather than the geometry being turned
        let ap = ap_content(&saved, &annot);
        assert!(ap.split_whitespace().any(|t| t == "cm"), "the appearance carries the turn: {ap}");
        assert!(ap.contains("re"), "the box is still written as a box");

        // The matrix itself, because a sign error turns the shape the other way
        // and a quarter turn's bounding box cannot tell the two apart. A
        // clockwise turn on screen is anticlockwise in y-up user space, about
        // the pivot (200,150) view = (200,642) user.
        let ops: Vec<&str> = ap.split_whitespace().collect();
        let at = ops.iter().position(|t| *t == "cm").expect("a cm");
        let mtx: Vec<f64> = ops[at - 6..at].iter().map(|t| t.parse().expect("matrix operand")).collect();
        for (got, want) in mtx.iter().zip([0.0, -1.0, 1.0, 0.0, -442.0, 842.0]) {
            assert!((got - want).abs() < 0.01, "turn matrix {mtx:?}");
        }
        // which sends the box's top-left corner (view 100,100 => user 100,692)
        // to where the turned shape's corner lands (view 250,50 => user 250,742)
        let (x, y) = (100.0, 692.0);
        assert!((mtx[0] * x + mtx[2] * y + mtx[4] - 250.0).abs() < 0.01);
        assert!((mtx[1] * x + mtx[3] * y + mtx[5] - 742.0).abs() < 0.01);
    }

    /// A fill has an alpha of its own, and the file has to say so.
    ///
    /// An annotation's `/CA` is one number for the whole appearance, so it
    /// carries the more opaque of the two and the stream scales the other back
    /// down. Without the split there was no way to draw the ordinary thing — a
    /// solid area under a translucent border, or the reverse — and the screen,
    /// which quietly painted every fill at 55% of the outline's opacity, agreed
    /// with the saved file about neither.
    #[test]
    fn a_fill_carries_its_own_alpha() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("fillalpha_src.pdf");
        let out = dir.join("fillalpha_out.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        let payload = SavePayload {
            markups: vec![Markup {
                id: "f1".into(),
                kind: "rectangle".into(),
                page: 0,
                points: vec![Pt { x: 100.0, y: 100.0 }, Pt { x: 300.0, y: 200.0 }],
                color: "#e5484d".into(),
                fill_color: Some("#2563eb".into()),
                opacity: 0.4,
                fill_opacity: Some(1.0),
                ..Default::default()
            }],
            ..sample_payload()
        };
        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, out.to_str().unwrap(), &payload, false).unwrap();

        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let page_id = *saved.get_pages().get(&1).unwrap();
        let annot = annots_of(&saved, page_id)
            .into_iter()
            .find(|d| matches!(d.get(b"NM"), Ok(Object::String(s, _)) if s == b"f1"))
            .expect("the rectangle's annotation");

        // /CA is the more opaque of the two — the solid fill
        assert!((annot.get(b"CA").unwrap().as_float().unwrap() - 1.0).abs() < 1e-4);

        // the stream holds both states and selects each one
        let ap_id = annot.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let stream = saved.get_object(ap_id).unwrap().as_stream().unwrap();
        let gstates = stream
            .dict
            .get(b"Resources")
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"ExtGState")
            .unwrap()
            .as_dict()
            .unwrap()
            .clone();
        let base = gstates.get(b"FxGsAP").expect("the outline's state").as_dict().unwrap();
        assert!((base.get(b"CA").unwrap().as_float().unwrap() - 0.4).abs() < 1e-4, "outline at 40% of a solid /CA");
        let fill = gstates.get(b"FxGsAPFill").expect("the fill's state").as_dict().unwrap();
        assert!((fill.get(b"ca").unwrap().as_float().unwrap() - 1.0).abs() < 1e-4, "the fill stays solid");
        assert!((fill.get(b"CA").unwrap().as_float().unwrap() - 0.4).abs() < 1e-4, "and B still strokes at 40%");

        let ap = String::from_utf8_lossy(&stream.decompressed_content().unwrap_or_else(|_| stream.content.clone())).to_string();
        assert!(ap.contains("/FxGsAP gs"), "the outline's state is selected: {ap}");
        assert!(ap.contains("/FxGsAPFill gs"), "and the fill's is selected around the fill: {ap}");
        // scoped, or the fill's alpha would carry into whatever is drawn next
        let at = ap.find("/FxGsAPFill gs").unwrap();
        assert!(ap[at..].contains('Q'), "the fill's state is restored: {ap}");
    }

    #[test]
    fn merge_and_slipsheet() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.pdf");
        let b = dir.join("b.pdf");
        std::fs::write(&a, make_pdf(2)).unwrap();
        std::fs::write(&b, make_pdf(3)).unwrap();

        let res = crate::pdf::merge_pdfs_sync(vec![a.to_str().unwrap().to_string(), b.to_str().unwrap().to_string()], None).unwrap();
        let merged = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(merged.get_pages().len(), 5);

        let res = crate::pdf::slip_sheet_sync(
            a.to_str().unwrap().to_string(),
            b.to_str().unwrap().to_string(),
            [(0u32, 2u32)].into_iter().collect(),
        )
        .unwrap();
        let slipped = Document::load_mem(&bytes_of(res)).unwrap();
        assert_eq!(slipped.get_pages().len(), 2, "page count unchanged after slip-sheet");
    }

    // ------------------------------------------------ editing the page's content

    /// A page whose content stream is `ops`, with a plain Helvetica as `/F1`.
    fn make_content_pdf(ops: &[u8]) -> Vec<u8> {
        let mut doc = Document::with_version("1.4");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
            "Encoding" => "WinAnsiEncoding",
        }));
        let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, ops.to_vec())));
        let page = dictionary! {
            "Type" => "Page",
            "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => Object::Dictionary(dictionary! { "Font" => Object::Dictionary(dictionary! { "F1" => Object::Reference(font_id) }) }),
            "Contents" => Object::Reference(content_id),
        };
        let page_id = doc.add_object(Object::Dictionary(page));
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![Object::Reference(page_id)], "Count" => 1i64 }),
        );
        let catalog_id = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
        doc.trailer.set("Root", Object::Reference(catalog_id));
        doc.max_id = doc.objects.keys().map(|k| k.0).max().unwrap_or(1);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    fn content_of(pdf: &[u8]) -> String {
        let doc = Document::load_mem(pdf).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        String::from_utf8_lossy(&doc.get_page_content(page_id).unwrap()).to_string()
    }

    fn items(pdf: &[u8], text: bool, paths: bool) -> Vec<crate::content_edit::ItemOut> {
        let doc = Document::load_mem(pdf).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        crate::content_edit::list_items(&doc, page_id, None, text, paths).unwrap()
    }

    /// The listing and the edit must agree about what an index names — they share
    /// `scan`, and this is the test that keeps them sharing it.
    #[test]
    fn content_items_are_enumerated_in_stream_order() {
        let pdf = make_content_pdf(b"10 10 m 100 100 l S 200 200 m 300 300 l S BT /F1 12 Tf 72 720 Td (Hello) Tj ET");
        let all = items(&pdf, true, true);
        assert_eq!(all.len(), 3, "two paths and one text run");
        match &all[0] {
            crate::content_edit::ItemOut::Path { index, subpaths, .. } => {
                assert_eq!(*index, 0);
                assert_eq!(subpaths[0].points, vec![[10.0, 10.0], [100.0, 100.0]]);
            }
            _ => panic!("first item should be a path"),
        }
        match &all[2] {
            crate::content_edit::ItemOut::Text { index, text, .. } => {
                assert_eq!(*index, 2, "text follows both paths");
                assert_eq!(text, "Hello");
            }
            _ => panic!("third item should be text"),
        }
    }

    #[test]
    fn move_path_translates_only_that_run() {
        let pdf = make_content_pdf(b"10 10 m 100 100 l S 200 200 m 300 300 l S");
        let res = crate::pdf::edit_content_bytes(None, Some(pdf), 0, crate::pdf::ContentEdit::MovePath { index: 0, dx: 5.0, dy: -7.0 }).unwrap();
        let out = content_of(&bytes_of(res));
        assert!(out.contains("15") && out.contains("105"), "first run moved: {out}");
        assert!(out.contains("200") && out.contains("300"), "second run untouched: {out}");
    }

    #[test]
    fn move_node_moves_one_anchor() {
        let pdf = make_content_pdf(b"10 10 m 100 100 l 200 10 l S");
        let res = crate::pdf::edit_content_bytes(
            None,
            Some(pdf),
            0,
            crate::pdf::ContentEdit::MoveNode { index: 0, subpath: 0, anchor: 1, x: 150.0, y: 400.0 },
        )
        .unwrap();
        let out = content_of(&bytes_of(res));
        assert!(out.contains("150") && out.contains("400"), "the grabbed node moved: {out}");
        assert!(out.contains("10 10 m"), "the first anchor stayed put: {out}");
        assert!(out.contains("200"), "the last anchor stayed put: {out}");
    }

    /// A rectangle's corners are one operator, so moving one has to expand it
    /// into lines first — otherwise the other three follow and it stays a rect.
    #[test]
    fn move_node_expands_a_rectangle() {
        let pdf = make_content_pdf(b"100 100 200 50 re S");
        let res = crate::pdf::edit_content_bytes(
            None,
            Some(pdf),
            0,
            crate::pdf::ContentEdit::MoveNode { index: 0, subpath: 0, anchor: 2, x: 400.0, y: 400.0 },
        )
        .unwrap();
        let out = content_of(&bytes_of(res));
        assert!(!out.contains(" re"), "the rect operator is gone: {out}");
        assert!(out.contains("400"), "the grabbed corner moved: {out}");
        assert!(out.contains("100 100 m"), "the opposite corner stayed: {out}");
    }

    #[test]
    fn delete_item_stops_the_page_drawing_it() {
        let pdf = make_content_pdf(b"10 10 m 100 100 l S 200 200 m 300 300 l S");
        let res = crate::pdf::edit_content_bytes(None, Some(pdf), 0, crate::pdf::ContentEdit::DeleteItem { index: 0 }).unwrap();
        let out = content_of(&bytes_of(res));
        assert!(!out.contains("10 10 m"), "the deleted run's construction went too: {out}");
        assert!(out.contains("200 200 m"), "the other run survived: {out}");
    }

    /// Deleting a clip would release it and let everything after escape — refused.
    #[test]
    fn delete_refuses_a_clipping_path() {
        let pdf = make_content_pdf(b"0 0 100 100 re W n 10 10 m 50 50 l S");
        let err = match crate::pdf::edit_content_bytes(None, Some(pdf), 0, crate::pdf::ContentEdit::DeleteItem { index: 0 }) {
            Err(e) => e,
            Ok(_) => panic!("deleting a clipping path should be refused"),
        };
        assert!(err.contains("clipping"), "explains why: {err}");
    }

    #[test]
    fn set_text_reuses_a_plain_font() {
        let pdf = make_content_pdf(b"BT /F1 12 Tf 72 720 Td (Hello) Tj ET");
        let before = items(&pdf, true, false);
        match &before[0] {
            crate::content_edit::ItemOut::Text { encoding, .. } => assert_eq!(*encoding, "reuse", "plain Helvetica needs no substitute"),
            _ => panic!("expected text"),
        }
        let res = crate::pdf::edit_content_bytes(None, Some(pdf), 0, crate::pdf::ContentEdit::SetText { index: 0, text: "Goodbye".into() }).unwrap();
        let out = bytes_of(res);
        assert!(content_of(&out).contains("Goodbye"), "the new string is on the page");
        // and it is still one text run, reading back as what was typed
        match &items(&out, true, false)[0] {
            crate::content_edit::ItemOut::Text { text, .. } => assert_eq!(text, "Goodbye"),
            _ => panic!("expected text"),
        }
    }

    /// A subset-embedded font with no `/ToUnicode` carries only the glyphs its
    /// original text needed, so new characters cannot be authored into it — the
    /// run is redrawn in a matching installed font (or style-matched Standard-14
    /// fallback), and the listing says so before the edit is made.
    #[test]
    fn set_text_substitutes_for_a_subset_font() {
        let mut doc = Document::with_version("1.4");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font", "Subtype" => "TrueType", "BaseFont" => "ABCDEF+Arial",
            "FirstChar" => 72i64, "LastChar" => 111i64, "Widths" => vec![500.into(); 40],
        }));
        let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, b"BT /F1 12 Tf 72 720 Td (Hello) Tj ET".to_vec())));
        let page_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Page", "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => Object::Dictionary(dictionary! { "Font" => Object::Dictionary(dictionary! { "F1" => Object::Reference(font_id) }) }),
            "Contents" => Object::Reference(content_id),
        }));
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![Object::Reference(page_id)], "Count" => 1i64 }),
        );
        let catalog_id = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
        doc.trailer.set("Root", Object::Reference(catalog_id));
        doc.max_id = doc.objects.keys().map(|k| k.0).max().unwrap_or(1);
        let mut pdf = Vec::new();
        doc.save_to(&mut pdf).unwrap();

        match &items(&pdf, true, false)[0] {
            crate::content_edit::ItemOut::Text { encoding, note, .. } => {
                assert_eq!(*encoding, "substitute");
                assert!(note.as_deref().unwrap_or("").contains("subset"), "the reason is spelled out: {note:?}");
            }
            _ => panic!("expected text"),
        }

        let res = crate::pdf::edit_content_bytes(None, Some(pdf), 0, crate::pdf::ContentEdit::SetText { index: 0, text: "World".into() }).unwrap();
        let out = bytes_of(res);
        let stream = content_of(&out);
        match &items(&out, true, false)[0] {
            crate::content_edit::ItemOut::Text { text, .. } => assert_eq!(text, "World", "the new string decodes cleanly: {stream}"),
            _ => panic!("expected text"),
        }
        assert!(stream.contains("/FxCE1") || stream.contains("/FxF1"), "drawn with our own font, not /F1: {stream}");
        // and the page's own font is put back, so nothing after this run changes
        assert!(stream.rfind("/F1").map(|i| i > stream.find("Tj").unwrap()).unwrap_or(false), "font restored after the run: {stream}");

        // the substitute font must not have overwritten the page's own /F1
        let doc = Document::load_mem(&out).unwrap();
        let page_id = *doc.get_pages().values().next().unwrap();
        let res_dict = crate::content_edit::page_resources(&doc, page_id).unwrap();
        let fonts = match res_dict.get(b"Font").unwrap() {
            Object::Dictionary(d) => d.clone(),
            Object::Reference(id) => doc.get_dictionary(*id).unwrap().clone(),
            _ => panic!("no fonts"),
        };
        assert!(fonts.get(b"F1").is_ok(), "the page's own /F1 survived");
        assert!(fonts.get(b"FxCE1").is_ok() || fonts.get(b"FxF1").is_ok(), "ours was added alongside");

        // Re-editing the substituted text to make it much longer must keep all
        // newly added characters and expand the listed box width accordingly.
        let w1 = match &items(&out, true, false)[0] {
            crate::content_edit::ItemOut::Text { origin, end, .. } => end[0] - origin[0],
            _ => panic!("expected text"),
        };
        let longer = "World — extended note with extra words 12345";
        let res2 = crate::pdf::edit_content_bytes(None, Some(out), 0, crate::pdf::ContentEdit::SetText { index: 0, text: longer.into() }).unwrap();
        let out2 = bytes_of(res2);
        match &items(&out2, true, false)[0] {
            crate::content_edit::ItemOut::Text { text, origin, end, .. } => {
                assert_eq!(text, longer, "follow-up edit decodes every added character");
                assert!(end[0] - origin[0] > w1 * 3.0, "box width grew to cover the added text: {} -> {}", w1, end[0] - origin[0]);
            }
            _ => panic!("expected text"),
        }
    }

    /// A Type0/Identity-H font (how CAD drawings and Office exports embed fonts)
    /// must be reused directly whenever every edited character is already in its
    /// `/ToUnicode` and `/W` tables, keeping the exact font, weight and size.
    #[test]
    fn set_text_reuses_type0_identity_h_when_glyphs_present() {
        let mut doc = Document::with_version("1.4");
        let pages_id = doc.new_object_id();
        let cmap = b"/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n\
            1 begincodespacerange <0000> <FFFF> endcodespacerange\n\
            4 beginbfchar\n\
            <0024> <0041>\n\
            <0025> <0042>\n\
            <0014> <0031>\n\
            <0015> <0032>\n\
            endbfchar\n\
            endcmap CMapName currentdict /CMap defineresource pop end end\n";
        let tu_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, cmap.to_vec())));
        let desc_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "FontDescriptor",
            "FontName" => "TEVDDV+ArialNarrow-Bold",
            "FontFamily" => Object::String(b"Arial Narrow".to_vec(), lopdf::StringFormat::Literal),
            "FontWeight" => 700i64,
            "Ascent" => 728i64,
            "Descent" => -210i64,
            "CapHeight" => 700i64,
            "Flags" => 32i64,
        }));
        let cid_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font",
            "Subtype" => "CIDFontType2",
            "BaseFont" => "TEVDDV+ArialNarrow-Bold",
            "CIDToGIDMap" => "Identity",
            "FontDescriptor" => Object::Reference(desc_id),
            "W" => vec![
                20i64.into(), Object::Array(vec![456i64.into(), 456i64.into()]),
                36i64.into(), Object::Array(vec![592i64.into(), 592i64.into()]),
            ],
        }));
        let font_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type0",
            "BaseFont" => "TEVDDV+ArialNarrow-Bold",
            "Encoding" => "Identity-H",
            "DescendantFonts" => vec![Object::Reference(cid_id)],
            "ToUnicode" => Object::Reference(tu_id),
        }));
        let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, b"BT /F1 12 Tf 72 720 Td <00240014> Tj ET".to_vec())));
        let page_id = doc.add_object(Object::Dictionary(dictionary! {
            "Type" => "Page", "Parent" => Object::Reference(pages_id),
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => Object::Dictionary(dictionary! { "Font" => Object::Dictionary(dictionary! { "F1" => Object::Reference(font_id) }) }),
            "Contents" => Object::Reference(content_id),
        }));
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![Object::Reference(page_id)], "Count" => 1i64 }),
        );
        let catalog_id = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
        doc.trailer.set("Root", Object::Reference(catalog_id));
        doc.max_id = doc.objects.keys().map(|k| k.0).max().unwrap_or(1);
        let mut pdf = Vec::new();
        doc.save_to(&mut pdf).unwrap();

        match &items(&pdf, true, false)[0] {
            crate::content_edit::ItemOut::Text { text, encoding, bold, font_name, .. } => {
                assert_eq!(text, "A1");
                assert_eq!(*encoding, "reuse");
                assert!(*bold);
                assert_eq!(font_name, "Arial Narrow");
            }
            _ => panic!("expected text"),
        }

        let res = crate::pdf::edit_content_bytes(None, Some(pdf), 0, crate::pdf::ContentEdit::SetText { index: 0, text: "B2".into() }).unwrap();
        let out = bytes_of(res);
        let stream = content_of(&out);
        assert!(!stream.contains("Fx"), "reused /F1 with no substitute font: {stream}");
        match &items(&out, true, false)[0] {
            crate::content_edit::ItemOut::Text { text, font_res, font_size, bold, .. } => {
                assert_eq!(text, "B2");
                assert_eq!(font_res, "F1");
                assert!((*font_size - 12.0).abs() < 1e-6);
                assert!(*bold);
            }
            _ => panic!("expected text"),
        }
    }

    /// When a font is neither reusable nor installed on the host, the fallback
    /// must preserve bold/italic/serif/monospace and match CapHeight and
    /// condensed width instead of dropping back to plain regular Helvetica.
    #[test]
    fn set_text_matches_style_and_metrics_on_fallback() {
        let make_subset = |base: &str, flags: i64, weight: i64, cap: i64, widths: Vec<Object>| -> Vec<u8> {
            let mut doc = Document::with_version("1.4");
            let pages_id = doc.new_object_id();
            let desc_id = doc.add_object(Object::Dictionary(dictionary! {
                "Type" => "FontDescriptor",
                "FontName" => base,
                "FontWeight" => weight,
                "Ascent" => 750i64,
                "Descent" => -250i64,
                "CapHeight" => cap,
                "Flags" => flags,
            }));
            let font_id = doc.add_object(Object::Dictionary(dictionary! {
                "Type" => "Font", "Subtype" => "TrueType", "BaseFont" => base,
                "FirstChar" => 65i64, "LastChar" => 70i64, "Widths" => widths,
                "FontDescriptor" => Object::Reference(desc_id),
            }));
            let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, b"BT /F1 12 Tf 72 720 Td (ABC) Tj ET".to_vec())));
            let page_id = doc.add_object(Object::Dictionary(dictionary! {
                "Type" => "Page", "Parent" => Object::Reference(pages_id),
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Resources" => Object::Dictionary(dictionary! { "Font" => Object::Dictionary(dictionary! { "F1" => Object::Reference(font_id) }) }),
                "Contents" => Object::Reference(content_id),
            }));
            doc.objects.insert(
                pages_id,
                Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![Object::Reference(page_id)], "Count" => 1i64 }),
            );
            let catalog_id = doc.add_object(Object::Dictionary(dictionary! { "Type" => "Catalog", "Pages" => Object::Reference(pages_id) }));
            doc.trailer.set("Root", Object::Reference(catalog_id));
            doc.max_id = doc.objects.keys().map(|k| k.0).max().unwrap_or(1);
            let mut pdf = Vec::new();
            doc.save_to(&mut pdf).unwrap();
            pdf
        };

        // Bold + shorter CapHeight (632 like Calibri) + narrow widths → FxF2 (Helvetica-Bold), scaled Tf & Tz
        let bold_pdf = make_subset("ABCDEF+NoSuchCADFont-Bold", 32, 700, 632, vec![450.into(); 6]);
        let res = crate::pdf::edit_content_bytes(None, Some(bold_pdf), 0, crate::pdf::ContentEdit::SetText { index: 0, text: "XYZ".into() }).unwrap();
        let out = bytes_of(res);
        let stream = content_of(&out);
        assert!(stream.contains("/FxF2"), "bold sans falls back to Helvetica-Bold (FxF2), not FxF1: {stream}");
        assert!(stream.contains("Tz"), "narrow widths preserve condensed horizontal scaling: {stream}");
        let after_tj = &stream[stream.find("Tj").unwrap()..];
        assert!(after_tj.contains("/F1 12 Tf") || after_tj.contains("/F1 12.0 Tf"), "original font and 12pt size restored after show: {stream}");
        assert!(after_tj.contains("100 Tz") || after_tj.contains("100.0 Tz"), "horizontal scale restored after show: {stream}");
        match &items(&out, true, false)[0] {
            crate::content_edit::ItemOut::Text { text, bold, font_size, .. } => {
                assert_eq!(text, "XYZ");
                assert!(*bold);
                assert!(*font_size > 10.0 && *font_size < 11.2, "CapHeight 632/718 scales 12pt to ~10.56pt, got {font_size}");
            }
            _ => panic!("expected text"),
        }

        // Serif + italic → FxT3 (Times-Italic)
        let serif_pdf = make_subset("ABCDEF+NoSuchSerif-Italic", 66, 400, 662, vec![500.into(); 6]);
        let res = crate::pdf::edit_content_bytes(None, Some(serif_pdf), 0, crate::pdf::ContentEdit::SetText { index: 0, text: "New".into() }).unwrap();
        let out = bytes_of(res);
        assert!(content_of(&out).contains("/FxT3"), "serif italic falls back to Times-Italic (FxT3)");
        match &items(&out, true, false)[0] {
            crate::content_edit::ItemOut::Text { text, serif, italic, .. } => {
                assert_eq!(text, "New");
                assert!(*serif && *italic);
            }
            _ => panic!("expected text"),
        }

        // Monospace + bold → FxC2 (Courier-Bold)
        let mono_pdf = make_subset("ABCDEF+NoSuchMono-Bold", 1, 700, 562, vec![600.into(); 6]);
        let res = crate::pdf::edit_content_bytes(None, Some(mono_pdf), 0, crate::pdf::ContentEdit::SetText { index: 0, text: "New".into() }).unwrap();
        let out = bytes_of(res);
        assert!(content_of(&out).contains("/FxC2"), "bold monospace falls back to Courier-Bold (FxC2)");
        match &items(&out, true, false)[0] {
            crate::content_edit::ItemOut::Text { text, fixed, bold, .. } => {
                assert_eq!(text, "New");
                assert!(*fixed && *bold);
            }
            _ => panic!("expected text"),
        }
    }

    /// The exact JSON `core/commands.ts` sends must deserialize.
    ///
    /// This is the seam the Rust tests and the frontend build both miss: a
    /// renamed variant or a field that serde spells differently compiles on both
    /// sides and only fails when a user clicks something.
    #[test]
    fn content_edit_wire_format_matches_the_frontend() {
        let cases = [
            r#"{"op":"movePath","index":3,"dx":1.5,"dy":-2.5}"#,
            r#"{"op":"moveNode","index":3,"subpath":0,"anchor":2,"x":100.0,"y":200.0}"#,
            r#"{"op":"deleteItem","index":7}"#,
            r#"{"op":"setText","index":2,"text":"hello"}"#,
            r#"{"op":"setTexts","edits":[{"index":2,"text":"hello"},{"index":3,"text":""}]}"#,
        ];
        for c in cases {
            serde_json::from_str::<crate::pdf::ContentEdit>(c).unwrap_or_else(|e| panic!("frontend sends {c}, engine rejects it: {e}"));
        }
    }

    /// …and the shape that comes back must match `RawContentItem`.
    #[test]
    fn content_item_wire_format_matches_the_frontend() {
        let pdf = make_content_pdf(b"10 10 m 100 100 l S BT /F1 12 Tf 72 720 Td (Hi) Tj ET");
        let v = serde_json::to_value(items(&pdf, true, true)).unwrap();
        let path = &v[0];
        assert_eq!(path["kind"], "path");
        for k in ["index", "subpaths", "bbox", "clips", "editable", "note"] {
            assert!(path.get(k).is_some(), "path item is missing {k}: {path}");
        }
        assert!(path["subpaths"][0]["points"].is_array() && path["subpaths"][0]["closed"].is_boolean());

        let text = &v[1];
        assert_eq!(text["kind"], "text");
        for k in [
            "index", "text", "origin", "end", "up", "down", "em", "bbox", "fontSize", "fontRes", "fontName", "bold", "italic",
            "serif", "fixed", "color", "encoding", "editable", "note",
        ] {
            assert!(text.get(k).is_some(), "text item is missing {k}: {text}");
        }
        assert_eq!(text["encoding"], "reuse");
    }

    /// A text box has to be *where the words are*. The box used to be half an em
    /// per character wide and hung below the baseline, so a click at the end of a
    /// word missed it and the editor opened over the line underneath.
    #[test]
    fn text_runs_are_measured_with_real_glyph_widths() {
        // Helvetica: H722 e556 l222 l222 o556 = 2278/1000 em
        let pdf = make_content_pdf(b"BT /F1 12 Tf 72 720 Td (Hello) Tj ET");
        match &items(&pdf, true, false)[0] {
            crate::content_edit::ItemOut::Text { origin, end, up, down, bbox, .. } => {
                assert_eq!(origin, &[72.0, 720.0], "the baseline starts where Td put it");
                let want = 2.278 * 12.0;
                assert!((end[0] - (72.0 + want)).abs() < 0.01, "advance is the sum of the widths, got {end:?}");
                assert!((end[1] - 720.0).abs() < 1e-9, "horizontal text keeps its baseline");
                assert!(up[1] > 0.0 && down[1] < 0.0, "the box is hung around the baseline: up {up:?} down {down:?}");
                assert!(bbox[1] < 720.0 && bbox[3] > 720.0, "the baseline is inside the box: {bbox:?}");
            }
            _ => panic!("expected text"),
        }
    }

    /// Two shows on one line are two runs at two places. Without the advance the
    /// scanner used to leave both at the same origin, so both boxes sat on the
    /// first word and the second was unclickable.
    #[test]
    fn consecutive_shows_advance_along_the_line() {
        let pdf = make_content_pdf(b"BT /F1 10 Tf 72 700 Td (AB) Tj (CD) Tj ET");
        let all = items(&pdf, true, false);
        let x = |i: usize| match &all[i] {
            crate::content_edit::ItemOut::Text { origin, .. } => origin[0],
            _ => panic!("expected text"),
        };
        // A667 B667 = 1.334 em at 10pt
        assert!((x(1) - (x(0) + 13.34)).abs() < 0.01, "second run starts where the first ended: {} then {}", x(0), x(1));
    }

    /// Rotated text is text. The editor is placed off the baseline and the
    /// ascent, so a 90° title-block label has to come back as a turned quad
    /// rather than the upright box its extent would suggest.
    #[test]
    fn rotated_text_reports_a_turned_baseline() {
        let pdf = make_content_pdf(b"BT /F1 12 Tf 0 1 -1 0 100 100 Tm (Up) Tj ET");
        match &items(&pdf, true, false)[0] {
            crate::content_edit::ItemOut::Text { origin, end, .. } => {
                assert!((origin[0] - 100.0).abs() < 1e-6 && (origin[1] - 100.0).abs() < 1e-6);
                assert!((end[0] - 100.0).abs() < 0.01, "the baseline runs straight up: {end:?}");
                assert!(end[1] > 110.0, "…and upwards, not across: {end:?}");
            }
            _ => panic!("expected text"),
        }
    }

    /// The editor draws in the run's own ink, so the colour has to survive the
    /// scan — including the `q`/`Q` that scopes it.
    #[test]
    fn text_carries_its_fill_colour() {
        let pdf = make_content_pdf(b"q 1 0 0 rg BT /F1 12 Tf 72 700 Td (Red) Tj ET Q BT /F1 12 Tf 72 680 Td (Black) Tj ET");
        let all = items(&pdf, true, false);
        let colour = |i: usize| match &all[i] {
            crate::content_edit::ItemOut::Text { color, .. } => color.clone(),
            _ => panic!("expected text"),
        };
        assert_eq!(colour(0), "#ff0000");
        assert_eq!(colour(1), "#000000", "Q put the colour back");
    }

    /// A line the user typed into is several runs on the page. Committing it is
    /// one rewrite, not one per word.
    #[test]
    fn set_texts_rewrites_several_runs_at_once() {
        let pdf = make_content_pdf(b"BT /F1 12 Tf 72 700 Td (One) Tj (Two) Tj ET");
        let res = crate::pdf::edit_content_bytes(
            None,
            Some(pdf),
            0,
            crate::pdf::ContentEdit::SetTexts {
                edits: vec![
                    crate::pdf::TextSet { index: 0, text: "OneTwo".into() },
                    crate::pdf::TextSet { index: 1, text: String::new() },
                ],
            },
        )
        .unwrap();
        let out = bytes_of(res);
        assert!(content_of(&out).contains("OneTwo"), "the whole line landed in the first run: {}", content_of(&out));
        let all = items(&out, true, false);
        match &all[0] {
            crate::content_edit::ItemOut::Text { text, .. } => assert_eq!(text, "OneTwo"),
            _ => panic!("expected text"),
        }
        match &all[1] {
            crate::content_edit::ItemOut::Text { text, .. } => assert_eq!(text, "", "the runs it absorbed show nothing"),
            _ => panic!("expected text"),
        }
    }

    /// Emptying a run must not drag a Helvetica into the page's resources: the
    /// runs a rejoined line absorbed are all emptied, and on a CAD sheet they
    /// are drawn in a composite font, which is the substitute path.
    #[test]
    fn emptying_a_run_needs_no_font() {
        let pdf = make_content_pdf(b"BT /F1 12 Tf 72 700 Td (Gone) Tj ET");
        let res = crate::pdf::edit_content_bytes(None, Some(pdf), 0, crate::pdf::ContentEdit::SetText { index: 0, text: String::new() }).unwrap();
        let out = content_of(&bytes_of(res));
        assert!(!out.contains("Gone"), "the text is off the page: {out}");
        assert!(!out.contains("FxF1"), "and no substitute font was added to do it: {out}");
    }

    /// The edit must survive a save/reload, not just look right in memory.
    #[test]
    fn content_edits_round_trip_through_the_file() {
        let pdf = make_content_pdf(b"10 10 m 100 100 l S BT /F1 12 Tf 72 720 Td (Before) Tj ET");
        let res = crate::pdf::edit_content_bytes(None, Some(pdf), 0, crate::pdf::ContentEdit::SetText { index: 1, text: "After".into() }).unwrap();
        let once = bytes_of(res);
        // a second edit on the reloaded bytes still finds the same items
        let res = crate::pdf::edit_content_bytes(None, Some(once), 0, crate::pdf::ContentEdit::MovePath { index: 0, dx: 3.0, dy: 4.0 }).unwrap();
        let twice = bytes_of(res);
        let all = items(&twice, true, true);
        assert_eq!(all.len(), 2);
        match &all[0] {
            crate::content_edit::ItemOut::Path { subpaths, .. } => assert_eq!(subpaths[0].points[0], [13.0, 14.0]),
            _ => panic!("expected path"),
        }
        match &all[1] {
            crate::content_edit::ItemOut::Text { text, .. } => assert_eq!(text, "After"),
            _ => panic!("expected text"),
        }
    }

    // ---------------------------------------------------------------- text boxes, callouts, AEC PDF

    /// Save `markups` onto a one-page sheet and return the file and its first
    /// page's annotation dictionaries.
    fn save_and_read(markups: Vec<Markup>) -> (Document, Vec<lopdf::Dictionary>) {
        let payload = SavePayload { markups, ..Default::default() };
        // one file per call: the tests run in parallel
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let out = std::env::temp_dir().join(format!("foenix-annot-{}-{n}.pdf", std::process::id()));
        apply_payload_and_save(Document::load_mem(&make_pdf(1)).unwrap(), out.to_str().unwrap(), &payload, false).unwrap();
        let doc = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let _ = std::fs::remove_file(&out);
        let page = *doc.get_pages().get(&1).unwrap();
        let annots: Vec<lopdf::Dictionary> = match doc.get_dictionary(page).unwrap().get(b"Annots").unwrap() {
            Object::Array(a) => a.iter().map(|o| doc.get_dictionary(o.as_reference().unwrap()).unwrap().clone()).collect(),
            _ => vec![],
        };
        (doc, annots)
    }

    fn annot_rect(d: &lopdf::Dictionary) -> [f64; 4] {
        let r = d.get(b"Rect").unwrap().as_array().unwrap();
        let n = |o: &Object| o.as_float().map(|v| v as f64).or_else(|_| o.as_i64().map(|v| v as f64)).unwrap();
        [n(&r[0]), n(&r[1]), n(&r[2]), n(&r[3])]
    }

    fn appearance(doc: &Document, d: &lopdf::Dictionary) -> String {
        let ap = d.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let s = doc.get_object(ap).unwrap().as_stream().unwrap();
        String::from_utf8_lossy(&s.decompressed_content().unwrap_or_else(|_| s.content.clone())).into_owned()
    }

    fn callout() -> Markup {
        Markup {
            id: "c1".into(),
            kind: "callout".into(),
            page: 0,
            // the tip, then the box's top-left corner
            points: vec![Pt { x: 100.0, y: 300.0 }, Pt { x: 300.0, y: 200.0 }],
            text: Some("0.15kPa SOLAR PANEL WEIGHT ALLOWED FOR".into()),
            width: Some(140.0),
            height: Some(40.0),
            font_size: 12.0,
            line_width: 1.0,
            line_start: Some("arrow".into()),
            layout_lines: Some(vec!["0.15kPa SOLAR".into(), "PANEL WEIGHT".into(), "ALLOWED FOR".into()]),
            ..Default::default()
        }
    }

    /// The text `Td`s of an appearance, in the order drawn: (x, y) in its frame.
    fn text_origins(ap: &str) -> Vec<(f64, f64)> {
        ap.lines()
            .filter(|l| l.starts_with("BT ") && l.contains(" Td"))
            .map(|l| {
                let parts: Vec<&str> = l.split_whitespace().collect();
                let at = parts.iter().position(|p| *p == "Td").unwrap();
                (parts[at - 2].parse().unwrap(), parts[at - 1].parse().unwrap())
            })
            .collect()
    }

    fn textbox(text_align: Option<&str>, lines: Vec<&str>, ends: Option<Vec<bool>>) -> Markup {
        Markup {
            id: "t1".into(),
            kind: "textbox".into(),
            page: 0,
            points: vec![Pt { x: 100.0, y: 100.0 }],
            text: Some(lines.join(" ")),
            width: Some(200.0),
            height: Some(60.0),
            font_size: 12.0,
            line_width: 1.0,
            text_align: text_align.map(Into::into),
            layout_lines: Some(lines.into_iter().map(Into::into).collect()),
            layout_para_ends: ends,
            ..Default::default()
        }
    }

    /// Right and centre move the line within the column (4pt in from each side
    /// of a 200pt box: x 104..296); left is where every box used to start.
    #[test]
    fn text_box_lines_follow_their_alignment() {
        let x_of = |align: Option<&str>| {
            let (doc, annots) = save_and_read(vec![textbox(align, vec!["ONE"], None)]);
            text_origins(&appearance(&doc, &annots[0]))[0].0
        };
        let left = x_of(None);
        let centre = x_of(Some("center"));
        let right = x_of(Some("right"));
        assert!((left - 104.0).abs() < 0.01, "left {left}");
        // Helvetica "ONE" at 12pt is (778 + 722 + 667) / 1000 × 12 = 26.004pt wide
        assert!((right + 26.004 - 296.0).abs() < 0.05, "right {right}");
        assert!((centre - (104.0 + (192.0 - 26.004) / 2.0)).abs() < 0.05, "centre {centre}");
        let (_, annots) = save_and_read(vec![textbox(Some("right"), vec!["ONE"], None)]);
        assert_eq!(annots[0].get(b"Q").unwrap().as_i64().unwrap(), 2);
    }

    /// Justify spreads a line's words to both edges of the column — but not the
    /// last line of a paragraph, which stays ragged.
    #[test]
    fn justified_text_fills_the_column_except_a_paragraphs_last_line() {
        let m = textbox(Some("justify"), vec!["ONE TWO THREE", "FOUR FIVE"], Some(vec![false, true]));
        let (doc, annots) = save_and_read(vec![m]);
        let at = text_origins(&appearance(&doc, &annots[0]));
        // three words on the first line, the whole of the last line as one
        assert_eq!(at.len(), 4, "{at:?}");
        assert!((at[0].0 - 104.0).abs() < 0.01);
        // "THREE" is 40.668pt in Helvetica 12: it ends on the column's right edge
        assert!((at[2].0 + 40.668 - 296.0).abs() < 0.05, "last word at {}", at[2].0);
        assert!((at[3].0 - 104.0).abs() < 0.01, "ragged last line at {}", at[3].0);
    }

    /// A numbered list hangs its lines in a gutter (`list_indent`: 12pt × 1.5 for
    /// one digit), numbers the first line of each paragraph only, and says the
    /// numbers in `/RC`. A bulleted one draws its bullets as dots, not glyphs.
    #[test]
    fn list_items_hang_in_a_gutter_with_their_markers() {
        let mut m = textbox(None, vec!["ONE", "TWO", "THREE"], Some(vec![false, true, true]));
        m.text = Some("ONE TWO\nTHREE".into());
        m.list_style = Some("number".into());
        let (doc, annots) = save_and_read(vec![m.clone()]);
        let ap = appearance(&doc, &annots[0]);
        let at = text_origins(&ap);
        // each line, then its marker: line 1, "1.", line 2 (no marker), line 3, "2."
        assert_eq!(at.len(), 5, "{ap}");
        let col = 104.0 + 12.0 * 1.5;
        for i in [0, 2, 3] {
            assert!((at[i].0 - col).abs() < 0.01, "line at {}", at[i].0);
        }
        assert!(at[1].0 > 104.0 && at[1].0 < col && (at[4].0 - at[1].0).abs() < 0.01, "{at:?}");
        assert!(ap.contains("(1.)") || ap.contains("<"), "{ap}");
        let rc = String::from_utf8_lossy(annots[0].get(b"RC").unwrap().as_str().unwrap()).into_owned();
        assert!(rc.contains(">1. ONE TWO<") && rc.contains(">2. THREE<"), "{rc}");

        m.list_style = Some("bullet".into());
        let (doc, annots) = save_and_read(vec![m]);
        let ap = appearance(&doc, &annots[0]);
        let at = text_origins(&ap);
        assert_eq!(at.len(), 3, "bullets are not text: {ap}");
        assert!((at[0].0 - (104.0 + 12.0 * 1.1)).abs() < 0.01, "{at:?}");
    }

    /// Lists are per paragraph: a plain paragraph between two numbered runs sits
    /// at the column's edge with no marker, and the count starts again after it.
    #[test]
    fn a_box_can_mix_list_paragraphs_with_plain_ones() {
        let mut m = textbox(None, vec!["A", "NOTE", "B"], Some(vec![true, true, true]));
        m.text = Some("A\nNOTE\nB".into());
        m.para_lists = Some(vec!["number".into(), "".into(), "number".into()]);
        let (doc, annots) = save_and_read(vec![m]);
        let ap = appearance(&doc, &annots[0]);
        let at = text_origins(&ap);
        // "A", "1.", "NOTE", "B", "1."
        assert_eq!(at.len(), 5, "{ap}");
        let col = 104.0 + 12.0 * 1.5;
        assert!((at[0].0 - col).abs() < 0.01, "{at:?}");
        assert!((at[2].0 - 104.0).abs() < 0.01, "plain paragraph at {}", at[2].0);
        assert!((at[3].0 - col).abs() < 0.01, "{at:?}");
        let rc = String::from_utf8_lossy(annots[0].get(b"RC").unwrap().as_str().unwrap()).into_owned();
        assert!(rc.contains(">1. A<") && rc.contains(">NOTE<") && rc.contains(">1. B<"), "{rc}");
    }

    /// Part of a box can be bold or underlined: that stretch is drawn in the bold
    /// face, the text after it moves along by the bold width, the underline runs
    /// under that stretch alone, and `/RC` carries it as a styled span.
    #[test]
    fn a_styled_stretch_is_drawn_in_its_own_face() {
        use crate::model::TextRun;
        let mut m = textbox(None, vec!["A BOLD B"], None);
        m.text = Some("A BOLD B".into());
        m.layout_lines = None; // laid out by the engine, from the runs
        m.runs = Some(vec![
            TextRun { text: "A ".into(), ..Default::default() },
            TextRun { text: "BOLD".into(), bold: Some(true), underline: Some(true), ..Default::default() },
            TextRun { text: " B".into(), ..Default::default() },
        ]);
        let (doc, annots) = save_and_read(vec![m]);
        let ap = appearance(&doc, &annots[0]);
        let at = text_origins(&ap);
        assert_eq!(at.len(), 3, "{ap}");
        assert!(ap.contains("/FxF2"), "the bold face is used: {ap}");
        // Helvetica: "A " = (667 + 278) / 1000 × 12; Helvetica-Bold "BOLD" = (722+778+611+722)/1000 × 12
        let a = 0.945 * 12.0;
        let bold = 2.833 * 12.0;
        assert!((at[1].0 - (104.0 + a)).abs() < 0.05, "{at:?}");
        assert!((at[2].0 - (104.0 + a + bold)).abs() < 0.05, "{at:?}");
        // one rule, under "BOLD" only
        assert_eq!(ap.matches("0 J").count(), 1, "{ap}");
        let rc = String::from_utf8_lossy(annots[0].get(b"RC").unwrap().as_str().unwrap()).into_owned();
        assert!(rc.contains("font-weight:bold;font-style:normal;text-decoration:underline\">BOLD</span>"), "{rc}");
    }

    /// Underline and strikethrough are rules in the appearance, and are named in
    /// `/DS` for a viewer that redraws from the dictionary.
    #[test]
    fn underline_and_strikethrough_are_drawn_and_described() {
        let mut m = textbox(None, vec!["ONE", "TWO"], None);
        m.underline = Some(true);
        m.strikethrough = Some(true);
        let (doc, annots) = save_and_read(vec![m]);
        let ap = appearance(&doc, &annots[0]);
        // two rules on each of two lines, each stroked with a butt cap
        assert_eq!(ap.matches("0 J").count(), 4, "{ap}");
        let ds = String::from_utf8_lossy(annots[0].get(b"DS").unwrap().as_str().unwrap()).into_owned();
        assert!(ds.contains("text-decoration:underline line-through"), "{ds}");
    }

    /// A callout's annotation has to enclose its box, not just its leader: with
    /// only the leader inside `/Rect`, AEC PDF and every other viewer clipped
    /// the box and its text away and showed an arrow pointing at nothing.
    #[test]
    fn callout_rect_encloses_the_box_and_its_text() {
        let (_, annots) = save_and_read(vec![callout()]);
        let r = annot_rect(&annots[0]);
        // the box runs x 300..440 and, grown to three lines, y 200..253 down
        // from the top of a 792pt page — so 539..592 in PDF space
        assert!(r[0] <= 100.0 && r[2] >= 440.0, "x {r:?}");
        assert!(r[1] <= 792.0 - 253.0 && r[3] >= 792.0 - 200.0, "y {r:?}");
        assert_eq!(annots[0].get(b"IT").unwrap().as_name().unwrap(), b"FreeTextCallout");
        assert_eq!(annots[0].get(b"CL").unwrap().as_array().unwrap().len(), 6);
    }

    /// The lines the screen broke the text into are the lines the file draws.
    #[test]
    fn text_is_drawn_in_the_lines_the_screen_broke_it_into() {
        let (doc, annots) = save_and_read(vec![callout()]);
        let ap = appearance(&doc, &annots[0]);
        for line in ["(0.15kPa SOLAR)", "(PANEL WEIGHT)", "(ALLOWED FOR)"] {
            assert!(ap.contains(line), "{line} missing from\n{ap}");
        }
        assert_eq!(ap.matches(" Tj").count(), 3);
    }

    /// Without the screen's breaks (a batch flatten), the engine wraps for itself.
    #[test]
    fn text_wraps_without_the_screens_breaks() {
        let m = Markup { layout_lines: None, ..callout() };
        let (doc, annots) = save_and_read(vec![m]);
        assert!(appearance(&doc, &annots[0]).matches(" Tj").count() >= 3);
    }

    /// Strings go into the file escaped once. They were escaped by hand and
    /// then again by lopdf, so `C100-15(2)` read `C100-15\(2\)` in AEC PDF.
    #[test]
    fn annotation_strings_are_escaped_once() {
        let m = Markup {
            id: "t1".into(),
            kind: "textbox".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }],
            text: Some("C100-15(2)\nsecond line".into()),
            width: Some(120.0),
            ..Default::default()
        };
        let (_, annots) = save_and_read(vec![m]);
        let contents = annots[0].get(b"Contents").unwrap().as_str().unwrap();
        assert_eq!(contents, b"C100-15(2)\rsecond line");
        let rc = String::from_utf8_lossy(annots[0].get(b"RC").unwrap().as_str().unwrap()).into_owned();
        assert!(rc.contains("<p dir=\"ltr\">C100-15(2)</p><p dir=\"ltr\">second line</p>"), "{rc}");
    }

    /// A text box's lettering is opaque however far its line opacity is turned
    /// down — as on screen. The file faded the text with the border, so a box
    /// drawn at 5% to hide its border had invisible text everywhere else.
    #[test]
    fn text_box_text_stays_opaque_under_a_faded_border() {
        let m = Markup {
            id: "t2".into(),
            kind: "textbox".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }],
            text: Some("C100-15(2)".into()),
            width: Some(60.0),
            opacity: 0.05,
            ..Default::default()
        };
        let (doc, annots) = save_and_read(vec![m]);
        let ca = annots[0].get(b"CA").unwrap().as_float().unwrap();
        assert!((ca - 1.0).abs() < 1e-6, "/CA {ca}");
        let ap = appearance(&doc, &annots[0]);
        let text_at = ap.find("BT").unwrap();
        let gs_before_text = ap[..text_at].rfind("/FxGsAPText gs");
        assert!(gs_before_text.is_some(), "text not under the opaque text state:\n{ap}");
    }

    /// Box off: no border, no white backing, and AEC PDF is told it is a typewriter.
    #[test]
    fn an_unboxed_text_box_draws_no_box() {
        let m = Markup {
            id: "t3".into(),
            kind: "textbox".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }],
            text: Some("bare".into()),
            width: Some(60.0),
            callout_boxed: Some(false),
            ..Default::default()
        };
        let (doc, annots) = save_and_read(vec![m]);
        let ap = appearance(&doc, &annots[0]);
        assert!(!ap.contains(" re\n"), "a box was drawn:\n{ap}");
        assert_eq!(annots[0].get(b"IT").unwrap().as_name().unwrap(), b"FreeTextTypeWriter");
        let bs = annots[0].get(b"BS").unwrap().as_dict().unwrap();
        assert_eq!(bs.get(b"W").unwrap().as_float().unwrap(), 0.0);
    }

    /// Line width 0 is no line: the outline is not stroked at all.
    #[test]
    fn zero_line_width_strokes_nothing() {
        let m = Markup {
            id: "r0".into(),
            kind: "rectangle".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }, Pt { x: 150.0, y: 120.0 }],
            fill_color: Some("#00ff00".into()),
            line_width: 0.0,
            ..Default::default()
        };
        let (doc, annots) = save_and_read(vec![m]);
        let ap = appearance(&doc, &annots[0]);
        assert!(ap.contains("re\nf\n"), "the fill should still be there:\n{ap}");
        assert!(!ap.contains("\nS\n") && !ap.contains("\nB\n"), "stroked:\n{ap}");
    }

    /// A hatch paints at the fill's alpha, not the outline's.
    #[test]
    fn hatch_follows_the_fill_opacity() {
        let m = Markup {
            id: "h1".into(),
            kind: "rectangle".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }, Pt { x: 150.0, y: 120.0 }],
            opacity: 1.0,
            fill_opacity: Some(0.25),
            hatch: Some(crate::model::Hatch {
                name: "LINES".into(),
                scale: 1.0,
                lines: vec![crate::model::PatLine { angle: 45.0, dy: 0.125, ..Default::default() }],
                ..Default::default()
            }),
            ..Default::default()
        };
        let (doc, annots) = save_and_read(vec![m]);
        let ap_ref = annots[0].get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let ap = doc.get_object(ap_ref).unwrap().as_stream().unwrap();
        let res = ap.dict.get(b"Resources").unwrap().as_dict().unwrap();
        let gs = res.get(b"ExtGState").unwrap().as_dict().unwrap();
        let hatch = gs.get(b"FxGsAPHatch").unwrap().as_dict().unwrap();
        assert!((hatch.get(b"CA").unwrap().as_float().unwrap() - 0.25).abs() < 1e-6);
        assert!(appearance(&doc, &annots[0]).contains("/FxGsAPHatch gs"));
    }

    /// Flattening paints the text in its lines too, which is where "a callout
    /// over three lines flattens to one" was coming from.
    #[test]
    fn flatten_keeps_the_lines() {
        let payload = SavePayload { markups: vec![callout()], ..Default::default() };
        let out = flatten_selection(None, Some(make_pdf(1)), payload).unwrap();
        let doc = Document::load_mem(&out).unwrap();
        let page = *doc.get_pages().get(&1).unwrap();
        let content = String::from_utf8_lossy(&doc.get_page_content(page).unwrap()).into_owned();
        for line in ["(0.15kPa SOLAR)", "(PANEL WEIGHT)", "(ALLOWED FOR)"] {
            assert!(content.contains(line), "{line} missing");
        }
    }

    /// Each annotation names its page, which AEC PDF among others wants.
    #[test]
    fn annotations_name_their_page() {
        let (doc, annots) = save_and_read(vec![callout()]);
        let page = *doc.get_pages().get(&1).unwrap();
        assert_eq!(annots[0].get(b"P").unwrap().as_reference().unwrap(), page);
    }

    /// The annotation dictionary whose `/NM` is `id`.
    fn annot_named<'a>(annots: &'a [lopdf::Dictionary], id: &str) -> &'a lopdf::Dictionary {
        annots
            .iter()
            .find(|d| matches!(d.get(b"NM"), Ok(Object::String(s, _)) if s == id.as_bytes()))
            .unwrap_or_else(|| panic!("no annotation {id}"))
    }

    /// The `/ExtGState` an annotation's appearance stream carries under `name`.
    fn ap_state(doc: &Document, d: &lopdf::Dictionary, name: &str) -> Option<lopdf::Dictionary> {
        let ap = d.get(b"AP").ok()?.as_dict().ok()?.get(b"N").ok()?.as_reference().ok()?;
        let res = doc.get_object(ap).ok()?.as_stream().ok()?.dict.get(b"Resources").ok()?.as_dict().ok()?.clone();
        res.get(b"ExtGState").ok()?.as_dict().ok()?.get(name.as_bytes()).ok()?.as_dict().ok().cloned()
    }

    /// An unfilled translucent markup carries its alpha in its own appearance.
    /// Every reader that draws an appearance ignores `/CA` there, so with the
    /// alpha only in `/CA` a 45% highlighter was a solid yellow bar in Chrome,
    /// Firefox, Evince and MuPDF alike.
    #[test]
    fn a_translucent_markup_carries_its_alpha_in_its_appearance() {
        let m = Markup {
            id: "hl".into(),
            kind: "highlighter".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }, Pt { x: 200.0, y: 60.0 }],
            line_width: 12.0,
            opacity: 0.45,
            ..Default::default()
        };
        let (doc, annots) = save_and_read(vec![m]);
        let ca = annots[0].get(b"CA").unwrap().as_float().unwrap();
        assert!((ca - 0.45).abs() < 1e-4, "/CA {ca}");
        assert!(appearance(&doc, &annots[0]).contains("/FxGsAP gs"));
        let gs = ap_state(&doc, &annots[0], "FxGsAP").expect("the stroke's own state");
        assert!((gs.get(b"CA").unwrap().as_float().unwrap() - 0.45).abs() < 1e-4, "stated absolutely, not against /CA");
    }

    /// Saving a saved file again with the same markups writes the same file,
    /// not the last save's annotations, fonts, XMP and /Info all over again.
    #[test]
    fn saving_again_does_not_grow_the_file() {
        let mut boxed = callout();
        // an installed family when there is one: a subset is the heaviest thing left behind
        if let Some(f) = crate::fonts::installed_families().iter().find(|f| !f.monospace) {
            boxed.font_family = f.name.clone();
        }
        let mut payload = sample_payload();
        payload.markups.push(boxed);
        let dir = std::env::temp_dir();
        let mut bytes = make_pdf(2);
        let mut counts = Vec::new();
        for i in 0..3 {
            let out = dir.join(format!("foenix-regrow-{}-{i}.pdf", std::process::id()));
            apply_payload_and_save(Document::load_mem(&bytes).unwrap(), out.to_str().unwrap(), &payload, false).unwrap();
            bytes = std::fs::read(&out).unwrap();
            let _ = std::fs::remove_file(&out);
            let doc = Document::load_mem(&bytes).unwrap();
            let fonts = doc.objects.values().filter(|o| o.as_stream().map(|s| s.dict.has(b"Length1") || s.dict.has(b"Subtype") && s.dict.get(b"Subtype").and_then(|n| n.as_name()).map(|n| n == b"OpenType").unwrap_or(false)).unwrap_or(false)).count();
            counts.push((doc.objects.len(), fonts));
        }
        assert_eq!(counts[1], counts[2], "objects and embedded fonts, save after save: {counts:?}");
        assert!(counts[0].1 <= 1, "at most the one face the callout uses: {counts:?}");
        // and the bookmarks in the outline are the payload's, once each
        let doc = Document::load_mem(&bytes).unwrap();
        let root = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        let outlines = doc.get_dictionary(root).unwrap().get(b"Outlines").unwrap().as_reference().unwrap();
        let mut items = 0;
        let mut cur = doc.get_dictionary(outlines).unwrap().get(b"First").ok().map(|o| o.as_reference().unwrap());
        while let Some(id) = cur {
            items += 1;
            cur = doc.get_dictionary(id).unwrap().get(b"Next").ok().map(|o| o.as_reference().unwrap());
        }
        assert_eq!(items, payload.bookmarks.iter().filter(|b| !b.is_pdf_outline).count(), "a save appended its bookmarks again");
    }

    /// A note is NoRotate: on a turned sheet it hangs upright off the corner
    /// of `/Rect` that shows where the icon's top-left does, drawn in a frame
    /// of its own from the origin.
    #[test]
    fn a_note_hangs_upright_off_its_anchor_on_a_turned_page() {
        let mut doc = Document::load_mem(&make_pdf(1)).unwrap();
        let page = *doc.get_pages().get(&1).unwrap();
        doc.get_dictionary_mut(page).unwrap().set("Rotate", 90);
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        let m = Markup { id: "n1".into(), kind: "note".into(), points: vec![Pt { x: 450.0, y: 60.0 }], ..Default::default() };
        let e = (m.line_width.max(0.25) * 0.75).max(1.0) / 2.0;
        let payload = SavePayload { markups: vec![m.clone()], ..Default::default() };
        let out = std::env::temp_dir().join(format!("foenix-note-{}.pdf", std::process::id()));
        apply_payload_and_save(Document::load_mem(&bytes).unwrap(), out.to_str().unwrap(), &payload, false).unwrap();
        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let _ = std::fs::remove_file(&out);
        let page = *saved.get_pages().get(&1).unwrap();
        let annots = annots_of(&saved, page);
        let note = annot_named(&annots, "n1");
        assert_eq!(note.get(b"F").unwrap().as_i64().unwrap(), 28, "print, no zoom, no rotate");
        let r = annot_rect(note);
        // the user-space point the icon's top-left corner shows at
        let (ux, uy) = crate::annotate::to_pdf(&Pt { x: 450.0 - e, y: 60.0 - e }, 90, crate::annotate::PageBox::size(612.0, 792.0));
        assert!((r[0] - ux).abs() < 1e-3 && (r[3] - uy).abs() < 1e-3, "rect {r:?} vs upper-left ({ux}, {uy})");
        let ap = note.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let bbox: Vec<f64> = saved.get_object(ap).unwrap().as_stream().unwrap().dict.get(b"BBox").unwrap().as_array().unwrap().iter().map(|o| o.as_float().unwrap() as f64).collect();
        assert_eq!(&bbox[..2], &[0.0, 0.0]);
        assert!((bbox[2] - (r[2] - r[0])).abs() < 1e-3 && (bbox[3] - (r[3] - r[1])).abs() < 1e-3, "{bbox:?} vs {r:?}");
        assert!(!appearance(&saved, note).contains(" cm"), "upright: no page frame in it");
    }

    /// A measurement label is inside its annotation's `/Rect` — set where the
    /// screen sets it, centred over the points — and a count draws none.
    #[test]
    fn a_measurement_label_lies_inside_its_annotation() {
        let area = Markup {
            id: "a1".into(),
            kind: "measure-area".into(),
            points: vec![Pt { x: 100.0, y: 300.0 }, Pt { x: 300.0, y: 300.0 }, Pt { x: 300.0, y: 400.0 }, Pt { x: 100.0, y: 400.0 }],
            ..Default::default()
        };
        let count = Markup { id: "k1".into(), kind: "measure-count".into(), points: vec![Pt { x: 450.0, y: 520.0 }], count_index: Some(7), ..Default::default() };
        let (doc, annots) = save_and_read(vec![area, count]);
        let a = annot_named(&annots, "a1");
        let r = annot_rect(a);
        // centred at x 200, baseline 4pt above the top edge (view y 300 → 492 up)
        let size = 12.0f64 * 0.9;
        assert!(r[3] >= 492.0 + 4.0 + 0.931 * size, "label cut off: rect {r:?}");
        let ap = appearance(&doc, a);
        assert!(ap.contains(" Tm") && ap.contains(" Tj"), "{ap}");
        let k = annot_named(&annots, "k1");
        let ap = appearance(&doc, k);
        assert!(ap.contains("(7) Tj") && !ap.contains("#7"), "{ap}");
    }

    /// The label the screen sent is the one the file letters — in the user's
    /// units — and the engine's own decimal feet only stand in without one.
    #[test]
    fn a_measurement_says_what_the_screen_said() {
        let line = |id: &str, label: Option<&str>| Markup {
            id: id.into(),
            kind: "measure-length".into(),
            points: vec![Pt { x: 100.0, y: 300.0 }, Pt { x: 172.0, y: 300.0 }],
            layout_label: label.map(Into::into),
            ..Default::default()
        };
        let (doc, annots) = save_and_read(vec![line("s", Some("1828.8 mm")), line("e", None)]);
        let s = annot_named(&annots, "s");
        assert!(appearance(&doc, s).contains("(1828.8 mm) Tj"), "{}", appearance(&doc, s));
        assert_eq!(s.get(b"Contents").unwrap().as_str().unwrap(), b"1828.8 mm");
        let e = annot_named(&annots, "e");
        assert!(appearance(&doc, e).contains("(6.00') Tj"), "{}", appearance(&doc, e));
    }

    /// A stamp's and count's border is solid whatever the line style, on screen
    /// and in the appearance, so `/BS` says solid; a text box's border, like a
    /// shape's, takes its dash.
    #[test]
    fn box_markups_say_their_border_style() {
        let tb = Markup {
            id: "t".into(),
            kind: "textbox".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }],
            text: Some("x".into()),
            width: Some(60.0),
            line_style: "dashed".into(),
            ..Default::default()
        };
        let stamp = Markup {
            id: "s".into(),
            kind: "stamp".into(),
            points: vec![Pt { x: 100.0, y: 200.0 }],
            text: Some("OK".into()),
            line_style: "dashed".into(),
            ..Default::default()
        };
        let rect = Markup {
            id: "r".into(),
            kind: "rectangle".into(),
            points: vec![Pt { x: 100.0, y: 100.0 }, Pt { x: 200.0, y: 150.0 }],
            line_style: "dashed".into(),
            ..Default::default()
        };
        let (_, annots) = save_and_read(vec![tb, stamp, rect]);
        let style = |id: &str| {
            let bs = annot_named(&annots, id).get(b"BS").unwrap().as_dict().unwrap().clone();
            bs.get(b"S").unwrap().as_name().unwrap().to_vec()
        };
        assert_eq!(style("t"), b"D");
        assert_eq!(style("s"), b"S");
        assert_eq!(style("r"), b"D");
    }

    /// A text box's lettering has its own colour: `/DS` and `/RC` say it, while
    /// `/DA` keeps the border's.
    #[test]
    fn text_colour_is_separate_from_the_border() {
        let tb = Markup {
            id: "t".into(),
            kind: "textbox".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }],
            text: Some("x".into()),
            width: Some(60.0),
            color: "#ff0000".into(),
            text_color: Some("#0000ff".into()),
            ..Default::default()
        };
        let (_, annots) = save_and_read(vec![tb]);
        let a = annot_named(&annots, "t");
        let text = |k: &[u8]| String::from_utf8_lossy(a.get(k).unwrap().as_str().unwrap()).to_string();
        assert!(text(b"DS").contains("color:#0000FF") || text(b"DS").to_lowercase().contains("color:#0000ff"), "{}", text(b"DS"));
        assert!(text(b"RC").to_lowercase().contains("color:#0000ff"), "{}", text(b"RC"));
        assert!(text(b"DA").starts_with("1 0 0 rg"), "{}", text(b"DA"));
    }

    /// A picture's transparency survives into the file as an `/SMask`, saved and
    /// flattened. It used to be dropped, and a PNG's transparent pixels are
    /// usually stored black: a signature flattened as a black box.
    /// `FOENIX_IMAGE_PNG` names a PNG to flatten instead, and
    /// `FOENIX_IMAGE_OUT` keeps the flattened file to be looked at.
    #[test]
    fn a_transparent_picture_keeps_its_transparency() {
        use base64::Engine;
        let png = match std::env::var("FOENIX_IMAGE_PNG") {
            Ok(p) => std::fs::read(p).unwrap(),
            Err(_) => {
                // black ink on a transparent ground stored as black
                let img = image::RgbaImage::from_fn(40, 20, |x, _| if x == 20 { image::Rgba([0, 0, 0, 255]) } else { image::Rgba([0, 0, 0, 0]) });
                let mut out = std::io::Cursor::new(Vec::new());
                img.write_to(&mut out, image::ImageFormat::Png).unwrap();
                out.into_inner()
            }
        };
        let url = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png));
        let m = Markup {
            id: "sig".into(),
            kind: "image".into(),
            points: vec![Pt { x: 100.0, y: 100.0 }],
            width: Some(220.0),
            height: Some(143.0),
            image_data: Some(url),
            ..Default::default()
        };
        let payload = SavePayload { markups: vec![m.clone()], ..Default::default() };
        let out = std::env::var("FOENIX_IMAGE_OUT").unwrap_or_else(|_| std::env::temp_dir().join(format!("foenix-smask-{}.pdf", std::process::id())).to_string_lossy().into_owned());
        apply_payload_and_save(Document::load_mem(&make_pdf(1)).unwrap(), &out, &payload, true).unwrap();
        let doc = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let images: Vec<&lopdf::Stream> = doc
            .objects
            .values()
            .filter_map(|o| o.as_stream().ok())
            .filter(|s| s.dict.get(b"Subtype").and_then(|v| v.as_name()).ok() == Some(b"Image".as_slice()))
            .collect();
        let rgb = images.iter().find(|s| s.dict.get(b"ColorSpace").and_then(|v| v.as_name()).ok() == Some(b"DeviceRGB".as_slice())).expect("the picture");
        let mask = rgb.dict.get(b"SMask").expect("flattened with its transparency").as_reference().unwrap();
        assert!(doc.get_object(mask).unwrap().as_stream().is_ok());
        // and saved as an annotation, too
        let (doc, annots) = save_and_read(vec![m]);
        let _ = annot_named(&annots, "sig");
        assert!(doc.objects.values().filter_map(|o| o.as_stream().ok()).any(|s| s.dict.get(b"SMask").is_ok()));
    }

    /// Round caps add half a width to each end of every dash, so a pattern
    /// written straight into the dash array closes its one-width gaps — which
    /// is how Dash-dot drew solid. Every style must leave a visible gap.
    #[test]
    fn every_line_style_leaves_gaps_under_round_caps() {
        for style in ["dashed", "shortdash", "longdash", "dotted", "dashdot", "dashdotdot", "center", "phantom"] {
            for w in [0.25, 1.0, 1.5, 4.0] {
                let d = crate::annotate::dash_pattern(style, w, true).unwrap();
                assert!(d.len() % 2 == 0, "{style}");
                for (i, v) in d.iter().enumerate() {
                    if i % 2 == 1 {
                        // what shows of a gap is the gap less the two half-caps
                        assert!(v - w >= 1.0, "{style} at {w}: gap {v} leaves {}", v - w);
                    }
                }
            }
        }
        assert!(crate::annotate::dash_pattern("solid", 1.0, true).is_none());
    }

    /// A shaped text box draws its shape, not a rectangle, and centres its text.
    /// With `FOENIX_SHAPES_OUT` set the file is kept there, to be looked at.
    #[test]
    fn a_shaped_text_box_draws_its_shape() {
        let tb = |id: &str, shape: Option<&str>, x: f64| Markup {
            id: id.into(),
            kind: "textbox".into(),
            points: vec![Pt { x, y: 60.0 }],
            text: Some("A1".into()),
            width: Some(70.0),
            height: Some(60.0),
            font_size: 14.0,
            color: "#1f2937".into(),
            line_width: 1.5,
            box_shape: shape.map(Into::into),
            ..Default::default()
        };
        let mut markups = vec![tb("r", None, 20.0), tb("c", Some("circle"), 110.0), tb("h", Some("hexagon"), 200.0), tb("t", Some("triangle"), 290.0)];
        for (i, style) in ["solid", "dashed", "shortdash", "longdash", "dotted", "dashdot", "dashdotdot", "center", "phantom"].iter().enumerate() {
            markups.push(Markup {
                id: format!("l{i}"),
                kind: "line".into(),
                points: vec![Pt { x: 30.0, y: 160.0 + i as f64 * 22.0 }, Pt { x: 380.0, y: 160.0 + i as f64 * 22.0 }],
                line_style: style.to_string(),
                line_width: 2.0,
                color: "#1f2937".into(),
                ..Default::default()
            });
        }
        if let Ok(out) = std::env::var("FOENIX_SHAPES_OUT") {
            let payload = SavePayload { markups: markups.clone(), ..Default::default() };
            apply_payload_and_save(Document::load_mem(&make_pdf(1)).unwrap(), &out, &payload, false).unwrap();
        }
        let (doc, annots) = save_and_read(markups);
        let ap = |id: &str| appearance(&doc, annot_named(&annots, id));
        assert!(ap("r").contains(" re"));
        for id in ["c", "h", "t"] {
            assert!(!ap(id).contains(" re"), "{id} drew a rectangle");
        }
        assert!(ap("c").contains(" c\n") || ap("c").matches(" c").count() >= 4, "the circle is curves");
        assert_eq!(ap("h").matches(" l").count(), 5, "a hexagon is six sides");
    }

    /// What a viewer that redraws a free text reads: where the box sits in
    /// `/Rect` (`/RD`), its background (`/C`), and a callout's leader only when
    /// one is drawn.
    #[test]
    fn a_free_text_says_where_its_box_is_and_what_it_is_filled_with() {
        let tb = |id: &str| Markup {
            id: id.into(),
            kind: "textbox".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }],
            text: Some("C100-15(2)".into()),
            width: Some(60.0),
            color: "#e5484d".into(),
            ..Default::default()
        };
        let boxed = tb("boxed");
        let bare = Markup { callout_boxed: Some(false), ..tb("bare") };
        let filled = Markup { fill_color: Some("#ffee88".into()), ..tb("filled") };
        let quiet = Markup { id: "quiet".into(), leader_width: Some(0.0), ..callout() };
        let (doc, annots) = save_and_read(vec![boxed, bare, filled, quiet, callout()]);
        let c = |id: &str| -> Vec<f64> {
            annot_named(&annots, id).get(b"C").unwrap().as_array().unwrap().iter().map(|o| o.as_float().unwrap() as f64).collect()
        };
        assert!(c("boxed").is_empty(), "unfilled boxed textbox must have transparent /C []");
        let boxed_ap = appearance(&doc, annot_named(&annots, "boxed"));
        assert!(!boxed_ap.contains("1 1 1 rg"), "unfilled boxed textbox must not paint a hidden white fill:\n{boxed_ap}");
        assert!(boxed_ap.contains("re\nS\n"), "unfilled boxed textbox should stroke its border only:\n{boxed_ap}");
        assert!(c("bare").is_empty());
        assert!((c("filled")[2] - 0x88 as f64 / 255.0).abs() < 1e-3);
        let rd = annot_named(&annots, "boxed").get(b"RD").unwrap().as_array().unwrap().clone();
        assert_eq!(rd.len(), 4);
        assert!(rd.iter().all(|v| v.as_float().unwrap() > 0.0), "{rd:?}");
        let quiet = annot_named(&annots, "quiet");
        assert!(quiet.get(b"IT").is_err() && quiet.get(b"CL").is_err() && quiet.get(b"LE").is_err());
        let loud = annot_named(&annots, "c1");
        assert_eq!(loud.get(b"IT").unwrap().as_name().unwrap(), b"FreeTextCallout");
    }

    /// `/RC` is XML: a control character pasted with the text (PowerPoint's
    /// soft break is U+000B) must not make it unreadable, and a family of more
    /// than one word is quoted, as AEC PDF writes it.
    #[test]
    fn rich_text_is_well_formed() {
        let m = Markup {
            id: "rt".into(),
            kind: "textbox".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }],
            text: Some("one\u{b}two".into()),
            width: Some(80.0),
            font_family: "Noto Serif".into(),
            ..Default::default()
        };
        let (_, annots) = save_and_read(vec![m]);
        let rc = String::from_utf8_lossy(annots[0].get(b"RC").unwrap().as_str().unwrap()).into_owned();
        assert!(!rc.chars().any(|c| (c as u32) < 0x20 && c != '\t' && c != '\r' && c != '\n'), "{rc:?}");
        assert!(rc.contains("font-family:'Noto Serif'"), "{rc}");
        let ds = String::from_utf8_lossy(annots[0].get(b"DS").unwrap().as_str().unwrap()).into_owned();
        assert!(ds.starts_with("font: 'Noto Serif' 12pt"), "{ds}");
    }

    /// A text box's `calloutBoxed` meant nothing before 0.2.2, and a stale
    /// `false` from then must not take a text box's border away now; one a
    /// 0.2.2 file says is borderless stays so.
    #[test]
    fn an_old_file_s_text_boxes_keep_their_border() {
        let m = Markup {
            id: "old".into(),
            kind: "textbox".into(),
            points: vec![Pt { x: 50.0, y: 50.0 }],
            text: Some("x".into()),
            callout_boxed: Some(false),
            ..Default::default()
        };
        let payload = SavePayload { markups: vec![m], ..Default::default() };
        let out = std::env::temp_dir().join(format!("foenix-xmpver-{}.pdf", std::process::id()));
        apply_payload_and_save(Document::load_mem(&make_pdf(1)).unwrap(), out.to_str().unwrap(), &payload, false).unwrap();
        let now = std::fs::read(&out).unwrap();
        let _ = std::fs::remove_file(&out);
        let read = extract_foenix_data(None, Some(now.clone())).unwrap().unwrap();
        assert_eq!(read.markups[0].callout_boxed, Some(false), "a current file means what it says");
        // the same file as 0.2.1 would have written it
        let (from, to) = (b"<foenix:Version>2</foenix:Version>", b"<foenix:Version>1</foenix:Version>");
        let at = now.windows(from.len()).position(|w| w == from).expect("an uncompressed XMP packet");
        let mut old = now.clone();
        old[at..at + from.len()].copy_from_slice(to);
        let read = extract_foenix_data(None, Some(old)).unwrap().unwrap();
        assert_eq!(read.markups[0].callout_boxed, None);
    }

    /// Text box and callout `textMargin` insets the text from all four box edges
    /// in the appearance stream and round-trips cleanly through XMP save/reload.
    #[test]
    fn text_box_margin_insets_appearance_and_roundtrips() {
        let mk = |id: &str, margin: Option<f64>| Markup {
            id: id.into(),
            kind: "textbox".into(),
            points: vec![Pt { x: 100.0, y: 100.0 }],
            text: Some("Margin".into()),
            width: Some(120.0),
            height: Some(20.0),
            font_size: 12.0,
            text_margin: margin,
            ..Default::default()
        };
        let (doc, annots) = save_and_read(vec![mk("def", None), mk("zero", Some(0.0)), mk("wide", Some(18.0))]);
        let td_of = |id: &str| -> (f64, f64) {
            let ap = appearance(&doc, annot_named(&annots, id));
            let tokens: Vec<&str> = ap.split_whitespace().collect();
            let pos = tokens.iter().position(|t| *t == "Td").expect("Td operator");
            (tokens[pos - 2].parse().unwrap(), tokens[pos - 1].parse().unwrap())
        };
        let (dx, dy) = td_of("def");
        let (zx, zy) = td_of("zero");
        let (wx, wy) = td_of("wide");
        // Default keeps legacy 4pt left inset; 0pt sits flush at box.x (100); 18pt sits at 118.
        assert!((dx - 104.0).abs() < 0.05, "default left inset should stay 4pt, got {dx}");
        assert!((zx - 100.0).abs() < 0.05, "0pt margin should sit flush at 100, got {zx}");
        assert!((wx - 118.0).abs() < 0.05, "18pt margin should sit at 118, got {wx}");
        // Vertical baseline in view_cm (y-up = -view_y): 18pt margin sits 18pt lower than 0pt margin.
        assert!(((zy - wy) - 18.0).abs() < 0.05, "18pt margin baseline should shift down 18pt from 0pt: zy={zy}, wy={wy}");
        assert!(dy < zy, "default baseline sits below 0pt margin baseline");

        // Box rect grows to hold 2 * 18 = 36pt vertical padding + 15pt line height = 51pt.
        let wide_ap = appearance(&doc, annot_named(&annots, "wide"));
        assert!(wide_ap.contains("120 51 re"), "box height should grow to hold 18pt top+bottom margin:\n{wide_ap}");

        // Round-trip via XMP preserves `textMargin`.
        let payload = SavePayload { markups: vec![mk("wide", Some(18.0))], ..Default::default() };
        let out = std::env::temp_dir().join(format!("foenix-textmargin-{}.pdf", std::process::id()));
        apply_payload_and_save(Document::load_mem(&make_pdf(1)).unwrap(), out.to_str().unwrap(), &payload, false).unwrap();
        let bytes = std::fs::read(&out).unwrap();
        let _ = std::fs::remove_file(&out);
        let read = extract_foenix_data(None, Some(bytes)).unwrap().unwrap();
        assert_eq!(read.markups[0].text_margin, Some(18.0));
    }

    /// Stamps carrying `blendMode` ("multiply" / "darken") emit `/BM` in their
    /// appearance ExtGState and round-trip `stampTemplateId` cleanly via XMP.
    #[test]
    fn stamp_blend_mode_and_template_id_roundtrip() {
        let m = Markup {
            id: "st1".into(),
            kind: "stamp".into(),
            points: vec![Pt { x: 80.0, y: 120.0 }],
            text: Some("APPROVED".into()),
            width: Some(140.0),
            height: Some(40.0),
            color: "#15803d".into(),
            opacity: 1.0,
            blend_mode: Some("multiply".into()),
            stamp_name: Some("APPROVED".into()),
            stamp_template_id: Some("st-approved".into()),
            ..Default::default()
        };
        let (doc, annots) = save_and_read(vec![m.clone()]);
        let a = annot_named(&annots, "st1");
        let ap_ref = a.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let ap_stream = doc.get_object(ap_ref).unwrap().as_stream().unwrap();
        let ext_gs = ap_stream
            .dict
            .get(b"Resources")
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"ExtGState")
            .unwrap()
            .as_dict()
            .unwrap();
        let has_multiply = ext_gs.iter().any(|(_, v)| {
            let d = match v {
                Object::Reference(id) => doc.get_dictionary(*id).ok(),
                Object::Dictionary(d) => Some(d),
                _ => None,
            };
            d.and_then(|gs| gs.get(b"BM").ok())
                .and_then(|bm| bm.as_name().ok())
                == Some(b"Multiply")
        });
        assert!(has_multiply, "multiply stamp must write /BM /Multiply in its appearance ExtGState");

        let payload = SavePayload { markups: vec![m], ..Default::default() };
        let out = std::env::temp_dir().join(format!("foenix-stamp-tpl-{}.pdf", std::process::id()));
        apply_payload_and_save(Document::load_mem(&make_pdf(1)).unwrap(), out.to_str().unwrap(), &payload, false).unwrap();
        let bytes = std::fs::read(&out).unwrap();
        let _ = std::fs::remove_file(&out);
        let read = extract_foenix_data(None, Some(bytes)).unwrap().unwrap();
        assert_eq!(read.markups[0].stamp_template_id.as_deref(), Some("st-approved"));
        assert_eq!(read.markups[0].blend_mode.as_deref(), Some("multiply"));
    }

    /// The top-level outline items of a document: (title bytes, marked as ours).
    fn outline_items(doc: &Document) -> Vec<(Vec<u8>, bool)> {
        let root = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        let Ok(outlines) = doc.get_dictionary(root).unwrap().get(b"Outlines").and_then(|o| o.as_reference()) else { return vec![] };
        let mut out = vec![];
        let mut cur = doc.get_dictionary(outlines).unwrap().get(b"First").ok().map(|o| o.as_reference().unwrap());
        while let Some(id) = cur {
            let d = doc.get_dictionary(id).unwrap();
            out.push((d.get(b"Title").unwrap().as_str().unwrap().to_vec(), d.has(b"FxBookmark")));
            cur = d.get(b"Next").ok().map(|o| o.as_reference().unwrap());
        }
        out
    }

    /// Exporting a flattened copy takes the user's bookmarks with it, as the
    /// file's own outline — also from the bytes of a document edited since its
    /// last save, which carry none of ours.
    #[test]
    fn a_flattened_export_keeps_the_bookmarks() {
        let dir = std::env::temp_dir();
        let saved = dir.join(format!("foenix-bmx-{}.pdf", std::process::id()));
        apply_payload_and_save(Document::load_mem(&make_pdf(2)).unwrap(), saved.to_str().unwrap(), &sample_payload(), false).unwrap();
        let mut view = Document::load_mem(&std::fs::read(&saved).unwrap()).unwrap();
        let held = crate::pdf::strip_for_view(&mut view).expect("ours were taken out for viewing");
        assert!(outline_items(&Document::load_mem(&held).unwrap()).is_empty(), "the app holds none of ours");
        let out = dir.join(format!("foenix-bmx-flat-{}.pdf", std::process::id()));
        for from in [held, std::fs::read(&saved).unwrap()] {
            apply_payload_and_save(Document::load_mem(&from).unwrap(), out.to_str().unwrap(), &sample_payload(), true).unwrap();
            let items = outline_items(&Document::load_mem(&std::fs::read(&out).unwrap()).unwrap());
            assert_eq!(items, vec![(b"Start".to_vec(), false)], "once, and as the file's own");
        }
        let _ = std::fs::remove_file(saved);
        let _ = std::fs::remove_file(out);
    }

    /// The copies 0.2.1 appended to the outline on every save go — non-ASCII
    /// titles too, written the way it wrote them — and the file's own outline,
    /// even an item that happens to share a bookmark's title and page, stays.
    #[test]
    fn old_bookmark_copies_go_and_the_file_s_own_outline_stays() {
        let title = "Façade (east)";
        let payload = SavePayload {
            bookmarks: vec![crate::model::Bookmark { id: "b".into(), title: title.into(), page: 0, children: vec![], is_pdf_outline: false }],
            ..Default::default()
        };
        // a file as 0.2.1 left it: its own item, then two unmarked copies
        let dir = std::env::temp_dir();
        let first = dir.join(format!("foenix-legacy-bm-{}.pdf", std::process::id()));
        apply_payload_and_save(Document::load_mem(&make_pdf(1)).unwrap(), first.to_str().unwrap(), &payload, false).unwrap();
        let mut doc = Document::load_mem(&std::fs::read(&first).unwrap()).unwrap();
        let page = *doc.get_pages().get(&1).unwrap();
        let root = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        let outlines = doc.get_dictionary(root).unwrap().get(b"Outlines").unwrap().as_reference().unwrap();
        let legacy: Vec<u8> = b"Fa\xe7ade \\(east\\)".to_vec();
        let own = doc.add_object(lopdf::dictionary! {
            "Title" => Object::String(legacy.clone(), lopdf::StringFormat::Literal),
            "Parent" => outlines,
            "Dest" => vec![Object::Reference(page), "XYZ".into(), 0.into(), 792.into(), 0.into()],
        });
        let copy = |doc: &mut Document| doc.add_object(lopdf::dictionary! {
            "Title" => Object::String(legacy.clone(), lopdf::StringFormat::Literal),
            "Parent" => outlines,
            "Dest" => vec![Object::Reference(page), "XYZ".into(), Object::Null, Object::Null, Object::Null],
        });
        let (c1, c2) = (copy(&mut doc), copy(&mut doc));
        let ids = [own, c1, c2];
        for (i, id) in ids.iter().enumerate() {
            let d = doc.get_dictionary_mut(*id).unwrap();
            if i > 0 { d.set("Prev", Object::Reference(ids[i - 1])); }
            if i + 1 < ids.len() { d.set("Next", Object::Reference(ids[i + 1])); }
        }
        let o = doc.get_dictionary_mut(outlines).unwrap();
        o.set("First", Object::Reference(own));
        o.set("Last", Object::Reference(c2));
        o.set("Count", 3);
        let mut bytes = vec![];
        doc.save_to(&mut bytes).unwrap();
        let _ = std::fs::remove_file(&first);
        let (from, to) = (b"<foenix:Version>2</foenix:Version>", b"<foenix:Version>1</foenix:Version>");
        let at = bytes.windows(from.len()).position(|w| w == from).expect("an uncompressed XMP packet");
        bytes[at..at + from.len()].copy_from_slice(to);

        let out = dir.join(format!("foenix-legacy-bm-out-{}.pdf", std::process::id()));
        apply_payload_and_save(Document::load_mem(&bytes).unwrap(), out.to_str().unwrap(), &payload, false).unwrap();
        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let _ = std::fs::remove_file(&out);
        let items = outline_items(&saved);
        assert_eq!(items.len(), 2, "{items:?}");
        assert_eq!(items[0], (legacy, false), "the file's own item, with its own destination, stays");
        assert!(items[1].1, "and one marked copy of the bookmark");

        // in a current file an unmarked item is always the file's own
        let again = dir.join(format!("foenix-legacy-bm-again-{}.pdf", std::process::id()));
        apply_payload_and_save(saved, again.to_str().unwrap(), &payload, false).unwrap();
        let items = outline_items(&Document::load_mem(&std::fs::read(&again).unwrap()).unwrap());
        let _ = std::fs::remove_file(&again);
        assert_eq!(items.len(), 2, "{items:?}");
    }

    /// external AEC PDF Library 18 writes `\n\nendstream` after `/Length` bytes on
    /// image XObjects (reproduced from `200627.Signatures.pdf`). lopdf 0.36's
    /// stream parser consumes at most one EOL before `endstream` and silently
    /// backtracks to `Object::Dictionary`, dropping the stream payload so
    /// snapshots capture empty boxes and saves lose the images. `load_pdf_mem`
    /// must recover those streams while leaving plain dictionaries untouched.
    #[test]
    fn load_pdf_mem_recovers_streams_with_extra_eol_before_endstream() {
        let img_bytes: &[u8] = b"\x01\x02\x03\x04\x00\x00";
        let form_stream = b"150 0 0 150 0 0 cm /Im1 Do";

        let mut buf: Vec<u8> = b"%PDF-1.4\n".to_vec();
        let mut offsets: Vec<usize> = Vec::new();
        let mut push_obj = |id: usize, body: &[u8]| {
            offsets.push(buf.len());
            buf.extend_from_slice(format!("{id} 0 obj").as_bytes());
            buf.extend_from_slice(body);
            buf.extend_from_slice(b"endobj\n");
        };

        push_obj(1, b"<</Type/Catalog/Pages 2 0 R>>\n");
        push_obj(2, b"<</Type/Pages/Kids[3 0 R]/Count 1>>\n");
        push_obj(3, b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 841]/Annots[4 0 R]>>\n");
        push_obj(4, b"<</Type/Annot/Subtype/Stamp/F 4/Rect[200 300 350 450]/AP<</N 5 0 R>>>>\n");

        let mut form_obj = format!(
            "<</Length {}/FormType 1/Subtype/Form/Type/XObject/BBox[0 0 150 150]/Resources<</XObject<</Im1 6 0 R>>>>>>\nstream\n",
            form_stream.len()
        )
        .into_bytes();
        form_obj.extend_from_slice(form_stream);
        form_obj.extend_from_slice(b"\nendstream\n");
        push_obj(5, &form_obj);

        // Double newline before `endstream`, plus nested `/DecodeParms` dict.
        let mut img_obj = format!(
            "<</Length {}/Type/XObject/Subtype/Image/Width 2/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/DecodeParms<</K -1/Columns 2>>>>\nstream\n",
            img_bytes.len()
        )
        .into_bytes();
        img_obj.extend_from_slice(img_bytes);
        img_obj.extend_from_slice(b"\n\nendstream\n");
        push_obj(6, &img_obj);

        // Plain dictionary that happens to carry `/Length`: must stay a dictionary.
        push_obj(7, b"<</Length 42/Note(not a stream)>>\n");

        // Stream with inaccurate `/Length`: recovered via `endstream`/`endobj` fallback.
        push_obj(8, b"<</Length 999>>\nstream\nABCD\nendstream\n");

        let xref_pos = buf.len();
        buf.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len() + 1).as_bytes());
        for off in &offsets {
            buf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        buf.extend_from_slice(
            format!("trailer<</Size {}/Root 1 0 R>>\nstartxref\n{xref_pos}\n%%EOF\n", offsets.len() + 1).as_bytes(),
        );

        // Confirm raw lopdf 0.36 actually demotes obj 6 to a dictionary.
        let raw_doc = Document::load_mem(&buf).unwrap();
        assert!(matches!(raw_doc.get_object((6, 0)).unwrap(), Object::Dictionary(_)));

        // `load_pdf_mem` recovers obj 6 and obj 8 as streams, leaves obj 7 as a dict.
        let fixed = crate::pdf::load_pdf_mem(&buf).unwrap();
        match fixed.get_object((6, 0)).unwrap() {
            Object::Stream(s) => assert_eq!(s.content.as_slice(), img_bytes),
            other => panic!("expected recovered image stream, got {other:?}"),
        }
        assert!(matches!(fixed.get_object((7, 0)).unwrap(), Object::Dictionary(_)));
        match fixed.get_object((8, 0)).unwrap() {
            Object::Stream(s) => assert_eq!(s.content.as_slice(), b"ABCD"),
            other => panic!("expected fallback-recovered stream, got {other:?}"),
        }

        // End-to-end snapshot capture over the stamp annotation carries the image stream intact.
        let snap = crate::pdf::snapshot_region_bytes(
            None,
            Some(buf),
            0,
            [190.0, 290.0, 360.0, 460.0],
            Some(crate::pdf::SnapshotInclude {
                markups: vec![],
                calibrations: serde_json::json!([]),
                annotations: true,
            }),
        )
        .unwrap();
        assert_eq!(snap.ops, 1);
        let snap_doc = Document::load_mem(&snap.pdf).unwrap();
        let img_content = snap_doc.objects.values().find_map(|o| match o {
            Object::Stream(s)
                if s.dict.get(b"Subtype").ok().and_then(|v| v.as_name().ok()) == Some(b"Image".as_slice()) =>
            {
                Some(s.content.clone())
            }
            _ => None,
        });
        assert_eq!(img_content.as_deref(), Some(img_bytes));
    }

    /// A white fill (`#ffffff`) must paint solid white (1 1 1 rg at full
    /// opacity, no translucent ExtGState) across shapes, text boxes and stamps
    /// so it blocks out whatever sits behind it.
    #[test]
    fn white_fill_is_opaque_on_shapes_textboxes_and_stamps() {
        let rect = Markup {
            id: "r".into(),
            kind: "rectangle".into(),
            points: vec![Pt { x: 40.0, y: 40.0 }, Pt { x: 140.0, y: 100.0 }],
            color: "#000000".into(),
            fill_color: Some("#ffffff".into()),
            opacity: 1.0,
            line_width: 1.0,
            ..Default::default()
        };
        let tb = Markup {
            id: "t".into(),
            kind: "textbox".into(),
            points: vec![Pt { x: 160.0, y: 40.0 }],
            text: Some("White box".into()),
            width: Some(120.0),
            height: Some(40.0),
            color: "#000000".into(),
            fill_color: Some("#ffffff".into()),
            opacity: 1.0,
            line_width: 1.0,
            ..Default::default()
        };
        let stamp = Markup {
            id: "s".into(),
            kind: "stamp".into(),
            points: vec![Pt { x: 40.0, y: 140.0 }],
            text: Some("APPROVED".into()),
            width: Some(110.0),
            height: Some(34.0),
            color: "#c62828".into(),
            fill_color: Some("#ffffff".into()),
            opacity: 1.0,
            line_width: 2.0,
            ..Default::default()
        };
        let (doc, annots) = save_and_read(vec![rect, tb, stamp]);
        let ap_content = |id: &str| {
            let a = annot_named(&annots, id);
            let ap = doc.dereference(a.get(b"AP").unwrap()).unwrap().1.as_dict().unwrap();
            let s = doc.dereference(ap.get(b"N").unwrap()).unwrap().1.as_stream().unwrap();
            let raw = s.decompressed_content().unwrap_or_else(|_| s.content.clone());
            (String::from_utf8_lossy(&raw).into_owned(), s.dict.clone())
        };
        for id in ["r", "t", "s"] {
            let (ops, dict) = ap_content(id);
            assert!(ops.contains("1 1 1 rg"), "{id}: expected white fill in AP:\n{ops}");
            assert!(ops.lines().any(|l| l.trim() == "B" || l.trim() == "f"), "{id}: expected fill paint op:\n{ops}");
            let has_gs = dict
                .get(b"Resources")
                .ok()
                .and_then(|r| doc.dereference(r).ok())
                .and_then(|(_, o)| o.as_dict().ok())
                .and_then(|d| d.get(b"ExtGState").ok())
                .is_some();
            assert!(!has_gs, "{id}: opaque white fill should not introduce translucent ExtGState");
        }
    }

    /// Separate Y Scale (`yScale` on a Calibration) scales horizontal and vertical
    /// components independently for lengths, diagonals, areas, volumes and radii,
    /// and survives an XMP save/load round-trip intact.
    #[test]
    fn separate_y_scale_measurements_and_xmp_roundtrip() {
        // X: 1" (72 pt) = 10', Y: 1" (72 pt) = 2'
        let cals = serde_json::json!([
            {
                "id": "cal-xy",
                "page": 0,
                "label": "X: 1\" = 10', Y: 1\" = 2'",
                "pdfDistance": 72.0,
                "realDistance": 10.0,
                "unit": "ft",
                "precision": 2,
                "yScale": {
                    "label": "1\" = 2'",
                    "pdfDistance": 72.0,
                    "realDistance": 2.0,
                    "unit": "ft"
                }
            }
        ]);
        let mk = |kind: &str, points: Vec<Pt>| Markup {
            id: kind.into(),
            kind: kind.into(),
            page: 0,
            points,
            ..Default::default()
        };
        // 72 pt horizontal -> 10.00'
        assert_eq!(
            crate::pdf::compute_label_for(&mk("measure-length", vec![Pt { x: 0.0, y: 0.0 }, Pt { x: 72.0, y: 0.0 }]), &cals),
            "10.00'"
        );
        // 72 pt vertical -> 2.00'
        assert_eq!(
            crate::pdf::compute_label_for(&mk("measure-length", vec![Pt { x: 0.0, y: 0.0 }, Pt { x: 0.0, y: 72.0 }]), &cals),
            "2.00'"
        );
        // 21.6 pt X (= 3') and 144 pt Y (= 4') -> 3-4-5 diagonal = 5.00'
        assert_eq!(
            crate::pdf::compute_label_for(&mk("measure-length", vec![Pt { x: 0.0, y: 0.0 }, Pt { x: 21.6, y: 144.0 }]), &cals),
            "5.00'"
        );
        // 72 pt × 72 pt rectangle -> 10' × 2' = 20.00 ft²
        let rect_pts = vec![
            Pt { x: 0.0, y: 0.0 },
            Pt { x: 72.0, y: 0.0 },
            Pt { x: 72.0, y: 72.0 },
            Pt { x: 0.0, y: 72.0 },
        ];
        assert_eq!(crate::pdf::compute_label_for(&mk("measure-area", rect_pts.clone()), &cals), "20.00 ft²");
        // Volume with depth 3' -> 60.00 ft³
        let mut vol = mk("measure-volume", rect_pts);
        vol.depth = Some(3.0);
        assert_eq!(crate::pdf::compute_label_for(&vol, &cals), "60.00 ft³");
        // Radius of 72 pt × 72 pt box -> max(5', 1') = 5.00'
        assert_eq!(
            crate::pdf::compute_label_for(&mk("measure-radius", vec![Pt { x: 0.0, y: 0.0 }, Pt { x: 72.0, y: 72.0 }]), &cals),
            "R 5.00'"
        );

        // Viewport with separate Y scale takes precedence for points inside it
        let cals_with_vp = serde_json::json!([
            cals[0].clone(),
            {
                "id": "vp-xy",
                "page": 0,
                "name": "Profile",
                "viewport": { "x": 100.0, "y": 100.0, "w": 200.0, "h": 200.0 },
                "label": "X: 1\" = 50', Y: 1\" = 5'",
                "pdfDistance": 72.0,
                "realDistance": 50.0,
                "unit": "ft",
                "yScale": {
                    "label": "1\" = 5'",
                    "pdfDistance": 72.0,
                    "realDistance": 5.0,
                    "unit": "ft"
                }
            }
        ]);
        assert_eq!(
            crate::pdf::compute_label_for(&mk("measure-length", vec![Pt { x: 110.0, y: 110.0 }, Pt { x: 110.0, y: 182.0 }]), &cals_with_vp),
            "5.00'"
        );
        assert_eq!(
            crate::pdf::compute_label_for(&mk("measure-length", vec![Pt { x: 110.0, y: 110.0 }, Pt { x: 182.0, y: 110.0 }]), &cals_with_vp),
            "50.00'"
        );

        // Save/load round-trip preserves yScale and precision in XMP
        let dir = std::env::temp_dir().join("foenix_test_yscale");
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("yscale_out.pdf");
        let doc = Document::load_mem(&make_pdf(1)).unwrap();
        let payload = SavePayload {
            markups: vec![],
            calibrations: cals_with_vp.clone(),
            bookmarks: vec![],
            meta: crate::model::DocMeta::default(),
            custom_columns: vec![],
            layers: serde_json::json!([]),
            ..Default::default()
        };
        apply_payload_and_save(doc, out.to_str().unwrap(), &payload, false).unwrap();
        let loaded = extract_foenix_data(Some(out.to_str().unwrap().to_string()), None)
            .unwrap()
            .expect("XMP payload missing");
        assert_eq!(loaded.calibrations, cals_with_vp);
    }

    /// ISO 32000 incremental save appends only dirty objects + xref + /Prev,
    /// round-trips markups/deletions cleanly through lopdf & PDFium, and
    /// automatically compacts on the 6th save.
    #[test]
    fn incremental_save_roundtrip_delete_and_autocompact() {
        use crate::pdf::{build_incremental_save_tail, load_pdf_mem, read_xmp};
        let mut bytes = make_pdf(2);
        let mut payload = sample_payload();
        assert!(!payload.markups.is_empty());
        let orig_count = payload.markups.len();

        // Save 1: incremental append onto base PDF (min_bytes = 0 in test)
        let tail1 = build_incremental_save_tail(&bytes, &payload, 0)
            .expect("incr 1")
            .unwrap_or_else(|| panic!("expected incremental tail; pdf tail = {:?}", String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(240)..])));
        assert!(tail1.windows(b"startxref".len()).any(|w| w == b"startxref"));
        assert!(tail1.windows(b"/Prev".len()).any(|w| w == b"/Prev"));
        bytes.extend_from_slice(&tail1);

        // Reload via lopdf and verify XMP + total annotations across all pages
        let doc1 = load_pdf_mem(&bytes).expect("reparse after incr 1");
        let (xmp1, _) = read_xmp(&doc1).expect("xmp after incr 1");
        assert_eq!(xmp1.markups.len(), orig_count);
        let total_annots = |d: &Document| -> usize {
            d.get_pages()
                .values()
                .map(|&pid| {
                    d.get_dictionary(pid)
                        .ok()
                        .and_then(|pd| pd.get(b"Annots").ok())
                        .and_then(|o| match o {
                            Object::Reference(r) => d.get_object(*r).ok(),
                            other => Some(other),
                        })
                        .and_then(|o| o.as_array().ok())
                        .map(|a| a.len())
                        .unwrap_or(0)
                })
                .sum()
        };
        assert_eq!(total_annots(&doc1), orig_count);

        // Also verify PDFium parses the incrementally updated PDF with identical page count
        crate::render::init(None);
        let n_pdfium = crate::render::open_blocking("incr_test".into(), bytes.clone()).expect("PDFium open incr 1");
        assert_eq!(n_pdfium, 2);
        crate::render::close_blocking("incr_test".into());

        // Save 2: delete all markups via incremental update -> /Annots must become empty
        payload.markups.clear();
        let tail2 = build_incremental_save_tail(&bytes, &payload, 0)
            .expect("incr 2")
            .expect("second incremental save");
        bytes.extend_from_slice(&tail2);

        let doc2 = load_pdf_mem(&bytes).expect("reparse after incr 2");
        let (xmp2, _) = read_xmp(&doc2).expect("xmp after incr 2");
        assert!(xmp2.markups.is_empty());
        assert_eq!(total_annots(&doc2), 0, "deleted markups must be removed from page /Annots in incremental save");

        // Saves 3, 4, 5 succeed incrementally; save 6 returns None to trigger auto-compaction
        for step in 3..=5 {
            let t = build_incremental_save_tail(&bytes, &payload, 0)
                .expect("incr step")
                .unwrap_or_else(|| panic!("expected incremental tail on save {step}"));
            bytes.extend_from_slice(&t);
        }
        let sixth = build_incremental_save_tail(&bytes, &payload, 0).expect("incr 6");
        assert!(sixth.is_none(), "6th consecutive incremental save must trigger full compaction");

        // Full save resets /FxIncrCount so the next save is incremental again
        let tmp = std::env::temp_dir().join(format!("foenix-incr-compact-{}.pdf", std::process::id()));
        apply_payload_and_save(load_pdf_mem(&bytes).unwrap(), tmp.to_str().unwrap(), &payload, false).unwrap();
        let compacted = std::fs::read(&tmp).unwrap();
        let _ = std::fs::remove_file(&tmp);
        assert!(compacted.len() < bytes.len(), "compacted PDF should be smaller than 5x incremental chain");
        assert!(
            build_incremental_save_tail(&compacted, &payload, 0).unwrap().is_some(),
            "after full compaction, incremental saves resume cleanly"
        );
    }

    #[test]
    fn disk_direct_open_and_native_image_export_work_end_to_end() {
        use crate::optimize::export_pages_as_images_blocking;
        use crate::pdf::open_pdf_file_inner;

        crate::render::init(None);
        let dir = std::env::temp_dir().join(format!("foenix_step2_step7_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pdf_path = dir.join("sample.pdf");
        let payload = sample_payload();
        apply_payload_and_save(Document::load_mem(&make_pdf(2)).unwrap(), pdf_path.to_str().unwrap(), &payload, false).unwrap();

        let key = format!("open_direct_{}", std::process::id());
        let (res, parsed) = open_pdf_file_inner(&key, pdf_path.to_str().unwrap()).expect("open_pdf_file_inner");
        assert!(!res.locked);
        assert!(res.stripped, "our saved annotations must be stripped from view copy");
        assert!(parsed.is_some());
        let info = res.doc_info.expect("doc_info");
        assert_eq!(info.num_pages, 2);
        let p = res.payload.expect("xmp payload");
        assert_eq!(p.markups.len(), payload.markups.len());

        // Native page box for pageSpace.ts (zero pdf.js needed)
        let bx = crate::render::page_box_blocking(key.clone(), 0).expect("page_box");
        assert!((bx.x1 - bx.x0 - 612.0).abs() < 1.0);
        assert!((bx.y1 - bx.y0 - 792.0).abs() < 1.0);

        // Native parallel PNG & JPEG export directly from PDFium
        let pngs = export_pages_as_images_blocking(&key, &[0, 1], 1.0, "png", 92, dir.to_str().unwrap(), "sheet")
            .expect("export png");
        assert_eq!(pngs.len(), 2);
        for f in &pngs {
            let b = std::fs::read(f).unwrap();
            assert!(b.starts_with(b"\x89PNG\r\n\x1a\n"), "valid PNG signature for {f}");
        }
        let jpgs = export_pages_as_images_blocking(&key, &[0], 1.0, "jpeg", 88, dir.to_str().unwrap(), "sheet")
            .expect("export jpeg");
        assert_eq!(jpgs.len(), 1);
        let jb = std::fs::read(&jpgs[0]).unwrap();
        assert!(jb.starts_with(&[0xFF, 0xD8, 0xFF]), "valid JPEG signature");

        crate::render::close_blocking(key);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fast_open_and_background_hydration_roundtrip_and_strip_cleanly() {
        use crate::pdf::{hydrate_pdf_file_inner, open_pdf_fast_inner};

        crate::render::init(None);
        let dir = std::env::temp_dir().join(format!("foenix_fast_open_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let pdf_path = dir.join("fast_sample.pdf");
        let payload = sample_payload();
        apply_payload_and_save(
            Document::load_mem(&make_pdf(3)).unwrap(),
            pdf_path.to_str().unwrap(),
            &payload,
            false,
        )
        .unwrap();

        let key = format!("open_fast_{}", std::process::id());
        // Phase 1: instant lazy PDFium-only open (0 full-file read, 0 lopdf parse)
        // with speculative Page 0 pre-render at 792x792 fit scale (`z = 1.0`, `dpr = 1.0`).
        let hint = crate::render::OpenPrefetchHint {
            avail_w: 612.0,
            avail_h: 792.0,
            dpr: 1.0,
            sharpen: true,
        };
        let fast = open_pdf_fast_inner(&key, pdf_path.to_str().unwrap(), Some(hint)).expect("open_pdf_fast_inner");
        assert!(!fast.locked);
        let info = fast.doc_info.expect("fast doc_info");
        assert_eq!(info.num_pages, 3);
        assert_eq!(info.page_sizes.len(), 3);
        assert_eq!(info.page_rotations.len(), 3);

        // Both a full tile and parallel strip sub-tiles hit the speculative Page 0 slot!
        let strip_top = crate::render::tile_blocking(key.clone(), 0, 1.0, 0.0, 0.0, 612, 396, true)
            .expect("page 0 top strip from speculative render");
        assert_eq!(strip_top.len(), 612 * 396 * 4);
        let strip_bot = crate::render::tile_blocking(key.clone(), 0, 1.0, 0.0, 396.0, 612, 396, true)
            .expect("page 0 bottom strip from speculative render");
        assert_eq!(strip_bot.len(), 612 * 396 * 4);

        // Phase 2: background hydration reads once, parses once, strips adopted annots in-place
        let (hyd, parsed) = hydrate_pdf_file_inner(&key).expect("hydrate_pdf_file_inner");
        assert!(parsed.is_some(), "hydration must populate DocCache document");
        assert!(hyd.stripped, "saved Foenix annotations must be stripped in-place");
        assert!(!hyd.stripped_pages.is_empty(), "stripped_pages must report affected pages");
        assert!(hyd.outline.is_some(), "swap_bytes must return cleaned PDF outline");
        let p = hyd.payload.expect("hydrated XMP payload");
        assert_eq!(p.markups.len(), payload.markups.len());

        // Page 0 continues rendering cleanly after in-place byte swap
        let tile1 = crate::render::tile_blocking(key.clone(), 0, 1.0, 0.0, 0.0, 200, 200, true)
            .expect("page 0 tile after hydration swap");
        assert_eq!(tile1.len(), 200 * 200 * 4);

        crate::render::close_blocking(key);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn compressed_xmp_and_fxblobs_dedup_roundtrip_and_incremental_reuse() {
        use crate::pdf::{build_incremental_save_tail, load_pdf_mem, read_xmp};
        use base64::Engine;

        // Build two markups sharing an identical 100 KB pseudo-random payload (incompressible
        // enough to clearly prove `/FxBlobs` dedup & incremental zero-rewrite), plus a capture photo.
        let mut big_blob = String::with_capacity(110_000);
        big_blob.push_str("data:application/octet-stream;base64,");
        let mut x: u64 = 0x1234_5678_9abc_def0;
        const ALPH: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        for _ in 0..100_000 {
            x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            big_blob.push(ALPH[((x >> 58) & 63) as usize] as char);
        }

        let mut payload = sample_payload();
        let mut m1 = payload.markups[0].clone();
        m1.id = "blob-1".into();
        m1.captures = Some(serde_json::json!([{ "id": "c1", "dataUrl": big_blob.clone() }]));
        let mut m2 = payload.markups[0].clone();
        m2.id = "blob-2".into();
        m2.captures = Some(serde_json::json!([{ "id": "c2", "dataUrl": big_blob.clone() }]));
        payload.markups.push(m1);
        payload.markups.push(m2);

        let tmp = std::env::temp_dir().join(format!("foenix-xmp-blobs-{}.pdf", std::process::id()));
        apply_payload_and_save(Document::load_mem(&make_pdf(2)).unwrap(), tmp.to_str().unwrap(), &payload, false).unwrap();
        let bytes1 = std::fs::read(&tmp).unwrap();
        let _ = std::fs::remove_file(&tmp);

        let doc1 = load_pdf_mem(&bytes1).unwrap();
        // Verify /FxBlobs deduplicated both identical 100 KB blobs to 1 single indirect stream
        let blobs_dict = doc1.catalog().unwrap().get(b"FxBlobs").unwrap().as_dict().unwrap();
        assert_eq!(blobs_dict.len(), 1, "two identical 100KB blobs must deduplicate to 1 /FxBlobs stream");

        // Verify transparent hydration on read_xmp
        let (back, _) = read_xmp(&doc1).expect("read_xmp");
        let b1 = back.markups.iter().find(|m| m.id == "blob-1").unwrap();
        let b2 = back.markups.iter().find(|m| m.id == "blob-2").unwrap();
        assert_eq!(b1.captures.as_ref().unwrap()[0]["dataUrl"].as_str().unwrap(), big_blob);
        assert_eq!(b2.captures.as_ref().unwrap()[0]["dataUrl"].as_str().unwrap(), big_blob);

        // Incremental save modifying a small text markup must NOT rewrite the 100 KB blob!
        let mut payload2 = payload.clone();
        payload2.markups[0].text = Some("Quick incremental edit".into());
        let tail = build_incremental_save_tail(&bytes1, &payload2, 0)
            .expect("incr tail")
            .expect("should produce incremental tail");
        assert!(
            tail.len() < 20_000,
            "incremental tail must reuse existing 100KB /FxBlobs stream untouched (got {} bytes)",
            tail.len()
        );
        let mut bytes2 = bytes1.clone();
        bytes2.extend_from_slice(&tail);
        let doc2 = load_pdf_mem(&bytes2).unwrap();
        let (back2, _) = read_xmp(&doc2).expect("read_xmp after incr");
        assert_eq!(back2.markups[0].text.as_deref(), Some("Quick incremental edit"));
        assert_eq!(
            back2.markups.iter().find(|m| m.id == "blob-1").unwrap().captures.as_ref().unwrap()[0]["dataUrl"].as_str().unwrap(),
            big_blob
        );

        // Verify backwards compatibility: legacy uncompressed plain-JSON <foenix:Data> still reads!
        let mut legacy_doc = Document::load_mem(&make_pdf(1)).unwrap();
        let legacy_json = serde_json::to_vec(&sample_payload()).unwrap();
        let legacy_b64 = base64::engine::general_purpose::STANDARD.encode(&legacy_json);
        let legacy_xml = format!(
            "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
             <x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
             <rdf:Description rdf:about=\"\" xmlns:foenix=\"https://foenixpdf.io/ns/\">\n\
             <foenix:Version>2</foenix:Version><foenix:Data>{legacy_b64}</foenix:Data>\n\
             </rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end=\"w\"?>"
        );
        let mid = legacy_doc.add_object(lopdf::Object::Stream(lopdf::Stream::new(
            lopdf::dictionary! { "Type" => "Metadata", "Subtype" => "XML" },
            legacy_xml.into_bytes(),
        )));
        let root_id = legacy_doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        crate::pdf::with_dict_pub(&mut legacy_doc, root_id, |d| d.set("Metadata", lopdf::Object::Reference(mid)));
        let (legacy_back, ver) = read_xmp(&legacy_doc).expect("legacy uncompressed XMP must still parse");
        assert_eq!(ver, 2);
        assert_eq!(legacy_back.markups.len(), sample_payload().markups.len());
    }

    #[test]
    fn write_page_labels_sets_and_clears_catalog_entry() {
        let mut doc = Document::load_mem(&make_pdf(2)).unwrap();
        assert!(doc.catalog().unwrap().get(b"PageLabels").is_err());

        crate::pdf::write_page_labels(&mut doc, &["A1.01".into(), "A1.02".into()]);
        assert!(doc.catalog().unwrap().get(b"PageLabels").is_ok(), "custom labels must write /PageLabels");

        // Resetting back to default 1, 2 numbering removes stale /PageLabels from the catalog
        crate::pdf::write_page_labels(&mut doc, &["1".into(), "2".into()]);
        assert!(
            doc.catalog().unwrap().get(b"PageLabels").is_err(),
            "resetting page labels to default 1..N must clear /PageLabels"
        );
    }

    #[test]
    fn extract_strips_foenix_xmp_annots_and_stale_page_labels_and_prunes_dead_objects() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let saved = dir.join("extract-src-with-meta.pdf");
        let mut payload = sample_payload();
        payload.page_labels = Some(vec!["A1.01".into(), "A1.02".into(), "A1.03".into()]);
        let src_doc = Document::load_mem(&make_pdf(3)).unwrap();
        let orig_obj_count = src_doc.objects.len();
        apply_payload_and_save(src_doc, saved.to_str().unwrap(), &payload, false).unwrap();

        // Confirm saved file carries XMP, /PageLabels, and our annotation on page 1
        let saved_bytes = std::fs::read(&saved).unwrap();
        let saved_doc = Document::load_mem(&saved_bytes).unwrap();
        assert!(crate::pdf::read_xmp(&saved_doc).is_some());
        assert!(saved_doc.catalog().unwrap().get(b"PageLabels").is_ok());

        // Extract only page 2 (0-based index 1)
        let res = page_op(
            Some(saved.to_str().unwrap().to_string()),
            None,
            PageOp::Extract { pages: vec![1] },
        )
        .unwrap();
        let ext_bytes = bytes_of(res);
        let ext_doc = Document::load_mem(&ext_bytes).unwrap();
        assert_eq!(ext_doc.get_pages().len(), 1);
        assert!(crate::pdf::read_xmp(&ext_doc).is_none(), "extracted subset must not leak source Foenix XMP");
        assert!(
            ext_doc.catalog().unwrap().get(b"PageLabels").is_err(),
            "extracted subset must not carry stale /PageLabels from source document"
        );
        // Must have pruned deleted pages & dead annotation/XMP objects
        assert!(
            ext_doc.objects.len() < orig_obj_count,
            "extracted 1-page PDF ({} objs) should be pruned smaller than 3-page source ({} objs)",
            ext_doc.objects.len(),
            orig_obj_count
        );

        // Extracting out-of-range pages must fail cleanly rather than producing a 0-page PDF
        assert!(page_op(Some(saved.to_str().unwrap().to_string()), None, PageOp::Extract { pages: vec![99] }).is_err());

        // Flattened export preserves custom /PageLabels
        let flat = dir.join("flatten-with-labels.pdf");
        let flat_src = Document::load_mem(&make_pdf(3)).unwrap();
        apply_payload_and_save(flat_src, flat.to_str().unwrap(), &payload, true).unwrap();
        let flat_doc = Document::load_mem(&std::fs::read(&flat).unwrap()).unwrap();
        assert!(
            flat_doc.catalog().unwrap().get(b"PageLabels").is_ok(),
            "flattened export must keep custom /PageLabels"
        );
    }

    #[test]
    fn diff_incremental_save_reuses_unchanged_annotations_and_skips_untouched_pages() {
        use crate::pdf::{build_incremental_save_tail, load_pdf_mem};
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let saved = dir.join("diff-incr-reuse.pdf");

        let mut payload = sample_payload();
        payload.markups.clear();
        for i in 0..10 {
            let page = if i < 5 { 0 } else { 1 };
            payload.markups.push(Markup {
                id: format!("m-{i}"),
                kind: "rect".into(),
                page,
                points: vec![
                    Pt { x: 40.0 + (i as f64) * 20.0, y: 40.0 },
                    Pt { x: 90.0 + (i as f64) * 20.0, y: 90.0 },
                ],
                color: "#cc2200".into(),
                line_width: 2.0,
                opacity: 1.0,
                ..Default::default()
            });
        }
        payload.calibrations = serde_json::json!([
            { "id": "c0", "page": -1, "label": "1:100", "pdfDistance": 72.0, "realDistance": 100.0, "unit": "mm" }
        ]);

        apply_payload_and_save(Document::load_mem(&make_pdf(2)).unwrap(), saved.to_str().unwrap(), &payload, false).unwrap();
        let bytes1 = std::fs::read(&saved).unwrap();
        let doc1 = load_pdf_mem(&bytes1).unwrap();
        let pages1 = doc1.get_pages();
        let p0_id = pages1[&1];
        let p1_id = pages1[&2];

        // Collect (nm -> ObjectId) across both pages after save 1.
        let collect_annots = |d: &Document, pid: lopdf::ObjectId| -> Vec<(String, lopdf::ObjectId)> {
            let mut out = Vec::new();
            let arr = match d.get_dictionary(pid).unwrap().get(b"Annots").unwrap() {
                lopdf::Object::Array(a) => a.clone(),
                lopdf::Object::Reference(r) => d.get_object(*r).unwrap().as_array().unwrap().clone(),
                _ => Vec::new(),
            };
            for o in arr {
                if let lopdf::Object::Reference(aid) = o {
                    let ad = d.get_dictionary(aid).unwrap();
                    assert!(ad.get(crate::pdf::FXHASH_KEY).is_ok(), "every saved markup must carry /FxHash");
                    let nm = String::from_utf8_lossy(ad.get(b"NM").unwrap().as_str().unwrap()).into_owned();
                    out.push((nm, aid));
                }
            }
            out
        };
        let p0_before = collect_annots(&doc1, p0_id);
        let p1_before = collect_annots(&doc1, p1_id);
        assert_eq!(p0_before.len(), 5);
        assert_eq!(p1_before.len(), 5);

        // Edit ONLY m-2 on page 0 -> incremental save must reuse the other 9 ObjectIds untouched!
        let mut payload2 = payload.clone();
        payload2.markups[2].color = "#0055ff".into();
        let tail = build_incremental_save_tail(&bytes1, &payload2, 0).unwrap().expect("expected tail");
        let tail_str = String::from_utf8_lossy(&tail);
        // Untouched page 1 object must NOT appear in the incremental tail at all!
        let p1_hdr = format!("{} {} obj", p1_id.0, p1_id.1);
        assert!(
            !tail_str.lines().any(|l| l == p1_hdr),
            "untouched page 1 ({p1_hdr}) should not be rewritten in incremental tail"
        );

        let mut bytes2 = bytes1.clone();
        bytes2.extend_from_slice(&tail);
        let doc2 = load_pdf_mem(&bytes2).unwrap();
        let p0_after = collect_annots(&doc2, p0_id);
        let p1_after = collect_annots(&doc2, p1_id);
        assert_eq!(p1_after, p1_before, "all 5 page-1 annotations must keep identical ObjectIds");
        assert_eq!(p0_after.len(), 5);
        for i in [0usize, 1, 3, 4] {
            assert_eq!(p0_after[i], p0_before[i], "untouched page-0 markup m-{i} must keep its ObjectId");
        }
        assert_ne!(p0_after[2].1, p0_before[2].1, "edited markup m-2 must allocate a fresh ObjectId");
        assert_eq!(p0_after[2].0, "m-2");

        // Reorder page-0 markups without editing content -> all 5 ObjectIds reused in the new order!
        let mut payload3 = payload2.clone();
        payload3.markups.swap(0, 4);
        let tail3 = build_incremental_save_tail(&bytes2, &payload3, 0).unwrap().expect("expected tail3");
        let mut bytes3 = bytes2.clone();
        bytes3.extend_from_slice(&tail3);
        let doc3 = load_pdf_mem(&bytes3).unwrap();
        let p0_reord = collect_annots(&doc3, p0_id);
        assert_eq!(p0_reord[0], p0_after[4], "m-4 moved to front while keeping its ObjectId");
        assert_eq!(p0_reord[4], p0_after[0], "m-0 moved to back while keeping its ObjectId");

        // Delete m-1 -> removes only m-1 while keeping the other 4 page-0 ObjectIds untouched!
        let mut payload4 = payload3.clone();
        payload4.markups.retain(|m| m.id != "m-1");
        let tail4 = build_incremental_save_tail(&bytes3, &payload4, 0).unwrap().expect("expected tail4");
        let mut bytes4 = bytes3.clone();
        bytes4.extend_from_slice(&tail4);
        let doc4 = load_pdf_mem(&bytes4).unwrap();
        let p0_del = collect_annots(&doc4, p0_id);
        assert_eq!(p0_del.len(), 4);
        assert!(p0_del.iter().all(|(nm, _)| nm != "m-1"));
        assert_eq!(p0_del[0], p0_reord[0]);
        assert_eq!(p0_del[1], p0_reord[2]);
        let _ = std::fs::remove_file(&saved);
    }

    #[test]
    fn measurement_label_font_size_style_and_reposition_save_cleanly() {
        let dir = std::env::temp_dir().join("foenix_test");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("meas_label_src.pdf");
        let out = dir.join("meas_label_out.pdf");
        std::fs::write(&src, make_pdf(1)).unwrap();

        let m = Markup {
            id: "ml-1".into(),
            kind: "measure-length".into(),
            page: 0,
            points: vec![Pt { x: 100.0, y: 200.0 }, Pt { x: 220.0, y: 200.0 }],
            color: "#d9534f".into(),
            line_width: 1.5,
            font_size: 6.0,
            font_family: "Courier".into(),
            bold: true,
            italic: true,
            label_pos: Some(Pt { x: 260.0, y: 140.0 }),
            layout_label: Some("500 mm".into()),
            ..Default::default()
        };
        let payload = SavePayload { markups: vec![m], ..sample_payload() };
        let doc = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc, out.to_str().unwrap(), &payload, false).unwrap();

        let saved = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let page_id = *saved.get_pages().get(&1).unwrap();
        let annot = annots_of(&saved, page_id)
            .into_iter()
            .find(|d| matches!(d.get(b"NM"), Ok(Object::String(s, _)) if s == b"ml-1"))
            .expect("measure-length annotation");

        let ap = ap_content(&saved, &annot);
        assert!(ap.contains("(500 mm) Tj"), "saved appearance paints measurement readout: {ap}");
        assert!(
            ap.contains(" 6 Tf") || ap.contains(" 6.0 Tf") || ap.contains(" 6.00 Tf"),
            "small measurement font size (6pt) must not be clamped to 9pt: {ap}"
        );
        assert!(
            !ap.contains("[3 2] 0 d"),
            "repositioned measurement label must not draw a dashed leader through the text: {ap}"
        );

        // Verify the AP's Font resources resolve the used font name to Courier-BoldOblique
        let ap_ref = annot.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let ap_stream = saved.get_object(ap_ref).unwrap().as_stream().unwrap();
        let res = ap_stream.dict.get(b"Resources").unwrap().as_dict().unwrap();
        let fonts = res.get(b"Font").unwrap().as_dict().unwrap();
        let has_courier_bi = fonts.iter().any(|(_, obj)| {
            saved
                .dereference(obj)
                .ok()
                .and_then(|(_, o)| o.as_dict().ok())
                .and_then(|d| d.get(b"BaseFont").ok())
                .and_then(|bf| bf.as_name().ok())
                .map(|n| n == b"Courier-BoldOblique")
                .unwrap_or(false)
        });
        assert!(has_courier_bi, "measurement label must use requested Courier Bold+Italic face: {fonts:?}");

        // Annotation /Rect must cover the moved label at view (260, 140) => user (260, 652)
        let r = rect_of(&annot);
        assert!(r[2] >= 260.0, "right edge covers moved label x=260: {r:?}");
        assert!(r[3] >= 792.0 - 140.0, "top edge covers moved label y=652: {r:?}");

        // Dimension with custom text override keeps its geometry intact and paints the custom label
        let dim = Markup {
            id: "dim-ovr".into(),
            kind: "dimension".into(),
            page: 0,
            points: vec![Pt { x: 80.0, y: 300.0 }, Pt { x: 200.0, y: 300.0 }],
            color: "#d9534f".into(),
            line_width: 1.5,
            font_size: 8.0,
            text: Some("500 TYP.".into()),
            ..Default::default()
        };
        let payload2 = SavePayload { markups: vec![dim], ..sample_payload() };
        let doc2 = Document::load_mem(&std::fs::read(&src).unwrap()).unwrap();
        apply_payload_and_save(doc2, out.to_str().unwrap(), &payload2, false).unwrap();
        let saved2 = Document::load_mem(&std::fs::read(&out).unwrap()).unwrap();
        let page_id2 = *saved2.get_pages().get(&1).unwrap();
        let annot2 = annots_of(&saved2, page_id2)
            .into_iter()
            .find(|d| matches!(d.get(b"NM"), Ok(Object::String(s, _)) if s == b"dim-ovr"))
            .expect("dimension annotation");
        let ap2 = ap_content(&saved2, &annot2);
        assert!(ap2.contains("(500 TYP.) Tj"), "dimension custom text must paint into PDF appearance: {ap2}");
        let (xmp2, _) = crate::pdf::read_xmp(&saved2).expect("xmp roundtrip");
        let rt_dim = xmp2.markups.iter().find(|x| x.id == "dim-ovr").unwrap();
        assert_eq!(rt_dim.text.as_deref(), Some("500 TYP."));
        assert_eq!(rt_dim.points.len(), 2);
        assert!((rt_dim.points[1].x - 200.0).abs() < 1e-6, "dimension geometry must remain unchanged");

        let _ = std::fs::remove_file(&src);
        let _ = std::fs::remove_file(&out);
    }
}
