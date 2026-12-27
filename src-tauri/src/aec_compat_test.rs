#![cfg(test)]

use crate::btx::{import_btx_bytes, serialize_btx_xml};
use crate::content_edit::{self, ItemOut};
use crate::convert::{dxf_bytes_to_pdf, image_files_to_pdf};
use crate::forms::{apply_form_fields_to_doc, extract_form_fields, PdfFormField};
use crate::import_annots::{
    import_external_markups_from_doc, strip_external_markup_annots_in_doc,
};
use crate::model::{
    FileAttachmentData, HyperlinkTarget, LegendRow, Markup, MarkupReply, Pt, RectBox,
    RedactionData, SavePayload,
};
use crate::optimize::{
    deskew_doc_pages, export_pdfa_bytes, reduce_doc_size, resize_doc_pages, split_pdf_sync as split_pdf,
    ReduceSizeOptions, SplitSpec,
};
use crate::pdf::{
    apply_redactions_to_doc, build_print_pdf_bytes, create_pdf, flatten_selection_sync as flatten_selection,
    list_flattened_markups_sync as list_flattened_markups, load_pdf_mem, save_pdf_flattened_sync as save_pdf_flattened,
    save_pdf_sync as save_pdf,
    search_folder_sync as search_folder,
    slip_sheet_smart_sync as slip_sheet_smart, unflatten_doc_markups, PrintJobOptions, RedactionBox,
};
use crate::security::{
    encrypt_pdf_bytes, inspect_security_bytes, inspect_signatures_bytes, sign_pdf_bytes,
    unlock_pdf_bytes, EncryptRequest, SignRequest,
};
use crate::summary::{build_summary_pdf_bytes, PdfSummaryRequest, SummaryMarkupItem};
use crate::xlsx::{build_xlsx_bytes, sync_xlsx_bytes, CellUpdate, XlsxExportRequest, XlsxExportRow};
use lopdf::{dictionary, Object, Stream, StringFormat};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Read;
use tauri::ipc::{InvokeResponseBody, IpcResponse};

fn resp_bytes(r: tauri::ipc::Response) -> Vec<u8> {
    match r.body().expect("response body") {
        InvokeResponseBody::Raw(b) => b,
        InvokeResponseBody::Json(s) => s.into_bytes(),
    }
}

fn text_of(items: &[ItemOut]) -> String {
    items
        .iter()
        .filter_map(|it| match it {
            ItemOut::Text { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn sample_markup(id: &str, kind: &str, pts: Vec<[f64; 2]>) -> Markup {
    let val = serde_json::json!({
        "id": id,
        "type": kind,
        "page": 0,
        "points": pts.into_iter().map(|[x, y]| serde_json::json!({"x": x, "y": y})).collect::<Vec<_>>(),
        "text": format!("Text for {id}"),
        "subject": format!("Subj {kind}"),
        "author": "Tester",
        "createdAt": 1700000000000i64,
        "modifiedAt": 1700000000000i64,
        "color": "#e5484d",
        "fillColor": "#38bdf8",
        "opacity": 0.9,
        "fillOpacity": 0.4,
        "lineWidth": 2.0,
        "lineStyle": "solid",
        "fontSize": 12.0,
        "fontFamily": "Helvetica",
        "bold": false,
        "italic": false,
        "rotation": 0.0,
        "layer": "Default",
        "status": "In Review",
        "locked": false,
        "label": format!("LBL-{id}"),
        "custom": {},
        "width": 120.0,
        "height": 36.0,
        "arrowStart": false,
        "arrowEnd": false
    });
    serde_json::from_value(val).expect("valid sample markup")
}

fn blank_pdf(w: f64, h: f64, pages: u32) -> Vec<u8> {
    resp_bytes(create_pdf(w, h, pages).expect("create_pdf"))
}

fn pdf_with_text(lines: &[(&str, f64, f64)]) -> Vec<u8> {
    let raw = blank_pdf(612.0, 792.0, 1);
    let mut doc = load_pdf_mem(&raw).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
    });
    let res_id = doc.add_object(dictionary! {
        "Font" => dictionary! { "F1" => font_id },
    });
    let mut stream = String::new();
    for (txt, x, y) in lines {
        stream.push_str(&format!("BT /F1 14 Tf 1 0 0 1 {x:.2} {y:.2} Tm ({txt}) Tj ET\n"));
    }
    let cid = doc.add_object(Stream::new(dictionary! {}, stream.into_bytes()));
    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(page_id) {
        d.set("Resources", res_id);
        d.set("Contents", cid);
    }
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn external_iso_32000_annotations_import_replies_status_and_no_dup_save() {
    let raw = blank_pdf(612.0, 792.0, 1);
    let mut doc = load_pdf_mem(&raw).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();

    let note_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "NM" => Object::String(b"ext-note-1".to_vec(), StringFormat::Literal),
        "Rect" => vec![50.0.into(), 700.0.into(), 70.0.into(), 720.0.into()],
        "C" => vec![1.0.into(), 0.8.into(), 0.0.into()],
        "T" => Object::String(b"Architect".to_vec(), StringFormat::Literal),
        "Subj" => Object::String(b"Door Note".to_vec(), StringFormat::Literal),
        "Contents" => Object::String(b"Check fire rating".to_vec(), StringFormat::Literal),
    });
    let reply_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "NM" => Object::String(b"ext-reply-1".to_vec(), StringFormat::Literal),
        "Rect" => vec![50.0.into(), 700.0.into(), 70.0.into(), 720.0.into()],
        "IRT" => note_id,
        "T" => Object::String(b"Contractor".to_vec(), StringFormat::Literal),
        "Contents" => Object::String(b"Confirmed 90-min rated".to_vec(), StringFormat::Literal),
    });
    let state_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "NM" => Object::String(b"ext-state-1".to_vec(), StringFormat::Literal),
        "Rect" => vec![50.0.into(), 700.0.into(), 70.0.into(), 720.0.into()],
        "IRT" => note_id,
        "StateModel" => Object::String(b"Review".to_vec(), StringFormat::Literal),
        "State" => Object::String(b"Accepted".to_vec(), StringFormat::Literal),
        "T" => Object::String(b"Engineer".to_vec(), StringFormat::Literal),
    });
    let cloud_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Polygon",
        "IT" => "PolygonCloud",
        "NM" => Object::String(b"ext-cloud-1".to_vec(), StringFormat::Literal),
        "Rect" => vec![100.0.into(), 500.0.into(), 260.0.into(), 620.0.into()],
        "Vertices" => vec![100.0.into(), 500.0.into(), 260.0.into(), 500.0.into(), 260.0.into(), 620.0.into(), 100.0.into(), 620.0.into()],
        "C" => vec![1.0.into(), 0.0.into(), 0.0.into()],
        "IC" => vec![1.0.into(), 0.9.into(), 0.9.into()],
        "CA" => 0.85f32,
        "Subj" => Object::String(b"Rev Cloud".to_vec(), StringFormat::Literal),
    });
    let callout_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "FreeText",
        "IT" => "FreeTextCallout",
        "NM" => Object::String(b"ext-callout-1".to_vec(), StringFormat::Literal),
        "Rect" => vec![200.0.into(), 400.0.into(), 360.0.into(), 480.0.into()],
        "CL" => vec![205.0.into(), 405.0.into(), 240.0.into(), 440.0.into(), 260.0.into(), 440.0.into()],
        "Contents" => Object::String(b"Install blocking".to_vec(), StringFormat::Literal),
    });
    let ef_stream_id = doc.add_object(Stream::new(dictionary! {}, b"hello spec file".to_vec()));
    let fs_id = doc.add_object(dictionary! {
        "Type" => "Filespec",
        "F" => Object::String(b"spec.txt".to_vec(), StringFormat::Literal),
        "EF" => dictionary! { "F" => ef_stream_id },
    });
    let attach_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "FileAttachment",
        "NM" => Object::String(b"ext-attach-1".to_vec(), StringFormat::Literal),
        "Rect" => vec![300.0.into(), 600.0.into(), 320.0.into(), 620.0.into()],
        "FS" => fs_id,
    });
    let link_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Link",
        "Rect" => vec![10.0.into(), 10.0.into(), 80.0.into(), 30.0.into()],
        "A" => dictionary! { "S" => "URI", "URI" => Object::String(b"https://example.com".to_vec(), StringFormat::Literal) },
    });

    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(page_id) {
        d.set(
            "Annots",
            vec![
                note_id.into(),
                reply_id.into(),
                state_id.into(),
                cloud_id.into(),
                callout_id.into(),
                attach_id.into(),
                link_id.into(),
            ],
        );
    }

    // 1. Import external markups
    let imported = import_external_markups_from_doc(&doc, &BTreeSet::new());
    assert_eq!(imported.markups.len(), 4, "expected note, cloud, callout, attachment");
    let note = imported.markups.iter().find(|m| m.kind == "note").expect("note imported");
    assert_eq!(note.status, "Accepted", "/State should populate parent markup status");
    assert_eq!(note.replies.as_ref().map(|r| r.len()).unwrap_or(0), 1, "/IRT reply should attach to parent note");
    assert_eq!(note.replies.as_ref().unwrap()[0].text, "Confirmed 90-min rated");

    let cloud = imported.markups.iter().find(|m| m.kind == "cloud").expect("PolygonCloud -> cloud");
    assert_eq!(cloud.color, "#ff0000");
    assert_eq!(cloud.points.len(), 4);

    let callout = imported.markups.iter().find(|m| m.kind == "callout").expect("FreeTextCallout -> callout");
    assert_eq!(callout.text.as_deref(), Some("Install blocking"));

    let att = imported.markups.iter().find(|m| m.kind == "file-attachment").expect("FileAttachment imported");
    assert_eq!(att.attachment.as_ref().unwrap().name, "spec.txt");

    // 2. Strip external markup annots for view: /Link MUST survive!
    let mut view_doc = doc.clone();
    let stripped = strip_external_markup_annots_in_doc(&mut view_doc);
    assert!(stripped >= 6);
    let rem_annots = view_doc
        .get_dictionary(page_id)
        .unwrap()
        .get(b"Annots")
        .unwrap()
        .as_array()
        .unwrap();
    assert_eq!(rem_annots.len(), 1, "only /Link annotation must remain");

    // 3. Re-save edited external markups via save_pdf with imported_annot_nms -> no duplicate annots!
    let mut src_bytes = Vec::new();
    doc.save_to(&mut src_bytes).unwrap();
    let tmp = std::env::temp_dir().join("fx_test_ext_roundtrip.pdf");
    let payload = SavePayload {
        markups: imported.markups.clone(),
        imported_annot_nms: Some(imported.imported_nms.clone()),
        ..Default::default()
    };
    save_pdf(None, Some(src_bytes), tmp.to_string_lossy().into(), payload, false).expect("save_pdf");
    let saved_bytes = std::fs::read(&tmp).unwrap();
    let _ = std::fs::remove_file(&tmp);
    let saved_doc = load_pdf_mem(&saved_bytes).unwrap();
    let spid = *saved_doc.get_pages().get(&1).unwrap();
    let saved_annots = saved_doc
        .get_dictionary(spid)
        .unwrap()
        .get(b"Annots")
        .unwrap()
        .as_array()
        .unwrap();
    assert_eq!(saved_annots.len(), 6, "old external annots must be replaced, not duplicated");
}

#[test]
fn native_xml_btx_roundtrip_and_foreign_cos_raw_and_utf16_and_legacy_zip() {
    let set = serde_json::json!({
        "id": "set-1",
        "name": "Electrical Symbols",
        "tools": [
            {
                "id": "p1",
                "name": "Conduit Run",
                "type": "polyline",
                "mode": "properties",
                "defaults": { "color": "#0055ff", "lineWidth": 3.0, "subject": "Conduit" }
            }
        ]
    });
    let xml = serialize_btx_xml(&set);
    assert!(xml.contains("<RevuToolSet"));
    assert!(xml.contains("<Raw>"));
    let parsed = import_btx_bytes(xml.as_bytes(), "fallback").expect("import native xml");
    assert_eq!(parsed["name"], "Electrical Symbols");
    assert_eq!(parsed["tools"][0]["name"], "Conduit Run");
    assert_eq!(parsed["tools"][0]["defaults"]["color"], "#0055ff");

    // Foreign AEC PDF .btx containing ONLY zlib-compressed COS dict in <Raw> (no <FoenixPreset>) + UTF-16 LE BOM
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;
    let cos = b"<< /Type /Annot /Subtype /Polygon /IT /PolygonCloud /Rect [0 0 100 100] /Vertices [0 0 100 0 100 100 0 100] /C [0 0.5 1] /Subj (HVAC Zone) /BS << /W 2.5 >> >>";
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
    enc.write_all(cos).unwrap();
    let zbytes = enc.finish().unwrap();
    let hex: String = zbytes.iter().map(|b| format!("{b:02X}")).collect();
    let foreign_xml = format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?><RevuToolSet><Name>External Tool Set</Name><ToolChestItem><Raw>{hex}</Raw></ToolChestItem></RevuToolSet>"
    );
    let mut utf16_bytes = vec![0xFFu8, 0xFEu8];
    for u in foreign_xml.encode_utf16() {
        utf16_bytes.extend_from_slice(&u.to_le_bytes());
    }
    let foreign = import_btx_bytes(&utf16_bytes, "fallback").expect("import foreign utf-16 xml btx");
    assert_eq!(foreign["name"], "External Tool Set");
    let tools = foreign["tools"].as_array().expect("tools array");
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0]["type"], "cloud");
    assert_eq!(tools[0]["defaults"]["subject"], "HVAC Zone");

    // Legacy zip .btx backward compatibility
    let mut zip_buf = std::io::Cursor::new(Vec::new());
    {
        let mut zw = zip::ZipWriter::new(&mut zip_buf);
        zw.start_file("toolset.json", zip::write::SimpleFileOptions::default()).unwrap();
        zw.write_all(serde_json::to_string(&set).unwrap().as_bytes()).unwrap();
        zw.finish().unwrap();
    }
    let legacy = import_btx_bytes(&zip_buf.into_inner(), "legacy").expect("import legacy zip btx");
    assert_eq!(legacy["name"], "Electrical Symbols");
}

#[test]
fn recoverable_flatten_and_selective_unflatten_preserves_page_content() {
    let base = pdf_with_text(&[("BASE DRAWING TEXT", 72.0, 720.0)]);
    let m1 = sample_markup("m1", "rectangle", vec![[100.0, 100.0], [220.0, 180.0]]);
    let m2 = sample_markup("m2", "line", vec![[50.0, 300.0], [300.0, 300.0]]);

    let tmp = std::env::temp_dir().join("fx_test_recoverable_flat.pdf");
    let payload = SavePayload { markups: vec![m1.clone(), m2.clone()], ..Default::default() };
    save_pdf_flattened(None, Some(base), tmp.to_string_lossy().into(), payload, true).expect("save_pdf_flattened");
    let flat_bytes = std::fs::read(&tmp).unwrap();
    let _ = std::fs::remove_file(&tmp);

    let listed = list_flattened_markups(None, Some(flat_bytes.clone())).expect("list_flattened_markups");
    assert_eq!(listed.len(), 2, "both flattened markups should be listed for recovery");

    let mut doc = load_pdf_mem(&flat_bytes).unwrap();
    let (restored, remaining) = unflatten_doc_markups(&mut doc, Some(&["m1".to_string()]), None).expect("unflatten m1");
    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].id, "m1");
    assert_eq!(remaining, 1, "m2 must remain flattened");

    let pid = *doc.get_pages().get(&1).unwrap();
    let items = content_edit::list_items(&doc, pid, None, true, false).unwrap();
    assert!(
        text_of(&items).contains("BASE DRAWING TEXT"),
        "unflattening must never disturb underlying page content"
    );

    let base2 = pdf_with_text(&[("SHEET 1", 72.0, 720.0)]);
    let flat_sel = flatten_selection(
        None,
        Some(base2),
        SavePayload { markups: vec![m2], ..Default::default() },
    )
    .expect("flatten_selection");
    let listed2 = list_flattened_markups(None, Some(flat_sel)).unwrap();
    assert_eq!(listed2.len(), 1);
    assert_eq!(listed2[0].id, "m2");
}

#[test]
fn permanent_redaction_physically_scrubs_underlying_text() {
    let base = pdf_with_text(&[("TOP SECRET SSN 123", 100.0, 700.0), ("PUBLIC TITLE BLOCK", 100.0, 300.0)]);
    let mut doc = load_pdf_mem(&base).unwrap();

    let count = apply_redactions_to_doc(
        &mut doc,
        &[RedactionBox {
            page: 0,
            view_rect: [90.0, 70.0, 320.0, 110.0],
            fill_color: Some("#000000".into()),
            text_color: Some("#ffffff".into()),
            overlay_text: Some("REDACTED".into()),
            exemption_code: Some("(b)(6)".into()),
        }],
        true,
    )
    .expect("apply_redactions_to_doc");
    assert_eq!(count, 1);

    let pid = *doc.get_pages().get(&1).unwrap();
    let items = content_edit::list_items(&doc, pid, None, true, false).unwrap();
    let all_text = text_of(&items);
    assert!(!all_text.contains("SECRET"), "redacted text MUST be physically scrubbed! got: {all_text}");
    assert!(all_text.contains("PUBLIC TITLE BLOCK"), "non-redacted text must survive! got: {all_text}");
    assert!(all_text.contains("REDACTED"), "overlay text should be painted! got: {all_text}");
}

#[test]
fn production_vector_print_modes_and_poster_tiling() {
    let arch_d = blank_pdf(1728.0, 2592.0, 1);
    let m = sample_markup("p1", "rectangle", vec![[100.0, 100.0], [400.0, 300.0]]);
    let payload = SavePayload { markups: vec![m], ..Default::default() };

    let poster_bytes = build_print_pdf_bytes(
        &arch_d,
        &PrintJobOptions {
            markup_mode: "with_markups".into(),
            pages: vec![0],
            scale_mode: "poster".into(),
            scale_factor: None,
            paper_size: Some([612.0, 792.0]),
            tile_overlap: Some(18.0),
            tile_marks: true,
            crop_view_rect: None,
            payload: Some(payload.clone()),
        },
    )
    .expect("poster print");
    let poster_doc = load_pdf_mem(&poster_bytes).unwrap();
    assert_eq!(poster_doc.get_pages().len(), 12, "ARCH D onto Letter with 18pt overlap should yield 3x4 = 12 tiles");

    let letter = pdf_with_text(&[("SHOULD NOT APPEAR", 72.0, 720.0)]);
    let mo_bytes = build_print_pdf_bytes(
        &letter,
        &PrintJobOptions {
            markup_mode: "markups_only".into(),
            pages: vec![0],
            scale_mode: "custom".into(),
            scale_factor: Some(0.5),
            paper_size: None,
            tile_overlap: None,
            tile_marks: false,
            crop_view_rect: None,
            payload: Some(payload),
        },
    )
    .expect("markups_only print");
    let mo_doc = load_pdf_mem(&mo_bytes).unwrap();
    let pid = *mo_doc.get_pages().get(&1).unwrap();
    let (w, h) = crate::pdf::page_media_size_pub(&mo_doc, pid);
    assert!((w - 306.0).abs() < 1.0 && (h - 396.0).abs() < 1.0, "50% scale should halve MediaBox, got {w}x{h}");
    let items = content_edit::list_items(&mo_doc, pid, None, true, false).unwrap();
    assert!(!text_of(&items).contains("SHOULD NOT APPEAR"));
}

#[test]
fn xlsx_takeoff_export_and_quantity_link_in_place_sync() {
    let req = XlsxExportRequest {
        document_name: "FloorPlan.pdf".into(),
        length_unit: "ft".into(),
        area_unit: "ft2".into(),
        volume_unit: "ft3".into(),
        custom_columns: vec!["Unit Cost".into()],
        rows: vec![
            XlsxExportRow {
                page: "A1.01".into(),
                label: "A-1".into(),
                subject: "Flooring".into(),
                kind: "measure-area".into(),
                space: "Kitchen".into(),
                author: "Est".into(),
                status: "Approved".into(),
                layer: "Takeoff".into(),
                count: 0.0,
                length: 40.0,
                area: 100.5,
                volume: 0.0,
                wall_area: 0.0,
                measurement: "100.50 ft²".into(),
                comment: "Tile".into(),
                custom: HashMap::from([("Unit Cost".into(), "$12.00".into())]),
            },
            XlsxExportRow {
                page: "A1.01".into(),
                label: "A-2".into(),
                subject: "Flooring".into(),
                kind: "measure-area".into(),
                space: "Lobby".into(),
                author: "Est".into(),
                status: "Approved".into(),
                layer: "Takeoff".into(),
                count: 0.0,
                length: 60.0,
                area: 250.25,
                volume: 0.0,
                wall_area: 0.0,
                measurement: "250.25 ft²".into(),
                comment: "Tile".into(),
                custom: HashMap::from([("Unit Cost".into(), "$12.00".into())]),
            },
        ],
    };
    let xlsx_bytes = build_xlsx_bytes(&req).expect("build_xlsx_bytes");
    {
        let mut zr = zip::ZipArchive::new(std::io::Cursor::new(&xlsx_bytes)).expect("valid xlsx zip");
        let mut sheet1 = String::new();
        zr.by_name("xl/worksheets/sheet1.xml").unwrap().read_to_string(&mut sheet1).unwrap();
        assert!(sheet1.contains("SUM("), "Takeoff Summary sheet must include real Excel =SUM formulas");
        assert!(sheet1.contains("Flooring"));
    }

    let patched = sync_xlsx_bytes(
        xlsx_bytes,
        &[CellUpdate {
            sheet: "Takeoff Summary".into(),
            cell: "C4".into(),
            value: 777.5,
        }],
    )
    .expect("sync_xlsx_bytes");
    assert_eq!(patched.1, 1);
    let mut zr2 = zip::ZipArchive::new(std::io::Cursor::new(&patched.0)).expect("patched xlsx valid zip");
    let mut sheet1_after = String::new();
    zr2.by_name("xl/worksheets/sheet1.xml").unwrap().read_to_string(&mut sheet1_after).unwrap();
    assert!(sheet1_after.contains("777.5"), "patched cell value must appear in sheet1.xml");
}

#[test]
fn formatted_pdf_summary_standalone_and_appended_with_goto_links() {
    let src = pdf_with_text(&[("SHEET A1.01", 72.0, 720.0)]);
    let req = PdfSummaryRequest {
        title: "Review Summary".into(),
        source_file_name: "A1.01.pdf".into(),
        generated_at: "2026-12-15".into(),
        total_markups: 1,
        totals_line: "Area: 120 ft2".into(),
        status_breakdown: vec![("Approved".into(), 1)],
        items: vec![SummaryMarkupItem {
            id: "mk-1".into(),
            page: 0,
            page_label: "A1.01".into(),
            label: "M-1".into(),
            subject: "Slab Area".into(),
            kind: "measure-area".into(),
            space: "Level 1 > Kitchen".into(),
            author: "Tester".into(),
            date: "2026-12-15".into(),
            status: "Approved".into(),
            layer: "Default".into(),
            color: "#e5484d".into(),
            measurement: "120 ft2".into(),
            comment: "Concrete pour".into(),
            replies: vec!["PM: Looks good".into()],
            custom: HashMap::from([("Cost".into(), "$1,200".into())]),
            thumbnail_data_url: None,
            view_bbox: None,
        }],
        append_to_source: false,
        include_thumbnails: false,
        doc_key: None,
    };

    let standalone_bytes = build_summary_pdf_bytes(&req, None).expect("standalone summary");
    let sdoc = load_pdf_mem(&standalone_bytes).unwrap();
    assert!(!sdoc.get_pages().is_empty());

    let mut req_append = req.clone();
    req_append.append_to_source = true;
    let appended_bytes = build_summary_pdf_bytes(&req_append, Some(&src)).expect("appended summary");
    let adoc = load_pdf_mem(&appended_bytes).unwrap();
    assert!(adoc.get_pages().len() >= 2);
}

#[test]
fn interactive_acroforms_author_read_fill_and_save_roundtrip() {
    let raw = blank_pdf(612.0, 792.0, 1);
    let mut doc = load_pdf_mem(&raw).unwrap();
    let fields = vec![
        PdfFormField {
            id: "f1".into(),
            name: "ProjectName".into(),
            kind: "text".into(),
            page: 0,
            rect: RectBox { x: 72.0, y: 72.0, w: 200.0, h: 24.0 },
            value: "Tower A".into(),
            checked: None,
            options: None,
            export_value: None,
            read_only: Some(false),
            required: Some(true),
            multiline: Some(false),
            font_size: Some(12.0),
            text_align: None,
            is_new: Some(true),
            modified: None,
        },
        PdfFormField {
            id: "f2".into(),
            name: "ApprovedCheck".into(),
            kind: "checkbox".into(),
            page: 0,
            rect: RectBox { x: 72.0, y: 120.0, w: 18.0, h: 18.0 },
            value: "Yes".into(),
            checked: Some(true),
            options: None,
            export_value: Some("Yes".into()),
            read_only: None,
            required: None,
            multiline: None,
            font_size: None,
            text_align: None,
            is_new: Some(true),
            modified: None,
        },
        PdfFormField {
            id: "f3".into(),
            name: "Discipline".into(),
            kind: "dropdown".into(),
            page: 0,
            rect: RectBox { x: 72.0, y: 160.0, w: 160.0, h: 24.0 },
            value: "Structural".into(),
            checked: None,
            options: Some(vec!["Architectural".into(), "Structural".into(), "MEP".into()]),
            export_value: None,
            read_only: None,
            required: None,
            multiline: None,
            font_size: Some(11.0),
            text_align: None,
            is_new: Some(true),
            modified: None,
        },
    ];
    apply_form_fields_to_doc(&mut doc, &fields).expect("author fields");
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();

    let mut doc2 = load_pdf_mem(&bytes).unwrap();
    let read1 = extract_form_fields(&doc2);
    assert_eq!(read1.len(), 3);
    assert_eq!(read1.iter().find(|f| f.name == "ProjectName").unwrap().value, "Tower A");
    assert_eq!(read1.iter().find(|f| f.name == "ApprovedCheck").unwrap().checked, Some(true));
    assert_eq!(read1.iter().find(|f| f.name == "Discipline").unwrap().value, "Structural");

    let mut updated = read1.clone();
    updated.iter_mut().find(|f| f.name == "ProjectName").unwrap().value = "Tower B Revised".into();
    updated.iter_mut().find(|f| f.name == "ApprovedCheck").unwrap().checked = Some(false);
    updated.iter_mut().find(|f| f.name == "ApprovedCheck").unwrap().value = "Off".into();
    apply_form_fields_to_doc(&mut doc2, &updated).expect("update fields");
    let mut bytes2 = Vec::new();
    doc2.save_to(&mut bytes2).unwrap();

    let doc3 = load_pdf_mem(&bytes2).unwrap();
    let read2 = extract_form_fields(&doc3);
    assert_eq!(read2.iter().find(|f| f.name == "ProjectName").unwrap().value, "Tower B Revised");
    assert_eq!(read2.iter().find(|f| f.name == "ApprovedCheck").unwrap().checked, Some(false));
}

#[test]
fn pdf_security_encryption_decryption_and_pkcs7_digital_signature_verification() {
    let raw = pdf_with_text(&[("CONTRACT AGREEMENT", 72.0, 720.0)]);

    let enc = encrypt_pdf_bytes(
        &raw,
        &EncryptRequest {
            user_password: "open123".into(),
            owner_password: "boss456".into(),
            allow_print: true,
            allow_modify: false,
            allow_copy: false,
            allow_annotate: true,
            allow_fill_forms: true,
        },
    )
    .expect("encrypt_pdf_bytes");

    let sec = inspect_security_bytes(&enc).expect("inspect_security_bytes");
    assert!(sec.encrypted, "encrypted PDF must report encrypted=true");
    assert!(sec.can_print);
    assert!(!sec.can_copy, "disallowed copy permission must be reflected");

    assert!(unlock_pdf_bytes(&enc, "wrongpass").is_err(), "wrong password must be rejected");
    let unlocked = unlock_pdf_bytes(&enc, "open123").expect("unlock with user password");
    let sec_unlocked = inspect_security_bytes(&unlocked).expect("inspect unlocked");
    assert!(!sec_unlocked.encrypted);

    let signed = sign_pdf_bytes(
        &raw,
        &SignRequest {
            page: 0,
            rect: RectBox { x: 350.0, y: 680.0, w: 200.0, h: 60.0 },
            signer_name: "Jane PE".into(),
            reason: "Issued for Permit".into(),
            location: "Auckland".into(),
            appearance_image: None,
            cert_path: None,
            key_path: None,
            cert_password: None,
            self_signed: true,
        },
    )
    .expect("sign_pdf_bytes");

    let sigs = inspect_signatures_bytes(&signed).expect("inspect_signatures_bytes");
    assert_eq!(sigs.len(), 1);
    assert_eq!(sigs[0].signer_name, "Jane PE");
    assert!(sigs[0].has_byte_range);
    assert_eq!(
        sigs[0].valid_crypto,
        Some(true),
        "OpenSSL PKCS#7 verification of freshly signed PDF must succeed: {}",
        sigs[0].verify_detail
    );

    let mut tampered = signed.clone();
    if let Some(pos) = tampered.windows(8).position(|w| w == b"CONTRACT") {
        tampered[pos] = b'X';
    }
    let tampered_sigs = inspect_signatures_bytes(&tampered).expect("inspect tampered");
    assert_eq!(
        tampered_sigs[0].valid_crypto,
        Some(false),
        "tampering signed PDF bytes MUST invalidate PKCS#7 signature"
    );
}

#[test]
fn optimize_resize_split_deskew_pdfa_dxf_images_slipsheet_and_folder_search() {
    let raw = blank_pdf(612.0, 792.0, 4);
    let mut doc = load_pdf_mem(&raw).unwrap();
    let payload_big = vec![b'A'; 4096];
    let s1 = doc.add_object(Stream::new(dictionary! {}, payload_big.clone()));
    let s2 = doc.add_object(Stream::new(dictionary! {}, payload_big));
    let p1 = *doc.get_pages().get(&1).unwrap();
    let p2 = *doc.get_pages().get(&2).unwrap();
    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(p1) { d.set("Contents", s1); }
    if let Ok(Object::Dictionary(d)) = doc.get_object_mut(p2) { d.set("Contents", s2); }
    let (_reduced, rep) = reduce_doc_size(&mut doc, &ReduceSizeOptions::default()).expect("reduce_doc_size");
    assert!(rep.streams_compressed >= 1);
    assert!(rep.new_size < rep.original_size, "compression + dedup must shrink file");

    let mut rdoc = load_pdf_mem(&raw).unwrap();
    resize_doc_pages(&mut rdoc, &[0], 841.89, 1190.55, true).expect("resize_doc_pages");
    let rpid = *rdoc.get_pages().get(&1).unwrap();
    let (rw, rh) = crate::pdf::page_media_size_pub(&rdoc, rpid);
    assert!((rw - 841.89).abs() < 0.5 && (rh - 1190.55).abs() < 0.5);

    let mut ddoc = load_pdf_mem(&raw).unwrap();
    let mut angles = BTreeMap::new();
    angles.insert(0u32, 2.5);
    deskew_doc_pages(&mut ddoc, &angles).expect("deskew_doc_pages");

    let split_dir = std::env::temp_dir().join("fx_test_split");
    let _ = std::fs::remove_dir_all(&split_dir);
    let parts = split_pdf(
        None,
        Some(raw.clone()),
        SplitSpec {
            mode: "maxPages".into(),
            max_pages: Some(2),
            chunks: None,
            output_dir: split_dir.to_string_lossy().into(),
            base_name: "set".into(),
        },
    )
    .expect("split_pdf");
    assert_eq!(parts.len(), 2);
    let part1_doc = load_pdf_mem(&std::fs::read(&parts[0]).unwrap()).unwrap();
    assert_eq!(part1_doc.get_pages().len(), 2);
    let _ = std::fs::remove_dir_all(&split_dir);

    let pdfa_bytes = export_pdfa_bytes(&raw, &SavePayload::default(), "Archival Set").expect("export_pdfa_bytes");
    let pdfa_str = String::from_utf8_lossy(&pdfa_bytes);
    assert!(pdfa_str.contains("pdfaid:part"), "PDF/A XMP metadata must declare pdfaid:part");
    assert!(pdfa_str.contains("GTS_PDFA1"), "PDF/A must declare sRGB OutputIntent");

    let dxf = "0\nSECTION\n2\nENTITIES\n0\nLINE\n8\nWALLS\n10\n0\n20\n0\n11\n100\n21\n50\n0\nCIRCLE\n8\nFIXT\n10\n50\n20\n25\n40\n10\n0\nENDSEC\n0\nEOF\n";
    let dxf_pdf = dxf_bytes_to_pdf(dxf).expect("dxf_bytes_to_pdf");
    assert_eq!(load_pdf_mem(&dxf_pdf).unwrap().get_pages().len(), 1);

    let png_path = std::env::temp_dir().join("fx_test_img.png");
    let img = image::RgbaImage::from_pixel(16, 16, image::Rgba([20, 120, 220, 255]));
    img.save(&png_path).unwrap();
    let img_pdf = image_files_to_pdf(std::slice::from_ref(&png_path)).expect("image_files_to_pdf");
    let _ = std::fs::remove_file(&png_path);
    assert_eq!(load_pdf_mem(&img_pdf).unwrap().get_pages().len(), 1);

    let base_p = std::env::temp_dir().join("fx_test_ss_base.pdf");
    let repl_p = std::env::temp_dir().join("fx_test_ss_repl.pdf");
    std::fs::write(&base_p, pdf_with_text(&[("OLD REV 1", 72.0, 720.0)])).unwrap();
    std::fs::write(&repl_p, blank_pdf(612.0, 792.0, 2)).unwrap();
    let mut map = HashMap::new();
    map.insert(0u32, 0u32);
    let ss_bytes = resp_bytes(
        slip_sheet_smart(
            base_p.to_string_lossy().into(),
            repl_p.to_string_lossy().into(),
            map,
            true,
            true,
        )
        .expect("slip_sheet_smart"),
    );
    let _ = std::fs::remove_file(&base_p);
    let _ = std::fs::remove_file(&repl_p);
    let ss_doc = load_pdf_mem(&ss_bytes).unwrap();
    assert_eq!(ss_doc.get_pages().len(), 3, "smart slip-sheet should produce replaced + appended + superseded pages");

    let search_dir = std::env::temp_dir().join("fx_test_folder_search");
    let _ = std::fs::remove_dir_all(&search_dir);
    std::fs::create_dir_all(&search_dir).unwrap();
    std::fs::write(search_dir.join("sheet1.pdf"), pdf_with_text(&[("FIRE RATED PARTITION", 72.0, 720.0)])).unwrap();
    let hits = search_folder(search_dir.to_string_lossy().into(), "Partition".into(), Some(false), Some(true), Some(true))
        .expect("search_folder");
    let _ = std::fs::remove_dir_all(&search_dir);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].page, 0);
}

#[test]
fn new_markup_types_save_and_flatten_cleanly_in_annotate_rs() {
    let raw = blank_pdf(612.0, 792.0, 1);

    let mut area = sample_markup("a1", "measure-area", vec![[60.0, 60.0], [260.0, 60.0], [260.0, 220.0], [60.0, 220.0]]);
    area.cutouts = Some(vec![vec![
        Pt { x: 110.0, y: 110.0 },
        Pt { x: 170.0, y: 110.0 },
        Pt { x: 170.0, y: 170.0 },
        Pt { x: 110.0, y: 170.0 },
    ]]);
    area.curves = Some(HashMap::from([("0".into(), Pt { x: 160.0, y: 30.0 })]));
    area.label_pos = Some(Pt { x: 310.0, y: 100.0 });
    area.layout_label = Some("150.0 ft2".into());
    area.replies = Some(vec![MarkupReply {
        id: "r1".into(),
        author: "Lead".into(),
        text: "Verified slab cutout".into(),
        created_at: 1_700_000_001_000,
        status: None,
    }]);

    let dim = sample_markup("d1", "dimension", vec![[80.0, 300.0], [240.0, 300.0], [160.0, 270.0]]);

    let mut cp = sample_markup("cp1", "cloudplus", vec![[80.0, 360.0], [180.0, 360.0], [180.0, 420.0], [80.0, 420.0]]);
    cp.callout_box = Some(RectBox { x: 220.0, y: 360.0, w: 120.0, h: 40.0 });

    let mut cnt = sample_markup("c1", "measure-count", vec![[100.0, 480.0], [140.0, 480.0], [180.0, 480.0]]);
    cnt.count_symbol = Some("star".into());

    let mut link = sample_markup("h1", "hyperlink", vec![[300.0, 480.0], [400.0, 510.0]]);
    link.hyperlink = Some(HyperlinkTarget {
        kind: "url".into(),
        page: None,
        rect: None,
        zoom: None,
        space_id: None,
        url: Some("https://foenix.example".into()),
        path: None,
        label: Some("Spec".into()),
    });

    let mut att = sample_markup("fa1", "file-attachment", vec![[420.0, 480.0]]);
    att.attachment = Some(FileAttachmentData { name: "detail.txt".into(), mime: "text/plain".into(), data_base64: "aGVsbG8=".into(), size: 5 });

    let mut red = sample_markup("rd1", "redact", vec![[300.0, 530.0], [420.0, 560.0]]);
    red.redaction = Some(RedactionData { overlay_text: Some("REDACTED".into()), exemption_code: Some("EX-1".into()), fill_color: None, text_color: None });

    let mut leg = sample_markup("lg1", "legend", vec![[350.0, 60.0], [560.0, 180.0]]);
    leg.layout_legend_rows = Some(vec![LegendRow {
        label: "Slab Area".into(),
        color: "#e5484d".into(),
        fill_color: Some("#38bdf8".into()),
        kind: "measure-area".into(),
        count: 1,
        length: "".into(),
        area: "150.0 ft2".into(),
        volume: "".into(),
    }]);

    let space = sample_markup("sp1", "space", vec![[40.0, 40.0], [560.0, 40.0], [560.0, 260.0], [40.0, 260.0]]);

    let payload = SavePayload {
        markups: vec![area, dim, cp, cnt, link, att, red, leg, space],
        page_labels: Some(vec!["A1.01".into()]),
        ..Default::default()
    };

    let tmp = std::env::temp_dir().join("fx_test_all_new_types.pdf");
    save_pdf(None, Some(raw.clone()), tmp.to_string_lossy().into(), payload.clone(), false).expect("save all new markup types");
    let saved = std::fs::read(&tmp).unwrap();
    let _ = std::fs::remove_file(&tmp);
    let doc = load_pdf_mem(&saved).unwrap();
    let pid = *doc.get_pages().get(&1).unwrap();
    let annots = doc.get_dictionary(pid).unwrap().get(b"Annots").unwrap().as_array().unwrap();
    assert_eq!(annots.len(), 10);
    assert!(doc.catalog().unwrap().has(b"PageLabels"));

    let tmp_flat = std::env::temp_dir().join("fx_test_all_new_types_flat.pdf");
    save_pdf_flattened(None, Some(raw), tmp_flat.to_string_lossy().into(), payload, true).expect("flatten all new markup types");
    let flat = std::fs::read(&tmp_flat).unwrap();
    let _ = std::fs::remove_file(&tmp_flat);
    assert_eq!(load_pdf_mem(&flat).unwrap().get_pages().len(), 1);
}

#[test]
fn batch_engine_runs_new_operations_and_continuous_bates() {
    use crate::batch::{run_batch_sync as run_batch, BatchJob};
    let dir = std::env::temp_dir().join(format!("fx_batch_test_{}", std::process::id()));
    let out_dir = dir.join("out");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&out_dir).unwrap();

    let f1 = dir.join("doc1.pdf");
    let f2 = dir.join("doc2.pdf");
    let pdf1 = pdf_with_text(&[("SHEET ONE", 72.0, 720.0)]);
    let pdf2 = pdf_with_text(&[("SHEET TWO", 72.0, 720.0)]);
    std::fs::write(&f1, &pdf1).unwrap();
    std::fs::write(&f2, &pdf2).unwrap();
    let files = vec![f1.to_string_lossy().into_owned(), f2.to_string_lossy().into_owned()];
    let out_s = Some(out_dir.to_string_lossy().into_owned());

    let mk_job = |kind: &str| BatchJob {
        kind: kind.into(),
        files: files.clone(),
        stamp_text: Some("ISSUED &[File] p.&[Page]/&[Pages]".into()),
        output_dir: out_s.clone(),
        format: Some("pdf".into()),
        recoverable: Some(true),
        rotate_angle: Some(90),
        crop_margin: Some(18.0),
        color_mode: Some("grayscale".into()),
        header_text: Some("CONFIDENTIAL".into()),
        footer_text: Some("PAGE &[Page]".into()),
        bates_prefix: Some("FX-".into()),
        bates_start: Some(100),
        user_password: Some("u123".into()),
        owner_password: Some("o123".into()),
        signer_name: Some("Batch QA".into()),
        sign_reason: Some("Issued".into()),
        cert_path: None,
        cert_password: None,
        printer_name: None,
        include_markups: Some(true),
    };

    for kind in [
        "stamp",
        "headerFooter",
        "colorProcess",
        "rotate",
        "crop",
        "reduceSize",
        "encrypt",
        "sign",
        "exportPdfa",
        "exportSummary",
    ] {
        let log = run_batch(mk_job(kind)).unwrap_or_else(|e| panic!("batch {kind} failed: {e}"));
        assert!(log.contains("Done: 2/2 succeeded."), "batch {kind} log:\n{log}");
    }

    // Verify stamped file can be recoverable-flattened then unflattened in batch
    let stamped1 = out_dir.join("doc1-stamped.pdf");
    assert!(stamped1.exists());
    let mut flat_job = mk_job("flatten");
    flat_job.files = vec![stamped1.to_string_lossy().into_owned()];
    let flat_log = run_batch(flat_job).expect("batch flatten");
    assert!(flat_log.contains("Done: 1/1 succeeded."), "{flat_log}");

    let flat_out = out_dir.join("doc1-stamped-flattened.pdf");
    assert!(flat_out.exists());
    let mut unflat_job = mk_job("unflatten");
    unflat_job.files = vec![flat_out.to_string_lossy().into_owned()];
    let unflat_log = run_batch(unflat_job).expect("batch unflatten");
    assert!(unflat_log.contains("Done: 1/1 succeeded."), "{unflat_log}");

    // Verify rotated file actually has /Rotate 90
    let rot_bytes = std::fs::read(out_dir.join("doc1-rotated.pdf")).unwrap();
    let rot_doc = load_pdf_mem(&rot_bytes).unwrap();
    let rpid = *rot_doc.get_pages().get(&1).unwrap();
    assert_eq!(rot_doc.get_dictionary(rpid).unwrap().get(b"Rotate").unwrap().as_i64().unwrap(), 90);

    // Verify encrypted file is actually encrypted
    let enc_bytes = std::fs::read(out_dir.join("doc1-secured.pdf")).unwrap();
    assert!(inspect_security_bytes(&enc_bytes).unwrap().encrypted);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn studio_lww_merge_and_mcp_jsonrpc_and_3d_annot_inspection() {
    use crate::api::dispatch_mcp_jsonrpc;
    use crate::import_annots::{extract_3d_stream_sync as extract_3d_stream, list_3d_annots_sync as list_3d_annots};
    use crate::studio::{merge_into_state, SessionState, SyncPushPayload};

    // 1. Studio conflict-free LWW merge + tombstones
    let mut m1_old = sample_markup("m1", "note", vec![[10.0, 10.0]]);
    m1_old.modified_at = 100;
    m1_old.text = Some("Old note".into());
    let mut m1_new = m1_old.clone();
    m1_new.modified_at = 200;
    m1_new.text = Some("Updated note".into());
    let mut m2 = sample_markup("m2", "rectangle", vec![[20.0, 20.0], [80.0, 80.0]]);
    m2.modified_at = 150;

    let mut st = SessionState {
        session_id: "FX-0001".into(),
        name: "Design Review".into(),
        document_name: "A1.01.pdf".into(),
        token: "tok".into(),
        revision: 1,
        markups: HashMap::from([(m1_old.id.clone(), m1_old.clone()), (m2.id.clone(), m2.clone())]),
        deleted_ids: Vec::new(),
        participants: vec!["Host".into()],
        activity: Vec::new(),
    };
    merge_into_state(
        &mut st,
        SyncPushPayload {
            author: "Reviewer".into(),
            markups: vec![m1_new.clone()],
            deleted_ids: vec!["m2".into()],
            message: Some("Checked HVAC".into()),
        },
    );
    assert_eq!(st.revision, 2);
    assert_eq!(st.markups.len(), 1);
    assert_eq!(st.markups["m1"].text.as_deref(), Some("Updated note"));
    assert!(st.participants.contains(&"Reviewer".to_string()));
    // Stale push must NOT overwrite newer m1 or resurrect tombstoned m2
    merge_into_state(
        &mut st,
        SyncPushPayload {
            author: "StalePeer".into(),
            markups: vec![m1_old, m2],
            deleted_ids: vec![],
            message: None,
        },
    );
    assert_eq!(st.markups.len(), 1);
    assert_eq!(st.markups["m1"].text.as_deref(), Some("Updated note"));

    // 2. MCP JSON-RPC dispatcher (tools/list + pdf_info + reduce_file_size + error path)
    let list = dispatch_mcp_jsonrpc(&serde_json::json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }));
    let tools = list["result"]["tools"].as_array().unwrap();
    assert!(tools.len() >= 13);
    assert!(tools.iter().any(|t| t["name"] == "pdf_info"));
    assert!(tools.iter().any(|t| t["name"] == "add_markups"));
    assert!(tools.iter().any(|t| t["name"] == "list_markups"));

    let tmp_pdf = std::env::temp_dir().join("fx_mcp_test.pdf");
    let tmp_opt = std::env::temp_dir().join("fx_mcp_opt.pdf");
    std::fs::write(&tmp_pdf, pdf_with_text(&[("MCP TEST", 72.0, 720.0)])).unwrap();
    let info = dispatch_mcp_jsonrpc(&serde_json::json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "pdf_info", "arguments": { "path": tmp_pdf.to_string_lossy() } }
    }));
    assert_eq!(info["result"]["pages"], 1);
    assert_eq!(info["result"]["encrypted"], false);

    let red = dispatch_mcp_jsonrpc(&serde_json::json!({
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": { "name": "reduce_file_size", "arguments": { "path": tmp_pdf.to_string_lossy(), "outputPath": tmp_opt.to_string_lossy() } }
    }));
    assert!(red["result"]["afterBytes"].as_u64().unwrap() > 0);
    assert!(tmp_opt.exists());
    let _ = std::fs::remove_file(&tmp_pdf);
    let _ = std::fs::remove_file(&tmp_opt);

    let bad = dispatch_mcp_jsonrpc(&serde_json::json!({
        "jsonrpc": "2.0", "id": 4, "method": "tools/call",
        "params": { "name": "nonexistent", "arguments": {} }
    }));
    assert!(bad["result"]["error"].as_str().unwrap().contains("unknown tool"));

    // 3. /3D U3D annotation inspection & raw stream extraction
    let raw = resp_bytes(create_pdf(612.0, 792.0, 1).unwrap());
    let mut doc = load_pdf_mem(&raw).unwrap();
    let pid = *doc.get_pages().get(&1).unwrap();
    let u3d_payload = b"U3D\x00SYNTHETIC_3D_MESH_BYTES";
    let stream_id = doc.add_object(Object::Stream(Stream::new(
        dictionary! { "Type" => "3D", "Subtype" => "U3D" },
        u3d_payload.to_vec(),
    )));
    let a3d_id = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Annot",
        "Subtype" => "3D",
        "T" => Object::String(b"Pump Assembly".to_vec(), StringFormat::Literal),
        "Rect" => vec![50.into(), 50.into(), 300.into(), 300.into()],
        "3DD" => Object::Reference(stream_id),
    }));
    doc.get_dictionary_mut(pid).unwrap().set("Annots", vec![Object::Reference(a3d_id)]);
    let mut bytes_3d = Vec::new();
    doc.save_to(&mut bytes_3d).unwrap();

    let found_3d = list_3d_annots(None, Some(bytes_3d.clone())).expect("list_3d_annots");
    assert_eq!(found_3d.len(), 1);
    assert_eq!(found_3d[0].name, "Pump Assembly");
    assert_eq!(found_3d[0].subtype, "U3D");
    assert_eq!(found_3d[0].byte_size, u3d_payload.len());

    let out_u3d = std::env::temp_dir().join("fx_extracted_pump.u3d");
    let extracted_len = extract_3d_stream(
        None,
        Some(bytes_3d),
        found_3d[0].object_id,
        out_u3d.to_string_lossy().into_owned(),
    )
    .expect("extract_3d_stream");
    assert_eq!(extracted_len, u3d_payload.len());
    assert_eq!(std::fs::read(&out_u3d).unwrap(), u3d_payload);
    let _ = std::fs::remove_file(&out_u3d);
}

#[test]
fn regression_external_annots_without_nm_utf16_popup_underline_multistroke_and_group() {
    let raw = blank_pdf(612.0, 792.0, 1);
    let mut doc = load_pdf_mem(&raw).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();

    // 1. Annotation WITHOUT /NM (common in external PDF viewers / Preview) + linked /Popup
    let no_nm_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Square",
        "Rect" => vec![40.0.into(), 650.0.into(), 140.0.into(), 720.0.into()],
        "C" => vec![0.0.into(), 0.5.into(), 1.0.into()],
        "Contents" => Object::String(b"No NM square".to_vec(), StringFormat::Literal),
    });
    let popup_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Popup",
        "Parent" => no_nm_id,
        "Rect" => vec![150.0.into(), 650.0.into(), 260.0.into(), 720.0.into()],
    });

    // 2. Annotation WITH UTF-16BE /NM + nested reply-to-reply /IRT chain
    let utf16_nm: Vec<u8> = [0xFEu8, 0xFF, 0x00, b'U', 0x00, b'1', 0x00, b'6'].to_vec();
    let note_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "NM" => Object::String(utf16_nm, StringFormat::Hexadecimal),
        "Rect" => vec![50.0.into(), 500.0.into(), 70.0.into(), 520.0.into()],
        "Contents" => Object::String(b"Root note".to_vec(), StringFormat::Literal),
    });
    let r1_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "IRT" => note_id,
        "Rect" => vec![50.0.into(), 500.0.into(), 70.0.into(), 520.0.into()],
        "T" => Object::String(b"A".to_vec(), StringFormat::Literal),
        "Contents" => Object::String(b"First reply".to_vec(), StringFormat::Literal),
    });
    let r2_nested_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Text",
        "IRT" => r1_id,
        "Rect" => vec![50.0.into(), 500.0.into(), 70.0.into(), 520.0.into()],
        "T" => Object::String(b"B".to_vec(), StringFormat::Literal),
        "Contents" => Object::String(b"Nested reply".to_vec(), StringFormat::Literal),
    });

    // 3. /RT /Group child (AEC PDF grouped markup — MUST NOT be dropped as a reply!)
    let grp_child_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Circle",
        "IRT" => no_nm_id,
        "RT" => "Group",
        "Rect" => vec![150.0.into(), 650.0.into(), 200.0.into(), 700.0.into()],
    });

    // 4. /Underline & /StrikeOut (must import as HORIZONTAL lines, NOT diagonals!)
    let ul_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Underline",
        "Rect" => vec![100.0.into(), 400.0.into(), 220.0.into(), 416.0.into()],
        "C" => vec![0.0.into(), 0.0.into(), 1.0.into()],
    });
    let so_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "StrikeOut",
        "Rect" => vec![100.0.into(), 370.0.into(), 220.0.into(), 386.0.into()],
        "C" => vec![1.0.into(), 0.0.into(), 0.0.into()],
    });

    // 5. Multi-stroke /InkList (2 separate strokes -> 2 grouped pen markups, no diagonal connector)
    let ink_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Ink",
        "Rect" => vec![10.0.into(), 10.0.into(), 200.0.into(), 200.0.into()],
        "InkList" => vec![
            Object::Array(vec![10.0.into(), 10.0.into(), 50.0.into(), 10.0.into()]),
            Object::Array(vec![150.0.into(), 150.0.into(), 200.0.into(), 150.0.into()]),
        ],
    });

    // 6. /Link (must survive save untouched)
    let link_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Link",
        "Rect" => vec![5.0.into(), 5.0.into(), 30.0.into(), 20.0.into()],
    });

    doc.get_dictionary_mut(page_id).unwrap().set(
        "Annots",
        vec![
            no_nm_id.into(),
            popup_id.into(),
            note_id.into(),
            r1_id.into(),
            r2_nested_id.into(),
            grp_child_id.into(),
            ul_id.into(),
            so_id.into(),
            ink_id.into(),
            link_id.into(),
        ],
    );

    let imp = import_external_markups_from_doc(&doc, &BTreeSet::new());
    // Square + Circle(group) + Note + Underline + StrikeOut + 2 split Ink strokes = 7 markups
    assert_eq!(imp.markups.len(), 7, "expected 7 imported markups, got {}", imp.markups.len());
    let note = imp.markups.iter().find(|m| m.kind == "note").unwrap();
    assert_eq!(note.replies.as_ref().unwrap().len(), 2, "nested reply-to-reply must attach to root");
    let ul = imp.markups.iter().find(|m| m.kind == "underline").unwrap();
    assert!((ul.points[0].y - ul.points[1].y).abs() < 1e-3, "underline must be horizontal, not diagonal");
    let so = imp.markups.iter().find(|m| m.kind == "strikeout").unwrap();
    assert!((so.points[0].y - so.points[1].y).abs() < 1e-3, "strikeout must be horizontal, not diagonal");
    let sq = imp.markups.iter().find(|m| m.kind == "rectangle").unwrap();
    let cir = imp.markups.iter().find(|m| m.kind == "ellipse").unwrap();
    assert!(sq.group_id.is_some() && sq.group_id == cir.group_id, "/RT /Group must share group_id");
    let inks: Vec<&Markup> = imp.markups.iter().filter(|m| m.kind == "pen").collect();
    assert_eq!(inks.len(), 2, "2-stroke /InkList must split into 2 grouped strokes");
    assert!(inks[0].group_id.is_some() && inks[0].group_id == inks[1].group_id);

    // Save over original unstripped bytes TWICE -> ZERO duplicates, /Popup gone, /Link survives!
    let mut orig_bytes = Vec::new();
    doc.save_to(&mut orig_bytes).unwrap();
    let tmp = std::env::temp_dir().join("fx_reg_ext_no_nm.pdf");
    let payload = SavePayload {
        markups: imp.markups.clone(),
        imported_annot_nms: Some(imp.imported_nms.clone()),
        ..Default::default()
    };
    save_pdf(None, Some(orig_bytes), tmp.to_string_lossy().into(), payload.clone(), false).unwrap();
    let saved1 = std::fs::read(&tmp).unwrap();
    save_pdf(None, Some(saved1), tmp.to_string_lossy().into(), payload, false).unwrap();
    let saved2 = std::fs::read(&tmp).unwrap();
    let _ = std::fs::remove_file(&tmp);

    let d2 = load_pdf_mem(&saved2).unwrap();
    let p2 = *d2.get_pages().get(&1).unwrap();
    let annots = d2.get_dictionary(p2).unwrap().get(b"Annots").unwrap().as_array().unwrap();
    // 7 root markups + 2 reply annots + 1 surviving /Link = 10 (NO leftover originals, NO /Popup, NO dupes!)
    assert_eq!(annots.len(), 10, "expected exactly 10 annots after double save, got {}", annots.len());
}

#[test]
fn regression_btx_title_numeric_mode_and_multi_object_cos() {
    // Real AEC PDF .btx style: <Title> at top, child <Name> inside item, numeric <Mode>0</Mode> (Drawing),
    // and multi-object <Raw> stream `1 0 obj << ... >> endobj 2 0 obj << ... >> endobj`
    let raw_cos = b"1 0 obj << /Type /Annot /Subtype /Polygon /Rect [0 0 80 40] /Vertices [0 0 80 0 80 40 0 40] /C [0 1 0] /Subj (Valve) /AP << /N 2 0 R >> >> endobj 2 0 obj << /Type /XObject /Subtype /Form >> endobj";
    let hex: String = raw_cos.iter().map(|b| format!("{b:02X}")).collect();
    let xml = format!(
        "<RevuToolSet><Title>Mechanical Symbols</Title><ToolChestItem><Name>Gate Valve</Name><Mode>0</Mode><Raw>{hex}</Raw></ToolChestItem></RevuToolSet>"
    );
    let parsed = import_btx_bytes(xml.as_bytes(), "fallback").expect("parse multi-obj btx");
    assert_eq!(parsed["name"], "Mechanical Symbols", "child <Name> must not shadow top <Title>");
    assert_eq!(parsed["tools"][0]["mode"], "drawing", "<Mode>0</Mode> must parse as drawing mode");
    assert_eq!(parsed["tools"][0]["defaults"]["color"], "#00ff00");
    assert_eq!(parsed["tools"][0]["defaults"]["subject"], "Valve");
    let shapes = parsed["tools"][0]["shapes"].as_array().expect("drawing mode COS geometry must attach normalized shapes[]");
    assert_eq!(shapes.len(), 1);
    assert_eq!(shapes[0]["points"].as_array().unwrap().len(), 4);
}

#[test]
fn regression_summary_nested_pages_tree_and_xlsx_ooxml_safety() {
    // 1. Nested /Pages tree: root has 2 intermediate /Pages kids holding 2 leaf pages each (4 total)
    let mut doc = lopdf::Document::with_version("1.4");
    let root_pages = doc.new_object_id();
    let branch1 = doc.new_object_id();
    let branch2 = doc.new_object_id();
    let make_page = |doc: &mut lopdf::Document, parent| {
        doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => parent,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        })
    };
    let p1 = make_page(&mut doc, branch1);
    let p2 = make_page(&mut doc, branch1);
    let p3 = make_page(&mut doc, branch2);
    let p4 = make_page(&mut doc, branch2);
    doc.objects.insert(branch1, Object::Dictionary(dictionary! { "Type" => "Pages", "Parent" => root_pages, "Count" => 2, "Kids" => vec![p1.into(), p2.into()] }));
    doc.objects.insert(branch2, Object::Dictionary(dictionary! { "Type" => "Pages", "Parent" => root_pages, "Count" => 2, "Kids" => vec![p3.into(), p4.into()] }));
    doc.objects.insert(root_pages, Object::Dictionary(dictionary! { "Type" => "Pages", "Count" => 4, "Kids" => vec![branch1.into(), branch2.into()] }));
    let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => root_pages });
    doc.trailer.set("Root", cat);
    let mut nested_bytes = Vec::new();
    doc.save_to(&mut nested_bytes).unwrap();

    let req = PdfSummaryRequest {
        title: "Nested Tree Summary".into(),
        source_file_name: "nested.pdf".into(),
        generated_at: "2026-01-01".into(),
        total_markups: 1,
        totals_line: String::new(),
        status_breakdown: vec![],
        items: vec![SummaryMarkupItem {
            id: "s1".into(), page: 3, page_label: "4".into(), label: "A-1".into(),
            subject: "Check".into(), kind: "note".into(), space: String::new(),
            author: "T".into(), date: "2026".into(), status: String::new(),
            layer: "Default".into(), color: "#e5484d".into(), measurement: String::new(),
            comment: "On page 4".into(), replies: vec![], custom: HashMap::new(), thumbnail_data_url: None, view_bbox: None,
        }],
        append_to_source: true,
        include_thumbnails: false,
        doc_key: None,
    };
    let out = build_summary_pdf_bytes(&req, Some(&nested_bytes)).expect("append summary to nested tree");
    let out_doc = load_pdf_mem(&out).unwrap();
    assert_eq!(out_doc.get_pages().len(), 5, "all 4 original pages + 1 summary page must remain");
    let root_cnt = out_doc.get_dictionary(root_pages).unwrap().get(b"Count").unwrap().as_i64().unwrap();
    assert_eq!(root_cnt, 5, "/Pages /Count must be 5, NOT kids.len() (3)!");

    // 2. Excel Quantity Link: leading-slash Target, self-closing <row/>, out-of-order cell/row, calcChain cleanup
    let mut zbuf = std::io::Cursor::new(Vec::new());
    {
        use std::io::Write;
        let mut zw = zip::ZipWriter::new(&mut zbuf);
        let opt = zip::write::SimpleFileOptions::default();
        zw.start_file("[Content_Types].xml", opt).unwrap();
        zw.write_all(br#"<?xml version="1.0"?><Types><Override PartName="/xl/workbook.xml" ContentType="wb"/><Override PartName="/xl/calcChain.xml" ContentType="cc"/></Types>"#).unwrap();
        zw.start_file("xl/workbook.xml", opt).unwrap();
        zw.write_all(br#"<?xml version="1.0"?><workbook><sheets><sheet name="Estimate" sheetId="1" r:id="rId1"/></sheets></workbook>"#).unwrap();
        zw.start_file("xl/_rels/workbook.xml.rels", opt).unwrap();
        zw.write_all(br#"<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="rId2" Target="calcChain.xml"/></Relationships>"#).unwrap();
        zw.start_file("xl/calcChain.xml", opt).unwrap();
        zw.write_all(br#"<calcChain/>"#).unwrap();
        zw.start_file("xl/worksheets/sheet1.xml", opt).unwrap();
        zw.write_all(br#"<?xml version="1.0"?><worksheet><sheetData><row r="2"><c r="D2"><v>99</v></c></row><row r="5" ht="15"/><row r="10"><c r="A10"><v>1</v></c></row></sheetData></worksheet>"#).unwrap();
        zw.finish().unwrap();
    }
    let (synced, n) = sync_xlsx_bytes(
        zbuf.into_inner(),
        &[
            CellUpdate { sheet: "Estimate".into(), cell: "B2".into(), value: 12.5 },
            CellUpdate { sheet: "Estimate".into(), cell: "C5".into(), value: 42.0 },
            CellUpdate { sheet: "Estimate".into(), cell: "A7".into(), value: 7.0 },
        ],
    )
    .expect("sync tricky xlsx");
    assert_eq!(n, 3);
    let mut za = zip::ZipArchive::new(std::io::Cursor::new(synced)).unwrap();
    assert!(za.by_name("xl/calcChain.xml").is_err(), "stale calcChain must be stripped");
    let mut ct = String::new();
    za.by_name("[Content_Types].xml").unwrap().read_to_string(&mut ct).unwrap();
    assert!(!ct.contains("calcChain"), "[Content_Types].xml must not reference stripped calcChain");
    let mut rels = String::new();
    za.by_name("xl/_rels/workbook.xml.rels").unwrap().read_to_string(&mut rels).unwrap();
    assert!(!rels.contains("calcChain"), "workbook.xml.rels must not reference stripped calcChain");
    let mut s1 = String::new();
    za.by_name("xl/worksheets/sheet1.xml").unwrap().read_to_string(&mut s1).unwrap();
    // Verify ascending column order (B2 before D2), expanded row 5 (<row r="5" ht="15"><c r="C5">...), and ascending row order (row 7 before row 10)!
    assert!(s1.find("r=\"B2\"").unwrap() < s1.find("r=\"D2\"").unwrap(), "B2 must precede D2");
    assert!(s1.contains("<row r=\"5\" ht=\"15\"><c r=\"C5\"><v>42</v></c></row>"), "self-closing row 5 must expand cleanly: {s1}");
    assert!(s1.find("r=\"7\"").unwrap() < s1.find("r=\"10\"").unwrap(), "row 7 must precede row 10");
}

#[test]
fn regression_forms_checkbox_ap_subdict_radio_parent_and_no_dup_resave() {
    let raw = blank_pdf(612.0, 792.0, 1);
    let mut doc = load_pdf_mem(&raw).unwrap();
    let pid = *doc.get_pages().get(&1).unwrap();

    // Create a standard split radio button group: 1 parent + 2 widget kids (OptA checked, OptB unchecked)
    let parent_id = doc.new_object_id();
    let ap_a = doc.add_object(dictionary! { "OptA" => Object::Null, "Off" => Object::Null });
    let ap_b = doc.add_object(dictionary! { "OptB" => Object::Null, "Off" => Object::Null });
    let kid_a = doc.add_object(dictionary! {
        "Type" => "Annot", "Subtype" => "Widget", "Parent" => parent_id, "P" => pid,
        "Rect" => vec![50.0.into(), 600.0.into(), 66.0.into(), 616.0.into()],
        "AS" => "Off", "AP" => dictionary! { "N" => ap_a },
    });
    let kid_b = doc.add_object(dictionary! {
        "Type" => "Annot", "Subtype" => "Widget", "Parent" => parent_id, "P" => pid,
        "Rect" => vec![80.0.into(), 600.0.into(), 96.0.into(), 616.0.into()],
        "AS" => "Off", "AP" => dictionary! { "N" => ap_b },
    });
    doc.objects.insert(parent_id, Object::Dictionary(dictionary! {
        "FT" => "Btn", "Ff" => (1i64 << 15), "T" => Object::String(b"Choice".to_vec(), StringFormat::Literal),
        "V" => "Off", "Kids" => vec![kid_a.into(), kid_b.into()],
    }));
    doc.get_dictionary_mut(pid).unwrap().set("Annots", vec![kid_a.into(), kid_b.into()]);

    let mut fields = extract_form_fields(&doc);
    assert_eq!(fields.len(), 2);
    // Select FIRST radio option, leave SECOND unchecked -> parent /V must end up /OptA (NOT overwritten to /Off!)
    fields[0].checked = Some(true);
    fields[1].checked = Some(false);
    // Also author a brand-new checkbox
    fields.push(PdfFormField {
        id: "authored-cb-1".into(), name: "Approved".into(), kind: "checkbox".into(), page: 0,
        rect: RectBox { x: 100.0, y: 100.0, w: 16.0, h: 16.0 }, value: "Yes".into(), checked: Some(true),
        options: None, export_value: Some("Yes".into()), read_only: None, required: None, multiline: None, font_size: Some(11.0), text_align: None, is_new: Some(true), modified: None,
    });

    // Save TWICE with the same authored field id -> must NOT duplicate!
    apply_form_fields_to_doc(&mut doc, &fields).unwrap();
    apply_form_fields_to_doc(&mut doc, &fields).unwrap();

    let parent_v = doc.get_dictionary(parent_id).unwrap().get(b"V").unwrap().as_name().unwrap();
    assert_eq!(parent_v, b"OptA", "unchecked sibling radio must not overwrite parent /V");

    let annots = doc.get_dictionary(pid).unwrap().get(b"Annots").unwrap().as_array().unwrap();
    assert_eq!(annots.len(), 3, "re-saving authored field must not duplicate widget (got {})", annots.len());

    // Verify authored checkbox has proper ISO 32000 /AP << /N << /Yes ... /Off ... >> >> sub-dictionary!
    let cb_oid = annots[2].as_reference().unwrap();
    let ap_n = doc.get_dictionary(cb_oid).unwrap().get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_dict().unwrap();
    assert!(ap_n.has(b"Yes") && ap_n.has(b"Off"), "checkbox /AP /N must be state dict with /Yes and /Off");
}

#[test]
fn regression_optimize_dedup_respects_dict_and_print_slipsheet_search_threed() {
    use crate::api::dispatch_mcp_jsonrpc;
    use crate::studio::{merge_into_state, SessionState, SyncPushPayload};
    use crate::threed::{model_to_obj, parse_3d_stream_bytes};

    // 1. Optimize stream dedup must NOT merge two streams with identical bytes but different /Resources!
    let raw = blank_pdf(612.0, 792.0, 1);
    let mut doc = load_pdf_mem(&raw).unwrap();
    let pid = *doc.get_pages().get(&1).unwrap();
    let body = b"q 100 0 0 100 0 0 cm /Im1 Do Q ".repeat(8); // >= 128 bytes
    let f1 = doc.add_object(Stream::new(dictionary! { "Type" => "XObject", "Subtype" => "Form", "BBox" => vec![0.into(), 0.into(), 100.into(), 100.into()], "Resources" => dictionary! { "XObject" => dictionary! { "Im1" => Object::Integer(1) } } }, body.clone()));
    let f2 = doc.add_object(Stream::new(dictionary! { "Type" => "XObject", "Subtype" => "Form", "BBox" => vec![0.into(), 0.into(), 100.into(), 100.into()], "Resources" => dictionary! { "XObject" => dictionary! { "Im1" => Object::Integer(2) } } }, body));
    doc.get_dictionary_mut(pid).unwrap().set("Resources", dictionary! { "XObject" => dictionary! { "F1" => f1, "F2" => f2 } });
    let (_, rep) = reduce_doc_size(&mut doc, &ReduceSizeOptions { optimize_images: false, ..Default::default() }).unwrap();
    assert_eq!(rep.streams_deduped, 0, "forms with different /Resources must NEVER be deduplicated");

    // 2. Poster printing on a /Rotate 90 landscape sheet produces upright Form /Matrix & no double-print on with_markups
    let rot_raw = blank_pdf(612.0, 792.0, 1);
    let mut rot_doc = load_pdf_mem(&rot_raw).unwrap();
    let rpid = *rot_doc.get_pages().get(&1).unwrap();
    rot_doc.get_dictionary_mut(rpid).unwrap().set("Rotate", 90);
    let mut rot_bytes = Vec::new();
    rot_doc.save_to(&mut rot_bytes).unwrap();
    let tiled = build_print_pdf_bytes(&rot_bytes, &PrintJobOptions {
        markup_mode: "with_markups".into(), pages: vec![0], scale_mode: "poster".into(),
        scale_factor: Some(1.0), paper_size: Some([400.0, 400.0]), tile_overlap: Some(18.0),
        tile_marks: true, crop_view_rect: None, payload: None,
    }).unwrap();
    let tdoc = load_pdf_mem(&tiled).unwrap();
    assert!(tdoc.get_pages().len() >= 4);

    // 3. Smart slip-sheet puts SUPERSEDED sheets at the END (not shifting page 2!) and handles inherited MediaBox
    let dir = std::env::temp_dir().join("fx_reg_slipsheet_end");
    let _ = std::fs::create_dir_all(&dir);
    let p_base = dir.join("base.pdf");
    let p_repl = dir.join("repl.pdf");
    std::fs::write(&p_base, blank_pdf(612.0, 792.0, 2)).unwrap();
    // Create repl PDF where MediaBox is inherited from /Pages node, NOT on the page dict!
    let mut rdoc = lopdf::Document::with_version("1.4");
    let rpages = rdoc.new_object_id();
    let rpg = rdoc.add_object(dictionary! { "Type" => "Page", "Parent" => rpages });
    rdoc.objects.insert(rpages, Object::Dictionary(dictionary! {
        "Type" => "Pages", "Count" => 1, "Kids" => vec![rpg.into()],
        "MediaBox" => vec![0.into(), 0.into(), 500.into(), 500.into()],
    }));
    let rcat = rdoc.add_object(dictionary! { "Type" => "Catalog", "Pages" => rpages });
    rdoc.trailer.set("Root", rcat);
    let mut rb = Vec::new();
    rdoc.save_to(&mut rb).unwrap();
    std::fs::write(&p_repl, &rb).unwrap();

    let mut pmap = HashMap::new();
    pmap.insert(0u32, 0u32); // replace page 0 only
    let ss = resp_bytes(slip_sheet_smart(p_base.to_string_lossy().into(), p_repl.to_string_lossy().into(), pmap, true, false).unwrap());
    let ss_doc = load_pdf_mem(&ss).unwrap();
    assert_eq!(ss_doc.get_pages().len(), 3, "2 base pages + 1 archived superseded at end");
    // Page 1 (index 0) should be the revised 500x500 page (with inherited MediaBox preserved!),
    // Page 2 (index 1) stays base page 2 (612x792), Page 3 (index 2) is the archived SUPERSEDED copy of old page 1!
    let p1_box = crate::pdf::page_box(&ss_doc, *ss_doc.get_pages().get(&1).unwrap());
    let p2_box = crate::pdf::page_box(&ss_doc, *ss_doc.get_pages().get(&2).unwrap());
    let p3_text = text_of(&content_edit::list_items(&ss_doc, *ss_doc.get_pages().get(&3).unwrap(), None, true, false).unwrap());
    assert!((p1_box.w() - 500.0).abs() < 1.0, "inherited MediaBox from revised PDF must be preserved");
    assert!((p2_box.w() - 612.0).abs() < 1.0, "base page 2 must stay at index 1");
    assert!(p3_text.contains("SUPERSEDED"), "superseded copy must be archived at end (page 3), got: {p3_text}");

    // 4. Folder search with Unicode case-folding length change (`İ` -> `i\u{307}`) must NOT panic
    std::fs::write(dir.join("unicode.pdf"), pdf_with_text(&[("Istanbul Kelvin Match", 72.0, 720.0)])).unwrap();
    let hits = search_folder(dir.to_string_lossy().into(), "kelvin".into(), Some(false), Some(true), Some(true)).unwrap();
    assert_eq!(hits.len(), 1);
    let _ = std::fs::remove_dir_all(&dir);

    // 5. Image Stamp embeds Image XObject on Save & Flatten
    let img = image::RgbImage::from_pixel(4, 4, image::Rgb([200, 30, 30]));
    let mut png_bytes = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png).unwrap();
    use base64::Engine;
    let png_url = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png_bytes));
    let mut img_stamp = sample_markup("istamp1", "stamp", vec![[60.0, 60.0]]);
    img_stamp.image_data = Some(png_url);
    let tmp_st = std::env::temp_dir().join("fx_reg_img_stamp.pdf");
    let st_payload = SavePayload { markups: vec![img_stamp], ..Default::default() };
    save_pdf(None, Some(blank_pdf(612.0, 792.0, 1)), tmp_st.to_string_lossy().into(), st_payload.clone(), false).unwrap();
    let st_doc = load_pdf_mem(&std::fs::read(&tmp_st).unwrap()).unwrap();
    let has_img_xobj = st_doc.objects.values().any(|o| matches!(o, Object::Stream(s) if s.dict.get(b"Subtype").ok().and_then(|v| v.as_name().ok()) == Some(b"Image".as_slice())));
    assert!(has_img_xobj, "Image Stamp save must embed an Image XObject");
    save_pdf_flattened(None, Some(blank_pdf(612.0, 792.0, 1)), tmp_st.to_string_lossy().into(), st_payload, true).unwrap();
    let fl_doc = load_pdf_mem(&std::fs::read(&tmp_st).unwrap()).unwrap();
    let has_flat_img = fl_doc.objects.values().any(|o| matches!(o, Object::Stream(s) if s.dict.get(b"Subtype").ok().and_then(|v| v.as_name().ok()) == Some(b"Image".as_slice())));
    assert!(has_flat_img, "Image Stamp flatten must embed an Image XObject");
    let _ = std::fs::remove_file(&tmp_st);

    // 6. MCP initialize & reduce_file_size does NOT serialize raw PDF bytes in JSON!
    let init = dispatch_mcp_jsonrpc(&serde_json::json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize" }));
    assert!(init["result"]["protocolVersion"].is_string());
    let tmp_m = std::env::temp_dir().join("fx_reg_mcp_small.pdf");
    std::fs::write(&tmp_m, blank_pdf(612.0, 792.0, 1)).unwrap();
    let red = dispatch_mcp_jsonrpc(&serde_json::json!({
        "jsonrpc": "2.0", "id": 9, "method": "tools/call",
        "params": { "name": "reduce_file_size", "arguments": { "path": tmp_m.to_string_lossy() } }
    }));
    assert!(red.to_string().len() < 1000, "MCP reduce_file_size must NOT dump raw PDF bytes into JSON!");
    assert!(red["result"]["report"].is_object());
    let _ = std::fs::remove_file(&tmp_m);

    // 7. Studio unchanged poll does NOT bump revision, and concurrent replies merge
    let mut m = sample_markup("s1", "note", vec![[10.0, 10.0]]);
    m.modified_at = 500;
    m.replies = Some(vec![MarkupReply { id: "r1".into(), author: "Alice".into(), text: "Hi".into(), created_at: 100, status: None }]);
    let mut st = SessionState {
        session_id: "S".into(), name: "N".into(), document_name: "D".into(), token: "T".into(), revision: 1,
        markups: HashMap::from([(m.id.clone(), m.clone())]), deleted_ids: vec![], participants: vec!["Alice".into()], activity: vec![],
    };
    merge_into_state(&mut st, SyncPushPayload { author: "Alice".into(), markups: vec![m.clone()], deleted_ids: vec![], message: None });
    assert_eq!(st.revision, 1, "unchanged poll must NOT bump revision");
    let mut m_bob = m.clone();
    m_bob.replies = Some(vec![MarkupReply { id: "r2".into(), author: "Bob".into(), text: "Hello".into(), created_at: 200, status: None }]);
    merge_into_state(&mut st, SyncPushPayload { author: "Bob".into(), markups: vec![m_bob], deleted_ids: vec![], message: None });
    assert_eq!(st.markups["s1"].replies.as_ref().unwrap().len(), 2, "concurrent replies must merge without loss");

    // 8. Interactive U3D binary parser + Wavefront OBJ export + PRC parser
    let mut u3d = Vec::new();
    let write_block = |buf: &mut Vec<u8>, btype: u32, data: &[u8]| {
        buf.extend_from_slice(&btype.to_le_bytes());
        buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        buf.extend_from_slice(data);
        while buf.len() % 4 != 0 {
            buf.push(0);
        }
    };
    // File Header (0x00443355)
    let mut hdr = Vec::new();
    hdr.extend_from_slice(&1u16.to_le_bytes()); // major
    hdr.extend_from_slice(&0u16.to_le_bytes()); // minor
    hdr.extend_from_slice(&0u32.to_le_bytes()); // profile
    write_block(&mut u3d, 0x0044_3355, &hdr);
    // CLOD Base Mesh Continuation (0xFFFFFF3B): 4-vertex tetrahedron with 4 triangular faces
    let mut mesh_blk = Vec::new();
    let mname = b"Tetra";
    mesh_blk.extend_from_slice(&(mname.len() as u16).to_le_bytes());
    mesh_blk.extend_from_slice(mname);
    mesh_blk.extend_from_slice(&0u32.to_le_bytes()); // chain idx
    mesh_blk.extend_from_slice(&4u32.to_le_bytes()); // 4 faces
    mesh_blk.extend_from_slice(&4u32.to_le_bytes()); // 4 positions
    for _ in 0..4 {
        mesh_blk.extend_from_slice(&0u32.to_le_bytes()); // norm/diff/spec/tex counts
    }
    for [x, y, z] in [[0.0f32, 0.0, 0.0], [1.0, 0.0, 0.0], [0.5, 1.0, 0.0], [0.5, 0.5, 1.0]] {
        mesh_blk.extend_from_slice(&x.to_le_bytes());
        mesh_blk.extend_from_slice(&y.to_le_bytes());
        mesh_blk.extend_from_slice(&z.to_le_bytes());
    }
    for [a, b, c] in [[0u32, 1, 2], [0, 1, 3], [1, 2, 3], [2, 0, 3]] {
        mesh_blk.extend_from_slice(&a.to_le_bytes());
        mesh_blk.extend_from_slice(&b.to_le_bytes());
        mesh_blk.extend_from_slice(&c.to_le_bytes());
    }
    write_block(&mut u3d, 0xFFFF_FF3B, &mesh_blk);

    let parsed3d = parse_3d_stream_bytes(&u3d);
    assert_eq!(parsed3d.format, "U3D");
    assert!(!parsed3d.compressed_fallback, "uncompressed U3D base mesh must decode directly");
    assert_eq!(parsed3d.total_vertices, 4);
    assert_eq!(parsed3d.total_faces, 4);
    let obj_txt = model_to_obj(&parsed3d);
    assert!(obj_txt.contains("o Tetra") && obj_txt.contains("f 1 2 3"));

    let prc_sample = b"PRC\x01\x00\x00\x00\x02\x00\x00\x00\x00PumpBody\x00Impeller\x00";
    let parsed_prc = parse_3d_stream_bytes(prc_sample);
    assert_eq!(parsed_prc.format, "PRC");
    assert!(parsed_prc.nodes.iter().any(|n| n.name == "PumpBody"));

    // 9. Grayscale JPEG embeds as /DeviceGray, NOT /DeviceRGB!
    let gray = image::GrayImage::from_pixel(16, 16, image::Luma([128]));
    let gp = std::env::temp_dir().join("fx_reg_gray.jpg");
    let mut gbuf = Vec::new();
    let mut jenc = image::codecs::jpeg::JpegEncoder::new(&mut gbuf);
    jenc.encode(gray.as_raw(), 16, 16, image::ExtendedColorType::L8).unwrap();
    std::fs::write(&gp, &gbuf).unwrap();
    let gpdf = image_files_to_pdf(std::slice::from_ref(&gp)).unwrap();
    let _ = std::fs::remove_file(&gp);
    let gdoc = load_pdf_mem(&gpdf).unwrap();
    let has_gray_cs = gdoc.objects.values().any(|o| matches!(o, Object::Stream(s) if s.dict.get(b"ColorSpace").ok().and_then(|v| v.as_name().ok()) == Some(b"DeviceGray".as_slice())));
    assert!(has_gray_cs, "grayscale JPEG must use /DeviceGray, NOT /DeviceRGB");
}

#[test]
fn regression_real_workspace_drawings_smoke() {
    let Ok(sample_path) = std::env::var("FOENIX_SAMPLE_PDF") else {
        return; // optional local fixture
    };
    let sample = std::path::PathBuf::from(&sample_path);
    if !sample.exists() {
        return;
    }
    let bytes = std::fs::read(&sample).expect("read sample drawing");
    let doc = load_pdf_mem(&bytes).expect("parse sample drawing");
    let orig_pages = doc.get_pages().len();
    assert!(orig_pages >= 2);

    // 1. Optimize / reduce_doc_size must preserve page count & valid re-parse
    let mut red_doc = load_pdf_mem(&bytes).expect("parse sample drawing for reduce");
    let (reduced, report) = reduce_doc_size(&mut red_doc, &ReduceSizeOptions {
        compress_streams: true,
        deduplicate_streams: true,
        optimize_images: false,
        max_image_dim: 1800,
        jpeg_quality: 80,
        strip_thumbnails: false,
    }).expect("reduce sample drawing");
    assert!(report.new_size > 0);
    assert_eq!(load_pdf_mem(&reduced).expect("reparse reduced sample").get_pages().len(), orig_pages);

    // 2. Append formatted PDF Summary must preserve all original pages + summary page
    let req = PdfSummaryRequest {
        title: "Drawing Summary".into(),
        source_file_name: "sample-sheet.pdf".into(),
        generated_at: "2026-01-01".into(),
        total_markups: 1,
        totals_line: "1 markup".into(),
        status_breakdown: vec![("Open".into(), 1)],
        items: vec![SummaryMarkupItem {
            id: "sh1".into(), page: 1, page_label: "2".into(), label: "R1".into(),
            subject: "Review".into(), kind: "cloudplus".into(), space: String::new(),
            author: "QA".into(), date: "2026".into(), status: "Open".into(),
            layer: "Default".into(), color: "#e5484d".into(), measurement: String::new(),
            comment: "Verify rebar".into(), replies: vec![], custom: HashMap::new(), thumbnail_data_url: None, view_bbox: None,
        }],
        append_to_source: true,
        include_thumbnails: false,
        doc_key: None,
    };
    let with_sum = build_summary_pdf_bytes(&req, Some(&bytes)).expect("summary append sample");
    assert_eq!(load_pdf_mem(&with_sum).expect("reparse summary sample").get_pages().len(), orig_pages + 1);

    // 3. Vector print with poster tiling on page 0 must succeed and re-parse cleanly
    let poster_bytes = build_print_pdf_bytes(&bytes, &PrintJobOptions {
        markup_mode: "document_only".into(),
        pages: vec![0],
        scale_mode: "poster".into(),
        scale_factor: Some(1.0),
        paper_size: Some([612.0, 792.0]),
        tile_overlap: Some(18.0),
        tile_marks: true,
        crop_view_rect: None,
        payload: None,
    }).expect("poster print sample");
    let poster_doc = load_pdf_mem(&poster_bytes).expect("reparse poster sample");
    assert!(!poster_doc.get_pages().is_empty());

    // 4. Inspect real-world external import path on sample drawing without crashing
    let imp = import_external_markups_from_doc(&doc, &BTreeSet::new());
    // Ensure all imported markups have finite coordinates and valid page indices
    for m in &imp.markups {
        assert!(m.page < orig_pages as u32);
        for p in &m.points {
            assert!(p.x.is_finite() && p.y.is_finite());
        }
    }
}

#[test]
fn regression_e2e_visual_audit_fixes() {
    // 1. 3-point witness-line dimension MUST emit ISO 32000 4-element /L + /LL + /IT /LineDimension
    //    (6-element /L causes strict viewers like Apple PDFKit/Preview to drop the annotation entirely!)
    let raw = blank_pdf(612.0, 792.0, 1);
    let mut dim = sample_markup("dim3", "dimension", vec![[70.0, 290.0], [260.0, 290.0], [165.0, 325.0]]);
    dim.layout_label = Some("4,250 mm".into());

    // 2. 2-point Legend with layout_legend_rows & legend_config.title renders rows without header newline corruption
    let mut leg = sample_markup("leg1", "legend", vec![[300.0, 360.0], [560.0, 440.0]]);
    leg.text = Some("Fallback Title\nLine2ShouldNotJamHeader".into());
    leg.legend_config = Some(serde_json::json!({ "title": "Takeoff Legend" }));
    leg.layout_legend_rows = Some(vec![
        LegendRow {
            label: "Net Floor Area".into(),
            color: "#1d4ed8".into(),
            fill_color: Some("#93c5fd".into()),
            kind: "measure-area".into(),
            count: 2,
            length: String::new(),
            area: "148.5 m2".into(),
            volume: String::new(),
        },
    ]);

    // 3. Image Stamp must NOT draw rubber-stamp text ("APPROVED SEAL") over the placed image on Save
    let img = image::RgbImage::from_pixel(4, 4, image::Rgb([180, 20, 20]));
    let mut png_bytes = Vec::new();
    img.write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png).unwrap();
    use base64::Engine;
    let png_url = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png_bytes));
    let mut st = sample_markup("istamp-clean", "stamp", vec![[400.0, 200.0]]);
    st.text = Some("SHOULD_NOT_OVERLAY".into());
    st.image_data = Some(png_url);

    // 4. Redaction markup carries both overlay_text and exemption_code in /OverlayText, /DA and /AP
    let mut red = sample_markup("red1", "redact", vec![[60.0, 500.0], [220.0, 530.0]]);
    red.redaction = Some(RedactionData {
        overlay_text: Some("REDACTED".into()),
        exemption_code: Some("(b)(4)".into()),
        fill_color: Some("#000000".into()),
        text_color: Some("#ffffff".into()),
    });

    let tmp = std::env::temp_dir().join("fx_reg_visual_audit.pdf");
    let payload = SavePayload { markups: vec![dim, leg, st, red], ..Default::default() };
    save_pdf(None, Some(raw.clone()), tmp.to_string_lossy().into(), payload, false).expect("save visual audit pdf");
    let saved_bytes = std::fs::read(&tmp).unwrap();
    let _ = std::fs::remove_file(&tmp);
    let doc = load_pdf_mem(&saved_bytes).unwrap();
    let pid = *doc.get_pages().get(&1).unwrap();
    let annots = doc.get_dictionary(pid).unwrap().get(b"Annots").unwrap().as_array().unwrap();
    assert_eq!(annots.len(), 4);

    let mut checked_dim = false;
    let mut checked_leg = false;
    let mut checked_stamp = false;
    let mut checked_red = false;
    for a in annots {
        let oid = a.as_reference().unwrap();
        let d = doc.get_dictionary(oid).unwrap();
        let nm = match d.get(b"NM").unwrap() {
            Object::String(b, _) => String::from_utf8_lossy(b).into_owned(),
            _ => String::new(),
        };
        let ap_id = d.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let ap_stream = doc.get_object(ap_id).unwrap().as_stream().unwrap();
        let ap_txt = String::from_utf8_lossy(&ap_stream.decompressed_content().unwrap_or_else(|_| ap_stream.content.clone())).into_owned();
        match nm.as_str() {
            "dim3" => {
                let l_arr = d.get(b"L").unwrap().as_array().unwrap();
                assert_eq!(l_arr.len(), 4, "ISO 32000 /L MUST have exactly 4 numbers for 3-pt dimension");
                assert!(d.has(b"LL"), "3-pt dimension should carry /LL leader length");
                assert_eq!(d.get(b"IT").unwrap().as_name().unwrap(), b"LineDimension");
                checked_dim = true;
            }
            "leg1" => {
                assert!(ap_txt.contains("Takeoff Legend"), "legend AP must use legendConfig.title");
                assert!(ap_txt.contains("Net Floor Area"), "legend AP must paint layoutLegendRows");
                assert!(ap_txt.contains("148.5 m2"), "legend AP must paint row measurement");
                assert!(!ap_txt.contains("Line2ShouldNotJamHeader"), "legend title must not jam multiline text");
                checked_leg = true;
            }
            "istamp-clean" => {
                assert!(ap_txt.contains("/Im1 Do"), "image stamp AP must place Image XObject");
                assert!(!ap_txt.contains("SHOULD_NOT_OVERLAY"), "image stamp AP must NOT draw rubber-stamp text over image");
                checked_stamp = true;
            }
            "red1" => {
                let ov = match d.get(b"OverlayText").unwrap() {
                    Object::String(b, _) => String::from_utf8_lossy(b).into_owned(),
                    _ => String::new(),
                };
                assert!(ov.contains("REDACTED") && ov.contains("(b)(4)"), "OverlayText must carry overlay + exemption: {ov}");
                assert!(d.has(b"DA"), "/Redact should carry /DA for overlay text styling");
                assert!(
                    ap_txt.contains(r"REDACTED [\(b\)\(4\)]"),
                    "redact AP should render full caption, got: {ap_txt}"
                );
                checked_red = true;
            }
            _ => {}
        }
    }
    assert!(checked_dim && checked_leg && checked_stamp && checked_red);

    // 5. Digital signature visual appearance uses human-readable UTC date & fits within box without raw D:2026...
    let signed = sign_pdf_bytes(
        &raw,
        &SignRequest {
            page: 0,
            rect: RectBox { x: 340.0, y: 480.0, w: 230.0, h: 68.0 },
            signer_name: "A. Engineer, PE".into(),
            reason: "Issued for Construction".into(),
            location: "Auckland, NZ".into(),
            appearance_image: None,
            cert_path: None,
            key_path: None,
            cert_password: None,
            self_signed: true,
        },
    )
    .expect("sign_pdf_bytes");
    let sdoc = load_pdf_mem(&signed).unwrap();
    let spid = *sdoc.get_pages().get(&1).unwrap();
    let sig_wid = sdoc.get_dictionary(spid).unwrap().get(b"Annots").unwrap().as_array().unwrap()[0].as_reference().unwrap();
    let sig_ap = sdoc.get_dictionary(sig_wid).unwrap().get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
    let sig_stream = sdoc.get_object(sig_ap).unwrap().as_stream().unwrap();
    let sig_txt = String::from_utf8_lossy(&sig_stream.decompressed_content().unwrap_or_else(|_| sig_stream.content.clone())).into_owned();
    assert!(sig_txt.contains("UTC"), "signature appearance must show readable UTC timestamp");
    assert!(!sig_txt.contains("D:20"), "signature appearance must NOT show raw PDF D:YYYY... string");
    assert!(sig_txt.contains("W n"), "signature text should be clipped inside the signature box");
}

#[test]
fn aec_flags_save_flatten_unflatten_and_xmp_roundtrip() {
    let raw = blank_pdf(612.0, 792.0, 2);

    // 1. Linked Flag (right-pointing, gold, bold, auto-sized)
    let mut f_right = sample_markup("flg-right", "flag", vec![[100.0, 140.0]]);
    f_right.text = Some("RFI-01 Check Beam".into());
    f_right.subject = "Flag".into();
    f_right.color = "#eab308".into();
    f_right.bold = true;
    f_right.width = None;
    f_right.height = None;
    f_right.flag_direction = Some("right".into());

    // 2. Linked Flag (left-pointing, red, italic, auto-sized)
    let mut f_left = sample_markup("flg-left", "flag", vec![[320.0, 220.0]]);
    f_left.text = Some("Verify Slab Edge".into());
    f_left.subject = "Flag".into();
    f_left.color = "#dc2626".into();
    f_left.italic = true;
    f_left.width = None;
    f_left.height = None;
    f_left.flag_direction = Some("left".into());

    // 3. Unlinked Flags stored in SavePayload.flags for XMP round-trip
    let unlinked_flags = serde_json::json!([
        {
            "id": "uflg-page",
            "title": "Sheet 2 Overview",
            "color": "#0ea5e9",
            "bold": true,
            "italic": false,
            "action": { "kind": "page", "page": 1, "fitMode": "fit-width" },
            "createdAt": 1700000001000i64,
            "modifiedAt": 1700000001000i64
        },
        {
            "id": "uflg-snap",
            "title": "Stair Detail",
            "color": "#22c55e",
            "bold": false,
            "italic": true,
            "action": { "kind": "view", "page": 0, "rect": { "x": 80, "y": 100, "w": 200, "h": 150 } },
            "createdAt": 1700000002000i64,
            "modifiedAt": 1700000002000i64
        }
    ]);

    let payload = SavePayload {
        markups: vec![f_right.clone(), f_left.clone()],
        flags: Some(unlinked_flags.clone()),
        ..Default::default()
    };

    // Save non-destructive PDF and verify annotations + XMP round-trip
    let tmp = std::env::temp_dir().join("fx_test_flags_save.pdf");
    save_pdf(None, Some(raw.clone()), tmp.to_string_lossy().into(), payload.clone(), false).expect("save flags pdf");
    let saved = std::fs::read(&tmp).unwrap();
    let _ = std::fs::remove_file(&tmp);

    let extracted = crate::pdf::extract_foenix_data_impl(None, Some(saved.clone())).expect("extract xmp").expect("xmp present");
    assert_eq!(extracted.markups.len(), 2);
    assert_eq!(extracted.markups[0].kind, "flag");
    assert_eq!(extracted.markups[0].flag_direction.as_deref(), Some("right"));
    assert_eq!(extracted.markups[1].flag_direction.as_deref(), Some("left"));
    let rt_flags = extracted.flags.expect("unlinked flags must round-trip in XMP");
    assert_eq!(rt_flags.as_array().unwrap().len(), 2);
    assert_eq!(rt_flags[0]["title"], "Sheet 2 Overview");
    assert_eq!(rt_flags[1]["action"]["kind"], "view");

    // Inspect PDF /Annots & /AP streams for both Linked Flags
    let doc = load_pdf_mem(&saved).unwrap();
    let pid = *doc.get_pages().get(&1).unwrap();
    let annots = doc.get_dictionary(pid).unwrap().get(b"Annots").unwrap().as_array().unwrap();
    assert_eq!(annots.len(), 2);
    let mut saw_right = false;
    let mut saw_left = false;
    for a in annots {
        let d = doc.get_dictionary(a.as_reference().unwrap()).unwrap();
        assert_eq!(d.get(b"Subtype").unwrap().as_name().unwrap(), b"Stamp");
        assert_eq!(d.get(b"Name").unwrap().as_name().unwrap(), b"Flag");
        assert!(d.has(b"FxMarkup"));
        let ap_id = d.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let ap = doc.get_object(ap_id).unwrap().as_stream().unwrap();
        let ap_txt = String::from_utf8_lossy(&ap.decompressed_content().unwrap_or_else(|_| ap.content.clone())).into_owned();
        if ap_txt.contains("RFI-01 Check Beam") {
            saw_right = true;
        }
        if ap_txt.contains("Verify Slab Edge") {
            saw_left = true;
        }
    }
    assert!(saw_right && saw_left, "both Linked Flag titles must be painted in their /AP streams");

    // Flatten (recoverable) -> verify painted into page content -> Unflatten restores both Linked Flags
    let tmp_flat = std::env::temp_dir().join("fx_test_flags_flat.pdf");
    save_pdf_flattened(None, Some(raw), tmp_flat.to_string_lossy().into(), payload, true).expect("flatten flags");
    let flat_bytes = std::fs::read(&tmp_flat).unwrap();
    let _ = std::fs::remove_file(&tmp_flat);

    let mut flat_doc = load_pdf_mem(&flat_bytes).unwrap();
    let fpid = *flat_doc.get_pages().get(&1).unwrap();
    let content_txt = String::from_utf8_lossy(&flat_doc.get_page_content(fpid).unwrap()).into_owned();
    assert!(content_txt.contains("RFI-01 Check Beam") && content_txt.contains("Verify Slab Edge"), "flattened content must contain both flag labels");

    let (restored, remaining) = unflatten_doc_markups(&mut flat_doc, None, None).expect("unflatten flags");
    assert_eq!(remaining, 0);
    assert_eq!(restored.len(), 2);
    assert!(restored.iter().any(|m| m.id == "flg-right" && m.kind == "flag"));
    assert!(restored.iter().any(|m| m.id == "flg-left" && m.flag_direction.as_deref() == Some("left")));
}

#[test]
fn vp_measure_page_scales_and_viewports_roundtrip() {
    use lopdf::dictionary;

    // 2-page PDF; add a foreign /GEO viewport on page 1 to ensure it is preserved untouched.
    let mut doc = load_pdf_mem(&blank_pdf(612.0, 792.0, 2)).unwrap();
    let p1 = *doc.get_pages().get(&1).unwrap();
    let geo_m = doc.add_object(Object::Dictionary(dictionary! {
        "Type" => "Measure",
        "Subtype" => "GEO",
    }));
    let geo_vp = Object::Dictionary(dictionary! {
        "Type" => "Viewport",
        "Name" => Object::String(b"GIS Layer".to_vec(), lopdf::StringFormat::Literal),
        "BBox" => vec![0.into(), 0.into(), 100.into(), 100.into()],
        "Measure" => Object::Reference(geo_m),
    });
    doc.get_dictionary_mut(p1).unwrap().set("VP", Object::Array(vec![geo_vp]));
    let mut raw = Vec::new();
    doc.save_to(&mut raw).unwrap();

    let pt_per_mm = 72.0 / 25.4;
    let calibrations = serde_json::json!([
        // Page 1 explicit metric scale 1:100 (mm, 1 decimal) + separate Y scale 1:50
        {
            "id": "cal-p1",
            "page": 0,
            "label": "1:100",
            "pdfDistance": pt_per_mm,
            "realDistance": 100.0,
            "unit": "mm",
            "precision": 1,
            "yScale": {
                "label": "1:50",
                "pdfDistance": pt_per_mm,
                "realDistance": 50.0,
                "unit": "mm"
            }
        },
        // Page 1 sub-page Viewport Detail A at 1:20
        {
            "id": "vp-detail",
            "page": 0,
            "label": "1:20",
            "pdfDistance": pt_per_mm,
            "realDistance": 20.0,
            "unit": "mm",
            "precision": 2,
            "name": "Detail A",
            "viewport": { "x": 100.0, "y": 100.0, "w": 200.0, "h": 150.0 }
        },
        // Document-wide imperial architectural fallback (applies to page 2)
        {
            "id": "cal-global",
            "page": -1,
            "label": "1/4\" = 1'-0\"",
            "pdfDistance": 18.0,
            "realDistance": 1.0,
            "unit": "ft-in",
            "fractionPrecision": 16
        }
    ]);

    let payload = SavePayload {
        calibrations,
        ..Default::default()
    };

    let tmp1 = std::env::temp_dir().join("fx_test_vp_save1.pdf");
    let tmp2 = std::env::temp_dir().join("fx_test_vp_save2.pdf");
    let tmp_flat = std::env::temp_dir().join("fx_test_vp_flat.pdf");
    save_pdf(None, Some(raw.clone()), tmp1.to_string_lossy().into(), payload.clone(), false).expect("save 1");
    let bytes1 = std::fs::read(&tmp1).unwrap();
    // Re-save a second time to confirm no duplicate /VP entries
    save_pdf(None, Some(bytes1.clone()), tmp2.to_string_lossy().into(), payload.clone(), false).expect("save 2");
    let bytes2 = std::fs::read(&tmp2).unwrap();
    // Flattened save keeps unmarked /VP page scales
    save_pdf(None, Some(raw), tmp_flat.to_string_lossy().into(), payload, true).expect("flatten");
    let flat_bytes = std::fs::read(&tmp_flat).unwrap();
    let _ = std::fs::remove_file(&tmp1);
    let _ = std::fs::remove_file(&tmp2);
    let _ = std::fs::remove_file(&tmp_flat);

    let saved = load_pdf_mem(&bytes2).unwrap();
    let pages = saved.get_pages();
    let vp1 = saved.get_dictionary(*pages.get(&1).unwrap()).unwrap().get(b"VP").unwrap().as_array().unwrap();
    // Expect exactly 3 entries on page 1: preserved foreign /GEO + page scale + Detail A (no duplicates!)
    assert_eq!(vp1.len(), 3, "page 1 must have foreign /GEO + page scale + Detail A without duplication");

    let geo_entry = vp1[0].as_dict().unwrap();
    assert!(!geo_entry.has(b"FxScale"), "foreign /GEO viewport must survive untouched");

    let ps_entry = vp1[1].as_dict().unwrap();
    assert!(ps_entry.has(b"FxScale"));
    assert!(ps_entry.get(b"Name").is_err(), "full-page scale omits /Name so AEC PDF recognizes it as Page Scale");
    let m1 = saved.get_dictionary(ps_entry.get(b"Measure").unwrap().as_reference().unwrap()).unwrap();
    assert_eq!(m1.get(b"Subtype").unwrap().as_name().unwrap(), b"RL");
    let x1 = m1.get(b"X").unwrap().as_array().unwrap()[0].as_dict().unwrap();
    assert!((crate::pdf::as_f64_pub(x1.get(b"C").unwrap()) - (100.0 / pt_per_mm)).abs() < 1e-3);
    assert_eq!(x1.get(b"D").unwrap().as_i64().unwrap(), 10, "precision 1 => /D 10");
    let d1 = m1.get(b"D").unwrap().as_array().unwrap()[0].as_dict().unwrap();
    assert!((crate::pdf::as_f64_pub(d1.get(b"C").unwrap()) - 1.0).abs() < 1e-6, "/D[0]/C converts from /X[0], so 1.0");
    let a1 = m1.get(b"A").unwrap().as_array().unwrap()[0].as_dict().unwrap();
    assert!((crate::pdf::as_f64_pub(a1.get(b"C").unwrap()) - 1e-6).abs() < 1e-8, "mm² -> sq m = 1e-6");
    let y1 = m1.get(b"Y").unwrap().as_array().unwrap()[0].as_dict().unwrap();
    assert!((crate::pdf::as_f64_pub(y1.get(b"C").unwrap()) - (50.0 / pt_per_mm)).abs() < 1e-3);
    assert!((crate::pdf::as_f64_pub(m1.get(b"CYX").unwrap()) - 1.0).abs() < 1e-6, "same Y/X unit => CYX 1.0");

    // Page 2 gets the document-wide imperial 1/4" = 1'-0" ft-in scale
    let vp2 = saved.get_dictionary(*pages.get(&2).unwrap()).unwrap().get(b"VP").unwrap().as_array().unwrap();
    assert_eq!(vp2.len(), 1);
    let m2 = saved.get_dictionary(vp2[0].as_dict().unwrap().get(b"Measure").unwrap().as_reference().unwrap()).unwrap();
    let x2 = m2.get(b"X").unwrap().as_array().unwrap();
    assert_eq!(x2.len(), 2, "ft-in writes 2-element [ft, in] NumberFormat array");
    assert!((crate::pdf::as_f64_pub(x2[0].as_dict().unwrap().get(b"C").unwrap()) - (1.0 / 18.0)).abs() < 1e-5);
    assert_eq!(x2[1].as_dict().unwrap().get(b"D").unwrap().as_i64().unwrap(), 16);

    // Read scales back from ISO 32000 /VP (as if opening a AEC PDF-calibrated PDF with no XMP)
    let read_back = crate::scales::read_page_scales(&saved);
    assert_eq!(read_back.len(), 3, "should read page 1 scale, page 1 Detail A viewport, and page 2 scale");
    let p1_scale = read_back.iter().find(|c| c["page"] == 0 && c.get("viewport").is_none()).expect("p1 page scale");
    assert_eq!(p1_scale["unit"], "mm");
    assert_eq!(p1_scale["label"], "1:100");
    assert!((p1_scale["realDistance"].as_f64().unwrap() - 100.0).abs() < 1e-2);
    assert_eq!(p1_scale["precision"], 1);
    assert!((p1_scale["yScale"]["realDistance"].as_f64().unwrap() - 50.0).abs() < 1e-2);

    let p1_vp = read_back.iter().find(|c| c["page"] == 0 && c.get("viewport").is_some()).expect("Detail A viewport");
    assert_eq!(p1_vp["name"], "Detail A");
    assert!((p1_vp["realDistance"].as_f64().unwrap() - 20.0).abs() < 1e-2);
    assert!((p1_vp["viewport"]["w"].as_f64().unwrap() - 200.0).abs() < 0.5);
    assert!((p1_vp["viewport"]["h"].as_f64().unwrap() - 150.0).abs() < 0.5);

    let p2_scale = read_back.iter().find(|c| c["page"] == 1 && c.get("viewport").is_none()).expect("p2 page scale");
    assert_eq!(p2_scale["unit"], "ft-in");
    assert_eq!(p2_scale["fractionPrecision"], 16);
    assert!((p2_scale["realDistance"].as_f64().unwrap() - 4.0).abs() < 1e-2, "1 in = 4 ft");

    // Flattened PDF keeps unmarked /VP page scales
    let flat_doc = load_pdf_mem(&flat_bytes).unwrap();
    let fvp1 = flat_doc.get_dictionary(*flat_doc.get_pages().get(&1).unwrap()).unwrap().get(b"VP").unwrap().as_array().unwrap();
    assert!(fvp1.iter().all(|v| !v.as_dict().unwrap().has(b"FxScale")), "flattened /VP entries must be unmarked");
    assert_eq!(crate::scales::read_page_scales(&flat_doc).len(), 3);
}

#[test]
fn sketch_to_scale_rect_rd_formtype_and_hatch_compat() {
    let raw = blank_pdf(612.0, 792.0, 1);
    let pt_per_mm = 72.0 / 25.4;
    // Exact 90x140mm and 1000x1500mm Sketch-to-Scale rectangles at 1:100
    let w_small = 90.0 / 100.0 * pt_per_mm;
    let h_small = 140.0 / 100.0 * pt_per_mm;
    let w_big = 1000.0 / 100.0 * pt_per_mm;
    let h_big = 1500.0 / 100.0 * pt_per_mm;

    let small_rect = Markup {
        id: "sts-small".into(),
        kind: "rectangle".into(),
        page: 0,
        points: vec![Pt { x: 73.327, y: 590.314 }, Pt { x: 73.327 + w_small, y: 590.314 + h_small }],
        color: "#e5484d".into(),
        fill_color: Some("#ffffff".into()),
        opacity: 1.0,
        fill_opacity: Some(0.48),
        line_width: 0.1,
        ..Default::default()
    };

    let concrete_hatch = crate::model::Hatch {
        name: "CONCRETE".into(),
        solid: false,
        scale: 0.3,
        angle: 0.0,
        color: Some("#374151".into()),
        line_width: Some(0.65),
        lines: vec![
            crate::model::PatLine { angle: 50.0, x: 0.0, y: 0.0, dx: 0.2, dy: 0.4, dash: vec![0.05, -0.35] },
            crate::model::PatLine { angle: 0.0, x: 0.1, y: 0.1, dx: 0.15, dy: 0.25, dash: vec![0.0, -0.2] },
        ],
    };
    let big_hatched = Markup {
        id: "sts-hatched".into(),
        kind: "rectangle".into(),
        page: 0,
        points: vec![Pt { x: 97.446, y: 608.192 }, Pt { x: 97.446 + w_big, y: 608.192 + h_big }],
        color: "#2563eb".into(),
        fill_color: Some("#ffffff".into()),
        hatch: Some(concrete_hatch),
        opacity: 1.0,
        fill_opacity: Some(0.48),
        line_width: 0.1,
        ..Default::default()
    };

    let borderless = Markup {
        id: "sts-borderless".into(),
        kind: "rectangle".into(),
        page: 0,
        points: vec![Pt { x: 200.0, y: 200.0 }, Pt { x: 250.0, y: 280.0 }],
        color: "#e5484d".into(),
        fill_color: Some("#ffffff".into()),
        opacity: 1.0,
        fill_opacity: Some(0.57),
        line_width: 0.0,
        ..Default::default()
    };

    let circle = Markup {
        id: "sts-circle".into(),
        kind: "ellipse".into(),
        page: 0,
        points: vec![Pt { x: 300.0, y: 300.0 }, Pt { x: 340.0, y: 340.0 }],
        color: "#16a34a".into(),
        line_width: 0.5,
        ..Default::default()
    };

    let payload = SavePayload {
        markups: vec![small_rect, big_hatched, borderless, circle],
        ..Default::default()
    };

    let tmp = std::env::temp_dir().join("fx_test_sts_compat.pdf");
    save_pdf(None, Some(raw), tmp.to_string_lossy().into(), payload, false).expect("save sts");
    let bytes = std::fs::read(&tmp).unwrap();
    let _ = std::fs::remove_file(&tmp);

    let doc = load_pdf_mem(&bytes).unwrap();
    let pid = *doc.get_pages().get(&1).unwrap();
    let annots = doc.get_dictionary(pid).unwrap().get(b"Annots").unwrap().as_array().unwrap();
    assert_eq!(annots.len(), 4);

    let find = |nm: &str| -> &lopdf::Dictionary {
        annots
            .iter()
            .map(|o| doc.get_dictionary(o.as_reference().unwrap()).unwrap())
            .find(|d| d.get(b"NM").ok().and_then(|o| o.as_str().ok()) == Some(nm.as_bytes()))
            .unwrap()
    };
    let nums = |d: &lopdf::Dictionary, k: &[u8]| -> Vec<f64> {
        d.get(k).unwrap().as_array().unwrap().iter().map(crate::pdf::as_f64_pub).collect()
    };

    // 1. 90x140mm rectangle: tight /Rect + exact /RD recovers exact size
    let a_small = find("sts-small");
    let r = nums(a_small, b"Rect");
    let rd = nums(a_small, b"RD");
    assert!((r[2] - r[0] - (w_small + 0.1)).abs() < 1e-2, "tight /Rect width: {:?}", r);
    let inner_w = (r[2] - rd[2]) - (r[0] + rd[0]);
    let inner_h = (r[3] - rd[3]) - (r[1] + rd[1]);
    assert!((inner_w - w_small).abs() < 1e-3 && (inner_h - h_small).abs() < 1e-3);
    assert!((crate::pdf::as_f64_pub(a_small.get(b"FillOpacity").unwrap()) - 0.48).abs() < 1e-3);

    // 2. 1000x1500mm CONCRETE-hatched rectangle: FormType 1, normalized Matrix, 0.100 w, hatch intact
    let a_big = find("sts-hatched");
    let rb = nums(a_big, b"Rect");
    let rdb = nums(a_big, b"RD");
    let inner_wb = (rb[2] - rdb[2]) - (rb[0] + rdb[0]);
    let inner_hb = (rb[3] - rdb[3]) - (rb[1] + rdb[1]);
    assert!((inner_wb - w_big).abs() < 1e-3 && (inner_hb - h_big).abs() < 1e-3);

    let ap_id = a_big.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
    let ap_stream = doc.get_object(ap_id).unwrap().as_stream().unwrap();
    assert_eq!(ap_stream.dict.get(b"FormType").unwrap().as_i64().unwrap(), 1);
    let mtx: Vec<f64> = ap_stream.dict.get(b"Matrix").unwrap().as_array().unwrap().iter().map(crate::pdf::as_f64_pub).collect();
    assert!((mtx[4] + rb[0]).abs() < 1e-2 && (mtx[5] + rb[1]).abs() < 1e-2, "Matrix must translate BBox to origin: {mtx:?}");
    let res = ap_stream.dict.get(b"Resources").unwrap().as_dict().unwrap();
    assert!(res.has(b"ProcSet"));
    assert!(!res.has(b"Font"), "pure vector /Square AP should not embed unused /Font resources");
    let body = String::from_utf8_lossy(&ap_stream.decompressed_content().unwrap_or_else(|_| ap_stream.content.clone())).into_owned();
    assert!(body.contains("0.100 w"), "thin 0.1pt line width must not clamp up to 0.25pt:\n{body}");
    assert!(
        body.contains("/Pattern cs /BBP scn") && body.contains("/FxGsAPHatch gs"),
        "hatched AP must paint self-contained /Pattern /BBP under /FxGsAPHatch:\n{body}"
    );

    // Self-contained AEC PDF embedded /Pattern object shared between annot dict and /AP/N
    let annot_pat_id = a_big.get(b"Pattern").unwrap().as_reference().unwrap();
    let ap_pat_id = res.get(b"Pattern").unwrap().as_dict().unwrap().get(b"BBP").unwrap().as_reference().unwrap();
    assert_eq!(annot_pat_id, ap_pat_id, "Annot /Pattern and /AP/N /Resources/Pattern/BBP must reference the same Pattern object");
    assert_eq!(a_big.get(b"PatternName").unwrap().as_str().unwrap(), b"CONCRETE");
    assert!(a_big.has(b"PatternColor"));
    assert!((crate::pdf::as_f64_pub(a_big.get(b"PatternScale").unwrap()) - 0.3).abs() < 1e-3);
    let pat_stream = doc.get_object(annot_pat_id).unwrap().as_stream().unwrap();
    assert_eq!(pat_stream.dict.get(b"Type").unwrap().as_name().unwrap(), b"Pattern");
    assert_eq!(pat_stream.dict.get(b"PatternType").unwrap().as_i64().unwrap(), 1);
    assert_eq!(pat_stream.dict.get(b"PaintType").unwrap().as_i64().unwrap(), 1);
    assert_eq!(pat_stream.dict.get(b"TilingType").unwrap().as_i64().unwrap(), 1);
    let pmtx: Vec<f64> = pat_stream.dict.get(b"Matrix").unwrap().as_array().unwrap().iter().map(crate::pdf::as_f64_pub).collect();
    assert!((pmtx[0] - 0.3).abs() < 1e-3 && (pmtx[3] - 0.3).abs() < 1e-3, "Pattern /Matrix must carry scale 0.3: {pmtx:?}");
    let pat_body = String::from_utf8_lossy(&pat_stream.decompressed_content().unwrap_or_else(|_| pat_stream.content.clone())).into_owned();
    assert!(pat_body.contains("1 1 1 rg") && pat_body.contains("re\nf\n"), "tile must paint background fill:\n{pat_body}");
    assert!(pat_body.contains(" m\n") && pat_body.contains(" l\n") && pat_body.contains("S\n"), "tile must contain vector hatch strokes:\n{pat_body}");

    // 3. Borderless rectangle: /Rect equals exact bounds (0 pad, no /RD needed)
    let a_bl = find("sts-borderless");
    let rbl = nums(a_bl, b"Rect");
    assert!((rbl[2] - rbl[0] - 50.0).abs() < 1e-3 && (rbl[3] - rbl[1] - 80.0).abs() < 1e-3);
    assert!(a_bl.get(b"RD").is_err());

    // 4. Circle has exact /RD matching stroke half-width (0.25pt)
    let a_circ = find("sts-circle");
    let rc = nums(a_circ, b"Rect");
    let rdc = nums(a_circ, b"RD");
    assert!(((rc[2] - rdc[2]) - (rc[0] + rdc[0]) - 40.0).abs() < 1e-3);
    assert!(((rc[3] - rdc[3]) - (rc[1] + rdc[1]) - 40.0).abs() < 1e-3);

    // 5. Importing external /Square with /RD, /FillOpacity, and /Pattern preserves exact size, opacity & hatch
    let pbox = crate::annotate::PageBox::size(612.0, 792.0);
    let imported = crate::import_annots::parse_cos_annot_dict(Some(&doc), a_small, 0, 0, pbox, "imp-small").unwrap();
    assert!(((imported.points[1].x - imported.points[0].x).abs() - w_small).abs() < 1e-2);
    assert!(((imported.points[1].y - imported.points[0].y).abs() - h_small).abs() < 1e-2);
    assert!((imported.fill_opacity.unwrap() - 0.48).abs() < 1e-3);

    let imported_hatched = crate::import_annots::parse_cos_annot_dict(Some(&doc), a_big, 0, 0, pbox, "imp-big").unwrap();
    let ih = imported_hatched.hatch.expect("imported AEC PDF /Pattern must restore hatch");
    assert_eq!(ih.name, "CONCRETE");
    assert!((ih.scale - 0.3).abs() < 1e-3);
    assert_eq!(ih.color.as_deref(), Some("#374151"));
    assert!(!ih.lines.is_empty());
}

#[test]
fn embedded_hatch_pattern_shapes_rotations_and_periodic_tiles() {
    use crate::model::{Hatch, PatLine};
    let s12 = 1.0 / 12.0;
    let pl = |a: f64, x: f64, y: f64, dx: f64, dy: f64, dash: &[f64]| PatLine {
        angle: a,
        x,
        y,
        dx,
        dy,
        dash: dash.to_vec(),
    };
    let pl_s = |a: f64, x: f64, y: f64, dx: f64, dy: f64, dash: &[f64]| PatLine {
        angle: a,
        x: x * s12,
        y: y * s12,
        dx: dx * s12,
        dy: dy * s12,
        dash: dash.iter().map(|d| d * s12).collect(),
    };
    let concrete_lines = vec![
        pl_s(50.0, 0.0, 0.0, 4.12975034, -5.89789472, &[0.75, -8.25]),
        pl_s(355.0, 0.0, 0.0, -2.03781207, 7.3723684, &[0.6, -6.6]),
        pl_s(100.45144446, 0.59771681, -0.05229344, 5.7305871, -6.9397673, &[0.63740192, -7.01142112]),
        pl_s(46.1842, 0.0, 2.0, 6.19462554, -8.84684596, &[1.125, -12.375]),
        pl_s(96.63563549, 0.88936745, 1.86206693, 8.59588239, -10.40964966, &[0.95610342, -10.5171376]),
        pl_s(351.18416399, 0.0, 2.0, 7.74327494, 11.05855746, &[0.9, -9.90000001]),
        pl_s(21.0, 1.0, 1.5, 4.12975034, -5.89789472, &[0.75, -8.25]),
        pl_s(326.0, 1.0, 1.5, -2.03781207, 7.3723684, &[0.6, -6.6]),
        pl_s(71.45144474, 1.49742254, 1.16448426, 5.7305871, -6.9397673, &[0.6374019, -7.01142112]),
        pl_s(37.5, 0.0, 0.0, 2.123, 2.567, &[0.0, -6.52, 0.0, -6.7, 0.0, -6.625]),
        pl_s(7.5, 0.0, 0.0, 3.123, 3.567, &[0.0, -3.82, 0.0, -6.37, 0.0, -2.525]),
        pl_s(-32.5, -2.23, 0.0, 4.6234, 2.678, &[0.0, -2.5, 0.0, -7.8, 0.0, -10.35]),
        pl_s(-42.5, -3.23, 0.0, 3.6234, 4.678, &[0.0, -3.25, 0.0, -5.18, 0.0, -7.35]),
    ];
    let ansi31_lines = vec![pl(45.0, 0.0, 0.0, 0.0, 0.125, &[])];
    let brick_lines = vec![
        pl(0.0, 0.0, 0.0, 0.0, 0.25, &[]),
        pl(90.0, 0.0, 0.0, 0.25, 0.25, &[0.25, -0.25]),
    ];
    let cross_lines = vec![
        pl(0.0, 0.0, 0.0, 0.25, 0.25, &[0.125, -0.375]),
        pl(90.0, 0.0625, -0.0625, 0.25, 0.25, &[0.125, -0.375]),
    ];

    let raw = pdf_with_text(&[
        ("UNDERLYING TEXT BEHIND TRANSPARENT HATCH", 60.0, 560.0),
        ("CONCRETE 1000x1500mm (1:100) + Large Tile + Periodic Patterns + Rotated + Circle + Hole", 40.0, 760.0),
    ]);

    let pt_per_mm = 72.0 / 25.4;
    let w_1000 = 1000.0 / 100.0 * pt_per_mm;
    let h_1500 = 1500.0 / 100.0 * pt_per_mm;

    let m_conc_small = Markup {
        id: "h-conc-sts".into(),
        kind: "rectangle".into(),
        page: 0,
        points: vec![Pt { x: 50.0, y: 60.0 }, Pt { x: 50.0 + w_1000, y: 60.0 + h_1500 }],
        color: "#2563eb".into(),
        fill_color: Some("#e5e7eb".into()),
        hatch: Some(Hatch {
            name: "CONCRETE".into(),
            solid: false,
            scale: 0.3,
            angle: 0.0,
            color: Some("#374151".into()),
            line_width: Some(0.65),
            lines: concrete_lines.clone(),
        }),
        opacity: 1.0,
        fill_opacity: Some(0.48),
        line_width: 0.1,
        ..Default::default()
    };

    let m_conc_big = Markup {
        id: "h-conc-big".into(),
        kind: "rectangle".into(),
        page: 0,
        points: vec![Pt { x: 110.0, y: 60.0 }, Pt { x: 270.0, y: 200.0 }],
        color: "#1e40af".into(),
        fill_color: Some("#e5e7eb".into()),
        hatch: Some(Hatch {
            name: "CONCRETE".into(),
            solid: false,
            scale: 0.3,
            angle: 0.0,
            color: Some("#374151".into()),
            line_width: Some(0.65),
            lines: concrete_lines.clone(),
        }),
        opacity: 1.0,
        fill_opacity: Some(0.5),
        line_width: 0.75,
        ..Default::default()
    };

    let m_ansi = Markup {
        id: "h-ansi31".into(),
        kind: "rectangle".into(),
        page: 0,
        points: vec![Pt { x: 300.0, y: 60.0 }, Pt { x: 430.0, y: 170.0 }],
        color: "#dc2626".into(),
        fill_color: Some("#fef2f2".into()),
        hatch: Some(Hatch {
            name: "ANSI31".into(),
            solid: false,
            scale: 1.0,
            angle: 0.0,
            color: Some("#dc2626".into()),
            line_width: Some(0.6),
            lines: ansi31_lines.clone(),
        }),
        opacity: 1.0,
        fill_opacity: Some(0.8),
        line_width: 1.0,
        ..Default::default()
    };

    let m_brick = Markup {
        id: "h-brick".into(),
        kind: "rectangle".into(),
        page: 0,
        points: vec![Pt { x: 450.0, y: 60.0 }, Pt { x: 575.0, y: 170.0 }],
        color: "#7c2d12".into(),
        fill_color: Some("#ffedd5".into()),
        hatch: Some(Hatch {
            name: "BRICK".into(),
            solid: false,
            scale: 0.5,
            angle: 0.0,
            color: Some("#9a3412".into()),
            line_width: Some(0.5),
            lines: brick_lines.clone(),
        }),
        opacity: 1.0,
        fill_opacity: Some(1.0),
        line_width: 1.0,
        ..Default::default()
    };

    // Transparent CROSS hatch over underlying page text (no fillColor!)
    let m_cross = Markup {
        id: "h-cross-nofill".into(),
        kind: "rectangle".into(),
        page: 0,
        points: vec![Pt { x: 50.0, y: 215.0 }, Pt { x: 360.0, y: 270.0 }],
        color: "#15803d".into(),
        fill_color: None,
        hatch: Some(Hatch {
            name: "CROSS".into(),
            solid: false,
            scale: 0.8,
            angle: 0.0,
            color: Some("#15803d".into()),
            line_width: Some(0.6),
            lines: cross_lines,
        }),
        opacity: 1.0,
        fill_opacity: Some(0.7),
        line_width: 1.0,
        ..Default::default()
    };

    // 30-degree rotated ANSI31 rectangle
    let m_rot = Markup {
        id: "h-rot-30".into(),
        kind: "rectangle".into(),
        page: 0,
        points: vec![Pt { x: 410.0, y: 240.0 }, Pt { x: 540.0, y: 330.0 }],
        rotation: 30.0,
        color: "#7e22ce".into(),
        fill_color: Some("#f3e8ff".into()),
        hatch: Some(Hatch {
            name: "ANSI31".into(),
            solid: false,
            scale: 1.0,
            angle: 0.0,
            color: Some("#7e22ce".into()),
            line_width: Some(0.6),
            lines: ansi31_lines,
        }),
        opacity: 1.0,
        fill_opacity: Some(0.65),
        line_width: 1.2,
        ..Default::default()
    };

    // Hatched Circle (BRICK)
    let m_circ = Markup {
        id: "h-circle".into(),
        kind: "ellipse".into(),
        page: 0,
        points: vec![Pt { x: 60.0, y: 310.0 }, Pt { x: 190.0, y: 440.0 }],
        color: "#0369a1".into(),
        fill_color: Some("#e0f2fe".into()),
        hatch: Some(Hatch {
            name: "BRICK".into(),
            solid: false,
            scale: 0.6,
            angle: 0.0,
            color: Some("#0369a1".into()),
            line_width: Some(0.5),
            lines: brick_lines,
        }),
        opacity: 1.0,
        fill_opacity: Some(0.8),
        line_width: 1.0,
        ..Default::default()
    };

    // Hatched Polygon with a cutout hole (CONCRETE)
    let m_poly_hole = Markup {
        id: "h-poly-hole".into(),
        kind: "polygon".into(),
        page: 0,
        points: vec![
            Pt { x: 220.0, y: 310.0 },
            Pt { x: 380.0, y: 310.0 },
            Pt { x: 380.0, y: 440.0 },
            Pt { x: 220.0, y: 440.0 },
        ],
        cutouts: Some(vec![vec![
            Pt { x: 270.0, y: 350.0 },
            Pt { x: 330.0, y: 350.0 },
            Pt { x: 330.0, y: 400.0 },
            Pt { x: 270.0, y: 400.0 },
        ]]),
        color: "#111827".into(),
        fill_color: Some("#d1d5db".into()),
        hatch: Some(Hatch {
            name: "CONCRETE".into(),
            solid: false,
            scale: 0.35,
            angle: 0.0,
            color: Some("#111827".into()),
            line_width: Some(0.65),
            lines: concrete_lines,
        }),
        opacity: 1.0,
        fill_opacity: Some(0.55),
        line_width: 1.0,
        ..Default::default()
    };

    let payload = SavePayload {
        markups: vec![m_conc_small, m_conc_big, m_ansi, m_brick, m_cross, m_rot, m_circ, m_poly_hole],
        ..Default::default()
    };

    let tmp = std::env::temp_dir().join("fx_test_hatch_all_shapes.pdf");
    save_pdf(None, Some(raw), tmp.to_string_lossy().into(), payload, false).expect("save hatch shapes");
    let bytes = std::fs::read(&tmp).unwrap();
    if let Ok(dump) = std::env::var("FOENIX_DUMP_HATCH_PDF") {
        std::fs::write(&dump, &bytes).expect("dump hatch verify pdf");
    }
    let _ = std::fs::remove_file(&tmp);

    let doc = load_pdf_mem(&bytes).unwrap();
    let pid = *doc.get_pages().get(&1).unwrap();
    let annots = doc.get_dictionary(pid).unwrap().get(b"Annots").unwrap().as_array().unwrap();
    assert_eq!(annots.len(), 8);

    let find = |nm: &str| -> &lopdf::Dictionary {
        annots
            .iter()
            .map(|o| doc.get_dictionary(o.as_reference().unwrap()).unwrap())
            .find(|d| d.get(b"NM").ok().and_then(|o| o.as_str().ok()) == Some(nm.as_bytes()))
            .unwrap()
    };

    // Every hatched shape must carry matching /Pattern == /AP/N /Resources/Pattern/BBP
    for nm in ["h-conc-sts", "h-conc-big", "h-ansi31", "h-brick", "h-cross-nofill", "h-rot-30", "h-circle", "h-poly-hole"] {
        let a = find(nm);
        let p_ref = a.get(b"Pattern").unwrap_or_else(|_| panic!("{nm} missing /Pattern")).as_reference().unwrap();
        let ap_id = a.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let ap = doc.get_object(ap_id).unwrap().as_stream().unwrap();
        let bbp_ref = ap
            .dict
            .get(b"Resources")
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"Pattern")
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"BBP")
            .unwrap()
            .as_reference()
            .unwrap();
        assert_eq!(p_ref, bbp_ref, "{nm}: /Pattern and /AP/N /BBP must share the same indirect object");
    }

    // Periodic ANSI31 tile must be exact sqrt(2)*9 = 12.7279pt square
    let ansi_pat_id = find("h-ansi31").get(b"Pattern").unwrap().as_reference().unwrap();
    let ansi_pat = doc.get_object(ansi_pat_id).unwrap().as_stream().unwrap();
    let xstep = crate::pdf::as_f64_pub(ansi_pat.dict.get(b"XStep").unwrap());
    let ystep = crate::pdf::as_f64_pub(ansi_pat.dict.get(b"YStep").unwrap());
    let expect_ansi = 0.125 * 72.0 * std::f64::consts::SQRT_2;
    assert!((xstep - expect_ansi).abs() < 1e-2 && (ystep - expect_ansi).abs() < 1e-2, "ANSI31 tile: {xstep} x {ystep}");

    // Periodic BRICK tile must be exact 36x36pt
    let brick_pat_id = find("h-brick").get(b"Pattern").unwrap().as_reference().unwrap();
    let brick_pat = doc.get_object(brick_pat_id).unwrap().as_stream().unwrap();
    let bx = crate::pdf::as_f64_pub(brick_pat.dict.get(b"XStep").unwrap());
    let by = crate::pdf::as_f64_pub(brick_pat.dict.get(b"YStep").unwrap());
    assert!((bx - 36.0).abs() < 1e-2 && (by - 36.0).abs() < 1e-2, "BRICK tile: {bx} x {by}");

    // Transparent CROSS tile must NOT paint an opaque background `re f`
    let cross_pat_id = find("h-cross-nofill").get(b"Pattern").unwrap().as_reference().unwrap();
    let cross_pat = doc.get_object(cross_pat_id).unwrap().as_stream().unwrap();
    let cross_body = String::from_utf8_lossy(&cross_pat.decompressed_content().unwrap_or_else(|_| cross_pat.content.clone())).into_owned();
    assert!(!cross_body.contains("re\nf"), "unfilled hatch must not paint solid tile background:\n{cross_body}");

    // Rotated 30° rectangle must rotate Pattern /Matrix by -30° in y-up PDF space
    let rot_pat_id = find("h-rot-30").get(b"Pattern").unwrap().as_reference().unwrap();
    let rot_pat = doc.get_object(rot_pat_id).unwrap().as_stream().unwrap();
    let rmtx: Vec<f64> = rot_pat.dict.get(b"Matrix").unwrap().as_array().unwrap().iter().map(crate::pdf::as_f64_pub).collect();
    assert!((rmtx[0] - (-30.0_f64).to_radians().cos()).abs() < 1e-3, "rot matrix cos: {rmtx:?}");
    assert!((rmtx[1] - (-30.0_f64).to_radians().sin()).abs() < 1e-3, "rot matrix sin: {rmtx:?}");

    // Polygon with cutout hole must use even-odd fill `f*` so the hole stays punched out
    let hole_ap_id = find("h-poly-hole").get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
    let hole_ap = doc.get_object(hole_ap_id).unwrap().as_stream().unwrap();
    let hole_body = String::from_utf8_lossy(&hole_ap.decompressed_content().unwrap_or_else(|_| hole_ap.content.clone())).into_owned();
    assert!(hole_body.contains("f*\n"), "cutout polygon must use even-odd f*:\n{hole_body}");
}

#[test]
fn pdf_stamps_ap_extract_save_flatten_multiply_rotated_and_btx() {
    use base64::Engine;

    let raw = blank_pdf(612.0, 792.0, 1);
    let mut doc = load_pdf_mem(&raw).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();

    // 1. Rich AEC PDF submittal stamp: nested Form XObject, font, negative BBox, /CA 0.5 + /ExtGState ca 0.5,
    //    baked /Rotate 45 metadata, /Name with #20 space escape, and /P back-reference to the page.
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica-Bold",
    });
    let inner_form_id = doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "FormType" => 1i64,
            "BBox" => vec![(-100.0).into(), (-40.0).into(), 100.0.into(), 40.0.into()],
            "Resources" => dictionary! { "Font" => dictionary! { "F1" => font_id } },
        },
        b"0.08 0.50 0.24 RG 2 w -98 -38 196 76 re S BT /F1 14 Tf 0.08 0.50 0.24 rg -72 6 Td (APPROVED AS NOTED) Tj ET\n".to_vec(),
    ));
    let ap_gs_id = doc.add_object(dictionary! { "Type" => "ExtGState", "ca" => 0.5f32, "CA" => 0.5f32 });
    let submittal_ap_id = doc.add_object(Stream::new(
        dictionary! {
            // Deliberately omit /Type and /Subtype to verify normalizer adds Form XObject headers.
            "BBox" => vec![(-100.0).into(), (-40.0).into(), 100.0.into(), 40.0.into()],
            "Matrix" => vec![1.0.into(), 0.0.into(), 0.0.into(), 1.0.into(), 100.0.into(), 40.0.into()],
            "Resources" => dictionary! {
                "XObject" => dictionary! { "FmInner" => inner_form_id },
                "ExtGState" => dictionary! { "GS0" => ap_gs_id },
            },
            // Back-reference to the page must NOT pull the page tree into the standalone stamp PDF.
            "P" => page_id,
        },
        b"q /GS0 gs /FmInner Do Q\n".to_vec(),
    ));
    let submittal_stamp_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Stamp",
        "NM" => Object::String(b"bb-stamp-submittal".to_vec(), StringFormat::Literal),
        "Name" => Object::Name(b"#23Submittal#20Review".to_vec()),
        "Subj" => Object::String(b"Submittal Review".to_vec(), StringFormat::Literal),
        "T" => Object::String(b"Structural Eng".to_vec(), StringFormat::Literal),
        "Rect" => vec![80.0.into(), 500.0.into(), 280.0.into(), 580.0.into()],
        "CA" => 0.5f32,
        "Rotate" => 45i64,
        "F" => 4i64,
        "AP" => dictionary! { "N" => submittal_ap_id },
    });

    // 2. Small 18x18 AEC PDF symbol stamp (must NOT be clamped up to 40x20!)
    let small_ap_id = doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "FormType" => 1i64,
            "BBox" => vec![0.0.into(), 0.0.into(), 18.0.into(), 18.0.into()],
        },
        b"0 0.6 0 RG 2 w 2 9 m 7 3 l 16 15 l S\n".to_vec(),
    ));
    let small_stamp_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Stamp",
        "NM" => Object::String(b"bb-stamp-check".to_vec(), StringFormat::Literal),
        "Name" => Object::Name(b"CheckMark".to_vec()),
        "Rect" => vec![320.0.into(), 540.0.into(), 338.0.into(), 558.0.into()],
        "AP" => dictionary! { "N" => small_ap_id },
    });

    // 3. AEC PDF Multiply stamp (e.g. scanned signature on white background with /BM /Multiply)
    let mul_gs_id = doc.add_object(dictionary! { "Type" => "ExtGState", "BM" => "Multiply", "ca" => 1.0f32, "CA" => 1.0f32 });
    let mul_ap_id = doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "FormType" => 1i64,
            "BBox" => vec![0.0.into(), 0.0.into(), 120.0.into(), 40.0.into()],
            "Resources" => dictionary! { "ExtGState" => dictionary! { "GS0" => mul_gs_id } },
        },
        b"q /GS0 gs 1 1 1 rg 0 0 120 40 re f 0 0 0.8 RG 2 w 10 20 m 110 25 l S Q\n".to_vec(),
    ));
    let mul_stamp_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Stamp",
        "NM" => Object::String(b"bb-stamp-multiply".to_vec(), StringFormat::Literal),
        "Name" => Object::Name(b"Signature".to_vec()),
        "Rect" => vec![80.0.into(), 400.0.into(), 200.0.into(), 440.0.into()],
        "AP" => dictionary! { "N" => mul_ap_id },
    });

    // 4. AEC PDF /Stamp with state sub-dictionary in /AP /N + /AS /On
    let state_on_id = doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "FormType" => 1i64,
            "BBox" => vec![0.0.into(), 0.0.into(), 60.0.into(), 30.0.into()],
        },
        b"0.9 0.1 0.1 rg 0 0 60 30 re f\n".to_vec(),
    ));
    let state_stamp_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Stamp",
        "NM" => Object::String(b"bb-stamp-state".to_vec(), StringFormat::Literal),
        "AS" => "On",
        "Rect" => vec![250.0.into(), 400.0.into(), 310.0.into(), 430.0.into()],
        "AP" => dictionary! { "N" => dictionary! { "On" => state_on_id } },
    });

    // 5. AEC PDF placed Image markup (`/Subtype /Stamp /IT /StampImage`)
    let img_xobj_id = doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Image",
            "Width" => 2i64,
            "Height" => 2i64,
            "ColorSpace" => "DeviceRGB",
            "BitsPerComponent" => 8i64,
        },
        vec![255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0],
    ));
    let img_ap_id = doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "FormType" => 1i64,
            "BBox" => vec![0.0.into(), 0.0.into(), 100.0.into(), 50.0.into()],
            "Resources" => dictionary! { "XObject" => dictionary! { "Im0" => img_xobj_id } },
        },
        b"q 100 0 0 50 0 0 cm /Im0 Do Q\n".to_vec(),
    ));
    let img_stamp_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Stamp",
        "IT" => "StampImage",
        "NM" => Object::String(b"bb-stamp-image".to_vec(), StringFormat::Literal),
        "Rect" => vec![350.0.into(), 400.0.into(), 450.0.into(), 450.0.into()],
        "AP" => dictionary! { "N" => img_ap_id },
    });

    // 6. Bare /Stamp without /AP /N (fallback label + sensible color)
    let bare_stamp_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Stamp",
        "NM" => Object::String(b"bb-stamp-bare".to_vec(), StringFormat::Literal),
        "Name" => Object::Name(b"SBNotApproved".to_vec()),
        "Rect" => vec![80.0.into(), 300.0.into(), 220.0.into(), 340.0.into()],
    });

    if let Ok(Object::Dictionary(pd)) = doc.get_object_mut(page_id) {
        pd.set(
            "Annots",
            vec![
                submittal_stamp_id.into(),
                small_stamp_id.into(),
                mul_stamp_id.into(),
                state_stamp_id.into(),
                img_stamp_id.into(),
                bare_stamp_id.into(),
            ],
        );
    }

    // Import all 6 stamps
    let imported = import_external_markups_from_doc(&doc, &BTreeSet::new());
    assert_eq!(imported.markups.len(), 6);
    let by_id = |id: &str| imported.markups.iter().find(|m| m.id == id).unwrap_or_else(|| panic!("missing {id}"));

    let sub = by_id("bb-stamp-submittal");
    assert_eq!(sub.kind, "stamp");
    assert!(sub.image_data.as_deref().unwrap_or("").starts_with("data:application/pdf;base64,"));
    assert!((sub.width.unwrap() - 200.0).abs() < 1e-3 && (sub.height.unwrap() - 80.0).abs() < 1e-3);
    assert!((sub.opacity - 1.0).abs() < 1e-6, "AP stamp must not double-apply /CA opacity");
    assert!((sub.rotation - 0.0).abs() < 1e-6, "AP stamp must not double-apply /Rotate");
    assert_eq!(sub.text.as_deref(), Some("Submittal Review"));
    // Verify extracted standalone PDF is valid, 1-page, and did NOT copy the source page tree
    let sub_pdf_bytes = base64::engine::general_purpose::STANDARD
        .decode(sub.image_data.as_deref().unwrap().split(',').nth(1).unwrap())
        .unwrap();
    let sub_doc = load_pdf_mem(&sub_pdf_bytes).expect("parse extracted stamp PDF");
    assert_eq!(sub_doc.get_pages().len(), 1);
    assert!(sub_doc.objects.len() < 20, "standalone stamp PDF leaked unexpected objects: {}", sub_doc.objects.len());

    let chk = by_id("bb-stamp-check");
    assert!(chk.image_data.as_deref().unwrap_or("").starts_with("data:application/pdf;base64,"));
    assert!((chk.width.unwrap() - 18.0).abs() < 1e-3 && (chk.height.unwrap() - 18.0).abs() < 1e-3, "small stamp must keep 18x18 size");

    let mul = by_id("bb-stamp-multiply");
    assert!(mul.image_data.as_deref().unwrap_or("").starts_with("data:application/pdf;base64,"));
    assert_eq!(mul.blend_mode.as_deref(), Some("multiply"));

    let st = by_id("bb-stamp-state");
    assert!(st.image_data.as_deref().unwrap_or("").starts_with("data:application/pdf;base64,"));

    let im = by_id("bb-stamp-image");
    assert!(im.image_data.as_deref().unwrap_or("").starts_with("data:application/pdf;base64,"));

    let bare = by_id("bb-stamp-bare");
    assert!(bare.image_data.is_none());
    assert_eq!(bare.text.as_deref(), Some("Not Approved"));
    assert_eq!(bare.color, "#dc2626");

    // Round-trip SAVE: verify no duplicates, exact /Rect (zero +14pt bloat!), Form XObject preserved, no /BS on AP stamps
    let mut src_bytes = Vec::new();
    doc.save_to(&mut src_bytes).unwrap();
    let tmp_save = std::env::temp_dir().join("fx_test_bb_stamps_save.pdf");
    let payload = SavePayload {
        markups: imported.markups.clone(),
        imported_annot_nms: Some(imported.imported_nms.clone()),
        ..Default::default()
    };
    save_pdf(None, Some(src_bytes.clone()), tmp_save.to_string_lossy().into(), payload.clone(), false).expect("save_pdf");
    let saved_bytes = std::fs::read(&tmp_save).unwrap();
    let _ = std::fs::remove_file(&tmp_save);
    let saved_doc = load_pdf_mem(&saved_bytes).expect("reparse saved stamps PDF");
    let spid = *saved_doc.get_pages().get(&1).unwrap();
    let sannots = saved_doc.get_dictionary(spid).unwrap().get(b"Annots").unwrap().as_array().unwrap();
    assert_eq!(sannots.len(), 6, "no duplicate stamps after re-save");

    let find_saved = |nm: &str| {
        sannots
            .iter()
            .filter_map(|o| o.as_reference().ok())
            .filter_map(|id| saved_doc.get_dictionary(id).ok())
            .find(|d| d.get(b"NM").ok().and_then(|o| o.as_str().ok()) == Some(nm.as_bytes()))
            .unwrap_or_else(|| panic!("saved annot {nm} missing"))
    };
    let saved_sub = find_saved("bb-stamp-submittal");
    let saved_name = saved_sub.get(b"Name").unwrap().as_name().unwrap();
    assert_eq!(
        crate::import_annots::decode_pdf_name_escapes(&String::from_utf8_lossy(saved_name)),
        "#Submittal Review",
        "saved /Name must preserve PDF stamp name"
    );
    let srect: Vec<f64> = saved_sub.get(b"Rect").unwrap().as_array().unwrap().iter().map(crate::pdf::as_f64_pub).collect();
    assert!((srect[0] - 80.0).abs() < 1e-2 && (srect[1] - 500.0).abs() < 1e-2 && (srect[2] - 280.0).abs() < 1e-2 && (srect[3] - 580.0).abs() < 1e-2,
        "saved PDF stamp /Rect must stay exact without padding bloat: {srect:?}");
    assert!(saved_sub.get(b"BS").is_err(), "artwork stamp must not emit /BS border");
    let sap_id = saved_sub.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
    let sap = saved_doc.get_object(sap_id).unwrap().as_stream().unwrap();
    let sap_body = String::from_utf8_lossy(&sap.decompressed_content().unwrap_or_else(|_| sap.content.clone())).into_owned();
    assert!(sap_body.contains("/Sn1 Do"), "saved AEC PDF stamp must paint imported Form XObject /Sn1: {sap_body}");
    assert!(!sap_body.contains("Tj"), "saved AEC PDF stamp must NOT paint fallback rubber-stamp text over artwork: {sap_body}");

    // Round-trip FLATTEN: all 5 PDF artwork stamps embed as `/FxSn* Do` Form XObjects!
    let tmp_flat = std::env::temp_dir().join("fx_test_bb_stamps_flat.pdf");
    save_pdf_flattened(None, Some(src_bytes), tmp_flat.to_string_lossy().into(), payload, true).expect("flatten stamps");
    let flat_bytes = std::fs::read(&tmp_flat).unwrap();
    let _ = std::fs::remove_file(&tmp_flat);
    let flat_doc = load_pdf_mem(&flat_bytes).expect("reparse flattened stamps PDF");
    let fpid = *flat_doc.get_pages().get(&1).unwrap();
    let fcontent = String::from_utf8_lossy(&flat_doc.get_page_content(fpid).unwrap()).into_owned();
    assert!(fcontent.contains("/FxSn1 Do") && fcontent.contains("/FxSn5 Do"), "all 5 vector stamps must flatten as Form XObjects:\n{fcontent}");

    // 7. AEC PDF `.pdf` stamp template with non-zero CropBox + page-1 /FreeText annotation
    let mut tpl_doc = load_pdf_mem(&blank_pdf(300.0, 200.0, 1)).unwrap();
    let tpid = *tpl_doc.get_pages().get(&1).unwrap();
    let tfont = tpl_doc.add_object(dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica-Bold" });
    let tcontent = tpl_doc.add_object(Stream::new(dictionary! {}, b"0.1 0.2 0.7 RG 2 w 22 22 196 76 re S\n".to_vec()));
    let tdyn_ap = tpl_doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "FormType" => 1i64,
            "BBox" => vec![0.0.into(), 0.0.into(), 180.0.into(), 24.0.into()],
            "Resources" => dictionary! { "Font" => dictionary! { "F1" => tfont } },
        },
        b"BT /F1 12 Tf 0.1 0.2 0.7 rg 4 6 Td (DYNAMIC REV 3) Tj ET\n".to_vec(),
    ));
    let tdyn_annot = tpl_doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "FreeText",
        "Rect" => vec![30.0.into(), 40.0.into(), 210.0.into(), 64.0.into()],
        "AP" => dictionary! { "N" => tdyn_ap },
    });
    if let Ok(Object::Dictionary(pd)) = tpl_doc.get_object_mut(tpid) {
        pd.set("CropBox", vec![20.0.into(), 20.0.into(), 220.0.into(), 100.0.into()]);
        pd.set("Contents", tcontent);
        pd.set("Annots", vec![tdyn_annot.into()]);
    }
    let mut tpl_bytes = Vec::new();
    tpl_doc.save_to(&mut tpl_bytes).unwrap();
    let tpl_url = format!("data:application/pdf;base64,{}", base64::engine::general_purpose::STANDARD.encode(&tpl_bytes));
    let mut target_doc = load_pdf_mem(&blank_pdf(612.0, 792.0, 1)).unwrap();
    let xid = crate::pdf::import_snapshot_form(&mut target_doc, &tpl_url).unwrap().expect("imported template form");
    let xform = target_doc.get_object(xid).unwrap().as_stream().unwrap();
    let xbody = String::from_utf8_lossy(&xform.decompressed_content().unwrap_or_else(|_| xform.content.clone())).into_owned();
    assert!(xbody.contains("/FxStAn1 Do"), "external AEC PDF stamp template page-1 annotations must be preserved:\n{xbody}");
    let xbbox: Vec<f64> = xform.dict.get(b"BBox").unwrap().as_array().unwrap().iter().map(crate::pdf::as_f64_pub).collect();
    assert!((xbbox[0] - 20.0).abs() < 1e-2 && (xbbox[2] - 220.0).abs() < 1e-2, "CropBox origin must be preserved: {xbbox:?}");

    // 8. AEC PDF `.btx` Tool Set containing a multi-object COS `/Stamp` with `/AP << /N 2 0 R >>`
    let btx_cos = b"1 0 obj\n<< /Type /Annot /Subtype /Stamp /Name /CustomSeal /Subj (PE Seal) /Rect [0 0 120 120] /AP << /N 2 0 R >> >>\nendobj\n\
2 0 obj\n<< /Type /XObject /Subtype /Form /FormType 1 /BBox [0 0 120 120] /Length 31 >>\nstream\n0.8 0 0 RG 2 w 10 10 100 100 re S\nendstream\nendobj\n";
    let hex_raw: String = btx_cos.iter().map(|b| format!("{b:02X}")).collect();
    let btx_xml = format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?><RevuToolSet><Name>Stamps Set</Name><ToolChestItem><Subject>PE Seal</Subject><Raw>{hex_raw}</Raw></ToolChestItem></RevuToolSet>"
    );
    let btx_set = import_btx_bytes(btx_xml.as_bytes(), "Stamps").expect("import BTX stamp");
    assert_eq!(btx_set["tools"][0]["type"], "stamp");
    assert_eq!(btx_set["tools"][0]["mode"], "drawing", "BTX stamp with /AP/N must promote to drawing mode");
    let shape_img = btx_set["tools"][0]["shapes"][0]["imageData"].as_str().unwrap_or("");
    assert!(shape_img.starts_with("data:application/pdf;base64,"), "BTX stamp must carry extracted /AP/N PDF");
    assert_eq!(btx_set["tools"][0]["shapes"][0]["stampName"], "CustomSeal");

    // 9. Name with literal space / # round-trips cleanly through lopdf without breaking PDF syntax
    let mut sp_stamp = sub.clone();
    sp_stamp.id = "bb-space-name".into();
    sp_stamp.stamp_name = Some("For Construction #1".into());
    let tmp_sp = std::env::temp_dir().join("fx_test_bb_space_name.pdf");
    let sp_payload = SavePayload { markups: vec![sp_stamp], ..Default::default() };
    save_pdf(None, Some(blank_pdf(612.0, 792.0, 1)), tmp_sp.to_string_lossy().into(), sp_payload, false).unwrap();
    let sp_doc = load_pdf_mem(&std::fs::read(&tmp_sp).unwrap()).expect("PDF with spaced stamp /Name must parse cleanly");
    let _ = std::fs::remove_file(&tmp_sp);
    let sp_pid = *sp_doc.get_pages().get(&1).unwrap();
    let sp_annots = sp_doc.get_dictionary(sp_pid).unwrap().get(b"Annots").unwrap().as_array().unwrap();
    let sp_annot = sp_doc.get_dictionary(sp_annots[0].as_reference().unwrap()).unwrap();
    let sp_name = sp_annot.get(b"Name").unwrap().as_name().unwrap();
    assert_eq!(
        crate::import_annots::decode_pdf_name_escapes(&String::from_utf8_lossy(sp_name)),
        "For Construction #1"
    );

    // 10. Taking a Snapshot over an imported AEC PDF stamp captures its Form XObject
    let snap_inc = crate::pdf::SnapshotInclude {
        annotations: false,
        markups: vec![sub.clone()],
        calibrations: serde_json::Value::Null,
    };
    let snap_out = crate::pdf::snapshot_region_bytes(
        None,
        Some(blank_pdf(612.0, 792.0, 1)),
        0,
        [60.0, 480.0, 300.0, 600.0],
        Some(snap_inc),
    )
    .expect("snapshot over AEC PDF stamp");
    assert!(snap_out.ops > 0 && !snap_out.pdf.is_empty());
    let snap_doc = load_pdf_mem(&snap_out.pdf).expect("parse snapshot containing AEC PDF stamp");
    let has_fxmx = snap_doc.objects.values().any(|o| match o {
        Object::Stream(s) => {
            let b = String::from_utf8_lossy(&s.decompressed_content().unwrap_or_else(|_| s.content.clone())).into_owned();
            b.contains("/FxMx1 Do")
        }
        _ => false,
    });
    assert!(has_fxmx, "snapshot over AEC PDF stamp must paint its XObject");
}

#[test]
fn pdf_stamps_pdfium_pixel_parity_upright_and_rotated_pages() {
    crate::render::init(None);
    if crate::render::render_status().is_err() {
        return; // PDFium library not staged on this machine
    }

    for &page_rot in &[0i64, 90, 180, 270] {
        let raw = blank_pdf(300.0, 400.0, 1);
        let mut doc = load_pdf_mem(&raw).unwrap();
        let page_id = *doc.get_pages().get(&1).unwrap();
        if page_rot != 0 {
            if let Ok(Object::Dictionary(pd)) = doc.get_object_mut(page_id) {
                pd.set("Rotate", Object::Integer(page_rot));
            }
        }
        // Asymmetric graphic (green top bar + blue bottom-left block + red right bar) so
        // ANY rotation error, mirror flip, offset, or double-opacity immediately fails pixel parity!
        let gs_id = doc.add_object(dictionary! { "Type" => "ExtGState", "ca" => 0.7f32, "CA" => 0.7f32 });
        let ap_id = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Form",
                "FormType" => 1i64,
                "BBox" => vec![(-60.0).into(), (-30.0).into(), 60.0.into(), 30.0.into()],
                "Matrix" => vec![1.0.into(), 0.0.into(), 0.0.into(), 1.0.into(), 60.0.into(), 30.0.into()],
                "Resources" => dictionary! { "ExtGState" => dictionary! { "GS0" => gs_id } },
            },
            b"q /GS0 gs \
              0 0.7 0.2 rg -60 10 120 20 re f \
              0.1 0.2 0.9 rg -60 -30 40 35 re f \
              0.9 0.1 0.1 rg 30 -30 30 35 re f \
              Q\n"
            .to_vec(),
        ));
        let stamp_id = doc.add_object(dictionary! {
            "Type" => "Annot",
            "Subtype" => "Stamp",
            "NM" => Object::String(format!("rot-stamp-{page_rot}").into_bytes(), StringFormat::Literal),
            "Name" => Object::Name(b"Approved".to_vec()),
            "Rect" => vec![60.0.into(), 110.0.into(), 180.0.into(), 170.0.into()],
            "CA" => 0.7f32,
            "Rotate" => 30i64, // baked into AP; must not double-rotate
            "F" => 4i64,
            "AP" => dictionary! { "N" => ap_id },
        });
        if let Ok(Object::Dictionary(pd)) = doc.get_object_mut(page_id) {
            pd.set("Annots", vec![stamp_id.into()]);
        }

        let mut orig_bytes = Vec::new();
        doc.save_to(&mut orig_bytes).unwrap();

        let imported = import_external_markups_from_doc(&doc, &BTreeSet::new());
        assert_eq!(imported.markups.len(), 1);
        let payload = SavePayload {
            markups: imported.markups.clone(),
            imported_annot_nms: Some(imported.imported_nms.clone()),
            ..Default::default()
        };

        let tmp_save = std::env::temp_dir().join(format!("fx_px_stamp_save_{page_rot}.pdf"));
        let tmp_flat = std::env::temp_dir().join(format!("fx_px_stamp_flat_{page_rot}.pdf"));
        save_pdf(None, Some(orig_bytes.clone()), tmp_save.to_string_lossy().into(), payload.clone(), false).unwrap();
        save_pdf_flattened(None, Some(orig_bytes.clone()), tmp_flat.to_string_lossy().into(), payload, true).unwrap();
        let saved_bytes = std::fs::read(&tmp_save).unwrap();
        let flat_bytes = std::fs::read(&tmp_flat).unwrap();
        let _ = std::fs::remove_file(&tmp_save);
        let _ = std::fs::remove_file(&tmp_flat);

        let (vw, vh) = if page_rot % 180 == 90 { (400u32, 300u32) } else { (300u32, 400u32) };
        let render_rgba = |key: &str, bytes: Vec<u8>| -> Vec<u8> {
            crate::render::open_blocking(key.into(), bytes).unwrap();
            let px = crate::render::tile_blocking(key.into(), 0, 1.0, 0.0, 0.0, vw, vh, false).unwrap();
            let _ = crate::render::render_close(key.into());
            px
        };

        let orig_px = render_rgba(&format!("orig-{page_rot}"), orig_bytes);
        let saved_px = render_rgba(&format!("saved-{page_rot}"), saved_bytes);
        let flat_px = render_rgba(&format!("flat-{page_rot}"), flat_bytes);

        let non_white = |buf: &[u8]| buf.chunks_exact(4).filter(|p| p[0] < 250 || p[1] < 250 || p[2] < 250).count();
        assert!(non_white(&orig_px) > 4000, "rot={page_rot}: original stamp did not render ({} px)", non_white(&orig_px));

        let max_diff = |a: &[u8], b: &[u8]| -> (usize, u8) {
            let mut changed = 0usize;
            let mut peak = 0u8;
            for (pa, pb) in a.chunks_exact(4).zip(b.chunks_exact(4)) {
                let d = pa[0].abs_diff(pb[0]).max(pa[1].abs_diff(pb[1])).max(pa[2].abs_diff(pb[2]));
                if d > 2 {
                    changed += 1;
                }
                peak = peak.max(d);
            }
            (changed, peak)
        };
        let (diff_save, peak_save) = max_diff(&orig_px, &saved_px);
        let (diff_flat, peak_flat) = max_diff(&orig_px, &flat_px);
        assert!(
            diff_save == 0,
            "rot={page_rot}: saved PDF stamp pixels diverged from original ({diff_save} px, max channel diff {peak_save})"
        );
        assert!(
            diff_flat == 0,
            "rot={page_rot}: flattened PDF stamp pixels diverged from original ({diff_flat} px, max channel diff {peak_flat})"
        );

        // Also render the extracted standalone `image_data` PDF (what the editor renders
        // on screen via `snapshotPreview`) and compare it pixel-for-pixel against the
        // stamp's exact view-space region in `orig_px`!
        use base64::Engine;
        let m = &imported.markups[0];
        let ap_pdf = base64::engine::general_purpose::STANDARD
            .decode(m.image_data.as_deref().unwrap().split(',').nth(1).unwrap())
            .unwrap();
        let sw = m.width.unwrap().round() as u32;
        let sh = m.height.unwrap().round() as u32;
        let sx = m.points[0].x.round() as u32;
        let sy = m.points[0].y.round() as u32;
        crate::render::open_blocking(format!("ap-{page_rot}"), ap_pdf).unwrap();
        let ap_px = crate::render::tile_blocking(format!("ap-{page_rot}"), 0, 1.0, 0.0, 0.0, sw, sh, false).unwrap();
        let _ = crate::render::render_close(format!("ap-{page_rot}"));
        let mut orig_crop = Vec::with_capacity((sw * sh * 4) as usize);
        for row in 0..sh {
            let start = (((sy + row) * vw + sx) * 4) as usize;
            orig_crop.extend_from_slice(&orig_px[start..start + (sw * 4) as usize]);
        }
        let (diff_screen, peak_screen) = max_diff(&orig_crop, &ap_px);
        assert!(
            diff_screen == 0,
            "rot={page_rot}: on-screen extracted stamp PDF pixels diverged from original ({diff_screen} px, max channel diff {peak_screen})"
        );
    }

    // Also verify a AEC PDF stamp with a 30° rotated /AP /N /Matrix on a page with a non-zero /CropBox!
    let raw = blank_pdf(400.0, 500.0, 1);
    let mut doc = load_pdf_mem(&raw).unwrap();
    let pid = *doc.get_pages().get(&1).unwrap();
    let rad = 30.0_f64.to_radians();
    let (c, s) = (rad.cos(), rad.sin());
    let bw = 100.0 * c + 40.0 * s;
    let bh = 100.0 * s + 40.0 * c;
    let ap_id = doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "FormType" => 1i64,
            "BBox" => vec![(-50.0).into(), (-20.0).into(), 50.0.into(), 20.0.into()],
            "Matrix" => vec![
                Object::Real(c as f32), Object::Real(s as f32),
                Object::Real((-s) as f32), Object::Real(c as f32),
                0.0.into(), 0.0.into(),
            ],
        },
        b"0.85 0.1 0.1 rg -50 0 100 20 re f 0.1 0.2 0.85 rg -50 -20 40 20 re f\n".to_vec(),
    ));
    let stamp_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Stamp",
        "NM" => Object::String(b"rot-matrix-stamp".to_vec(), StringFormat::Literal),
        "Rect" => vec![100.0.into(), 140.0.into(), Object::Real((100.0 + bw) as f32), Object::Real((140.0 + bh) as f32)],
        "Rotate" => 30i64,
        "F" => 4i64,
        "AP" => dictionary! { "N" => ap_id },
    });
    if let Ok(Object::Dictionary(pd)) = doc.get_object_mut(pid) {
        pd.set("CropBox", vec![50.0.into(), 40.0.into(), 350.0.into(), 440.0.into()]);
        pd.set("Annots", vec![stamp_id.into()]);
    }
    let mut orig_bytes = Vec::new();
    doc.save_to(&mut orig_bytes).unwrap();
    let imported = import_external_markups_from_doc(&doc, &BTreeSet::new());
    let payload = SavePayload {
        markups: imported.markups.clone(),
        imported_annot_nms: Some(imported.imported_nms.clone()),
        ..Default::default()
    };
    let tmp_save = std::env::temp_dir().join("fx_px_stamp_rotmat_save.pdf");
    let tmp_flat = std::env::temp_dir().join("fx_px_stamp_rotmat_flat.pdf");
    save_pdf(None, Some(orig_bytes.clone()), tmp_save.to_string_lossy().into(), payload.clone(), false).unwrap();
    save_pdf_flattened(None, Some(orig_bytes.clone()), tmp_flat.to_string_lossy().into(), payload, true).unwrap();
    let saved_bytes = std::fs::read(&tmp_save).unwrap();
    let flat_bytes = std::fs::read(&tmp_flat).unwrap();
    let _ = std::fs::remove_file(&tmp_save);
    let _ = std::fs::remove_file(&tmp_flat);

    let render_crop = |key: &str, bytes: Vec<u8>| -> Vec<u8> {
        crate::render::open_blocking(key.into(), bytes).unwrap();
        let px = crate::render::tile_blocking(key.into(), 0, 1.0, 0.0, 0.0, 300, 400, false).unwrap();
        let _ = crate::render::render_close(key.into());
        px
    };
    let orig_px = render_crop("rotmat-orig", orig_bytes);
    let saved_px = render_crop("rotmat-saved", saved_bytes);
    let flat_px = render_crop("rotmat-flat", flat_bytes);
    let non_white = |buf: &[u8]| buf.chunks_exact(4).filter(|p| p[0] < 250 || p[1] < 250 || p[2] < 250).count();
    assert!(non_white(&orig_px) > 2000, "rotated-matrix stamp did not render");
    let diff_count = |a: &[u8], b: &[u8]| -> usize {
        a.chunks_exact(4)
            .zip(b.chunks_exact(4))
            .filter(|(pa, pb)| pa[0].abs_diff(pb[0]).max(pa[1].abs_diff(pb[1])).max(pa[2].abs_diff(pb[2])) > 3)
            .count()
    };
    assert_eq!(diff_count(&orig_px, &saved_px), 0, "rotated-matrix stamp on non-zero CropBox diverged on save");
    assert_eq!(diff_count(&orig_px, &flat_px), 0, "rotated-matrix stamp on non-zero CropBox diverged on flatten");
}

#[test]
fn btx_hex_zlib_scale_resources_children_arc_and_stamp_rotation() {
    use base64::Engine;
    use crate::btx::parse_baseline_scale;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use std::io::Write;

    let zhex = |data: &[u8]| -> String {
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap().iter().map(|b| format!("{b:02x}")).collect()
    };

    // 1. BaselineScale parser edge cases (metric, imperial, ratio, invalid)
    let s_20 = parse_baseline_scale("1 mm = 20 mm").expect("1 mm = 20 mm");
    assert_eq!(s_20["label"], "1:20");
    assert!((s_20["pdfDistance"].as_f64().unwrap() - 72.0 / 25.4).abs() < 1e-6);
    assert!((s_20["realDistance"].as_f64().unwrap() - 20.0).abs() < 1e-6);
    assert_eq!(s_20["unit"], "mm");

    let s_100 = parse_baseline_scale("1 cm = 1 m").expect("1 cm = 1 m");
    assert_eq!(s_100["label"], "1:100");
    assert!((s_100["pdfDistance"].as_f64().unwrap() - 720.0 / 25.4).abs() < 1e-6);
    assert_eq!(s_100["unit"], "m");

    let s_arch = parse_baseline_scale("1/4\" = 1'-0\"").expect("architectural");
    assert!((s_arch["pdfDistance"].as_f64().unwrap() - 18.0).abs() < 1e-6);
    assert!((s_arch["realDistance"].as_f64().unwrap() - 1.0).abs() < 1e-6);
    assert_eq!(s_arch["unit"], "ft-in");

    let s_eng = parse_baseline_scale("1 in = 20 ft").expect("engineering");
    assert!((s_eng["pdfDistance"].as_f64().unwrap() - 72.0).abs() < 1e-6);
    assert!((s_eng["realDistance"].as_f64().unwrap() - 20.0).abs() < 1e-6);
    assert_eq!(s_eng["unit"], "ft");

    let s_ratio = parse_baseline_scale("1:50").expect("ratio");
    assert_eq!(s_ratio["label"], "1:50");
    assert!(parse_baseline_scale("").is_none());
    assert!(parse_baseline_scale("0 mm = 20 mm").is_none());

    // 2. Native <BluebeamRevuToolSet> with hex-zlib Title/Name/Type/Raw/Resources,
    //    <DoScale>true</DoScale>, <BaselineScale>1 mm = 20 mm</BaselineScale>,
    //    Item 0: grouped Door (rotated Polygon + rotated AnnotationArc + Line with X/Y offsets + TempGroupNesting name)
    //    Item 1: Stamp with /BBObjPtr_ AP Form + nested ExtGState + /Rotation 270 with unrotated Matrix + /OC(Section)
    //    Item 2: EllipseSketchToScale + PolyLineSketchToScale with /Cap true + FreeTextTypewriter with /DS & /RC
    let door_parent_raw = b"<</IT/RectangleSketchToScale/Rotation 270/Vertices[18.53151 18.53151 15.41341 18.53151 15.41341 -6.41341 18.53151 -6.41341]/IC[1 1 1]/FillOpacity 1/Subj(Rectangle Sketch to Scale)/TempGroupNesting[(900 Door)/AAAABBBBCCCCDDDD]/Subtype/Polygon/Rect[0 0 33.94492 12.1181]/C[0 0 0]/BS<</W 0.5/S/S>>>>";
    let door_arc_raw = b"<</Angle1 180/Angle2 -90/RD[0.05 0.05 0.05 0.05]/TempBBox[4.040484 -4.040509 45.94936 45.94943]/Rotation 270/Subj(Arc)/Subtype/Circle/Rect[0 0 49.98989 41.9089]/C[0 0 1]/BS<</W 0.25/S/S>>>>";
    let door_line_raw = b"<</L[4.75 4.75 4.75 25.60452]/Subj(Line)/Subtype/Line/Rect[0 0 9.5 30.35452]/C[1 0 0]/BS<</W 0.75/S/S>>>>";

    // Stamp Form XObject: horizontal bar (80x30) in BBox [100 200 180 230], unrotated Matrix [1 0 0 1 -100 -200],
    // while annotation has /Rotation 270 and portrait /Rect [0 0 30 80].
    let stamp_raw = b"<</IT/StampSnapshot/AP<</N/BBObjPtr_STAMPFORMIDAAAAA>>/Rotation 270/Subj(610UB125)/Subtype/Stamp/Rect[0 0 30 80]/Contents(610UB125)/F 4/C[1 0 0]/OC(Section)/DanglingRef/BBObjPtr_DOESNOTEXISTAAAA>>";
    let form_ops = b"q /GS1 gs 1 0 0 rg 100 200 80 30 re f Q\n";
    let mut form_res = format!(
        "<</Length {}/FormType 1/Subtype/Form/Type/XObject/Resources<</ExtGState<</GS1/BBObjPtr_EXTGSIDAAAAAAAAA>>>>/Matrix[1 0 0 1 -100 -200]/BBox[100 200 180 230]>>\nstream\n",
        form_ops.len()
    )
    .into_bytes();
    form_res.extend_from_slice(form_ops);
    form_res.extend_from_slice(b"\nendstream");
    let gs_res = b"<</Type/ExtGState/ca 1/CA 1>>";

    let beam_raw = b"<</Cap true/IT/PolyLineSketchToScale/Vertices[0 0 72 0]/Label(Beam B1)/Subj(Beam)/Subtype/PolyLine/Rect[0 0 72 10]/C[1 0 0]/BS<</W 1/S/D/D[8 4 4 4]>>>>";
    let bolt_raw = b"<</IT/EllipseSketchToScale/Vertices[10 0 20 10 10 20 0 10]/Subj(Bolt Hole)/Subtype/Polygon/Rect[0 0 20 20]/C[0 0 0]/BS<</W 0.5/S/S>>>>";
    let tw_raw = b"<</DA(0 0 0 rg /ArialBoldMT 10 Tf)/IT/FreeTextTypewriter/DS(font: bold Arial 10pt; text-align:center; color:#0000ff)/RC(<?xml version=\"1.0\"?><body><p>Grid Line A</p></body>)/Subj(Text Box)/Subtype/FreeText/Rect[0 0 80 16]/C[1 1 1]/BS<</W 0/S/S>>>>";

    let xml = format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<BluebeamRevuToolSet Version="1">
  <Title>{title}</Title>
  <DoScale>true</DoScale>
  <BaselineScale>1 mm = 20 mm</BaselineScale>
  <ToolChestItem>
    <Name>{rnd1}</Name>
    <Type>{t_area}</Type>
    <Raw>{door_p}</Raw>
    <X>-20.44498</X>
    <Y>-16.40445</Y>
    <Index>10</Index>
    <Mode>drawing</Mode>
    <Child>
      <Type>{t_arc}</Type>
      <Raw>{door_a}</Raw>
      <X>0.04998779</X>
      <Y>0.04998779</Y>
      <Index>11</Index>
    </Child>
    <Child>
      <Type>{t_line}</Type>
      <Raw>{door_l}</Raw>
      <X>-20.19501</X>
      <Y>4.700043</Y>
      <Index>12</Index>
    </Child>
  </ToolChestItem>
  <ToolChestItem>
    <Resources><ID>{res_form_id}</ID><Data>{res_form_data}</Data></Resources>
    <Resources><ID>{res_gs_id}</ID><Data>{res_gs_data}</Data></Resources>
    <Name>{rnd2}</Name>
    <Type>{t_stamp}</Type>
    <Raw>{stamp_r}</Raw>
    <X>0</X>
    <Y>0</Y>
    <Index>20</Index>
    <Mode>drawing</Mode>
  </ToolChestItem>
  <ToolChestItem>
    <Name>{rnd3}</Name>
    <Type>{t_perim}</Type>
    <Raw>{beam_r}</Raw>
    <X>0</X>
    <Y>0</Y>
    <Index>30</Index>
    <Mode>drawing</Mode>
  </ToolChestItem>
  <ToolChestItem>
    <Name>{rnd4}</Name>
    <Type>{t_area}</Type>
    <Raw>{bolt_r}</Raw>
    <X>0</X>
    <Y>0</Y>
    <Index>40</Index>
    <Mode>drawing</Mode>
  </ToolChestItem>
  <ToolChestItem>
    <Name>{rnd5}</Name>
    <Type>{t_ft}</Type>
    <Raw>{tw_r}</Raw>
    <X>0</X>
    <Y>0</Y>
    <Index>50</Index>
    <Mode>drawing</Mode>
  </ToolChestItem>
</BluebeamRevuToolSet>"#,
        title = zhex(b"Structural Details"),
        rnd1 = zhex(b"CADFRVBLZETQNAZP"),
        rnd2 = zhex(b"OAHWHGAMWKZOBPUU"),
        rnd3 = zhex(b"FLMLHIFHZSBDKWOE"),
        rnd4 = zhex(b"RAMUPKCWCLIVJVWX"),
        rnd5 = zhex(b"AAXKDMVBMUPQFAHZ"),
        t_area = zhex(b"Bluebeam.PDF.Annotations.AnnotationMeasureArea"),
        t_arc = zhex(b"Bluebeam.PDF.Annotations.AnnotationArc"),
        t_line = zhex(b"Bluebeam.PDF.Annotations.AnnotationLine"),
        t_stamp = zhex(b"Bluebeam.PDF.Annotations.AnnotationBRXStamp"),
        t_perim = zhex(b"Bluebeam.PDF.Annotations.AnnotationMeasurePerimeter"),
        t_ft = zhex(b"Bluebeam.PDF.Annotations.AnnotationFreeText"),
        door_p = zhex(door_parent_raw),
        door_a = zhex(door_arc_raw),
        door_l = zhex(door_line_raw),
        res_form_id = zhex(b"STAMPFORMIDAAAAA"),
        res_form_data = zhex(&form_res),
        res_gs_id = zhex(b"EXTGSIDAAAAAAAAA"),
        res_gs_data = zhex(gs_res),
        stamp_r = zhex(stamp_raw),
        beam_r = zhex(beam_raw),
        bolt_r = zhex(bolt_raw),
        tw_r = zhex(tw_raw),
    );

    let set = import_btx_bytes(xml.as_bytes(), "fallback").expect("import native external AEC BTX");
    assert_eq!(set["name"], "Structural Details");
    assert_eq!(set["scale"]["label"], "1:20");
    assert_eq!(set["scaleEnabled"], true);

    let tools = set["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 5);

    // Item 0: Grouped Door
    assert_eq!(tools[0]["name"], "900 Door", "TempGroupNesting name must beat random ID and generic Subj");
    let door_shapes = tools[0]["shapes"].as_array().unwrap();
    assert_eq!(door_shapes.len(), 3, "parent + 2 children must all be imported");
    assert_eq!(door_shapes[0]["type"], "polygon");
    assert_eq!(door_shapes[1]["type"], "polyline", "AnnotationArc becomes smooth polyline");
    assert_eq!(door_shapes[1]["points"].as_array().unwrap().len(), 17);
    assert_eq!(door_shapes[2]["type"], "line");
    // All 3 members share groupKey and preserve their distinct colors
    let gk = door_shapes[0]["groupKey"].as_str().unwrap();
    assert_eq!(door_shapes[1]["groupKey"].as_str(), Some(gk));
    assert_eq!(door_shapes[2]["groupKey"].as_str(), Some(gk));
    assert_eq!(door_shapes[1]["appearance"]["color"], "#0000ff");
    assert_eq!(door_shapes[2]["appearance"]["color"], "#ff0000");
    // Check geometric alignment: arc endpoint touches door leaf tip (within 0.2pt)
    let leaf_pts = door_shapes[0]["points"].as_array().unwrap();
    let arc_pts = door_shapes[1]["points"].as_array().unwrap();
    let line_pts = door_shapes[2]["points"].as_array().unwrap();
    let max_leaf_x = leaf_pts.iter().map(|p| p["x"].as_f64().unwrap()).fold(0.0_f64, f64::max);
    let arc_end_x = arc_pts.last().unwrap()["x"].as_f64().unwrap();
    assert!((max_leaf_x - arc_end_x).abs() < 0.2, "rotated arc tip ({arc_end_x}) must meet rotated door leaf ({max_leaf_x})");
    let line_x0 = line_pts[0]["x"].as_f64().unwrap();
    let arc_start_x = arc_pts[0]["x"].as_f64().unwrap();
    assert!((line_x0 - arc_start_x).abs() < 0.2, "jamb line ({line_x0}) must meet arc start ({arc_start_x})");

    // Item 1: Stamp with /BBObjPtr_ AP Form + /Rotation 270
    assert_eq!(tools[1]["name"], "610UB125");
    assert_eq!(tools[1]["type"], "stamp");
    assert_eq!(tools[1]["defaults"]["layer"], "Section", "/OC string must be imported as layer");
    let st_shape = &tools[1]["shapes"][0];
    assert!((st_shape["width"].as_f64().unwrap() - 30.0).abs() < 0.1);
    assert!((st_shape["height"].as_f64().unwrap() - 80.0).abs() < 0.1);
    let img_url = st_shape["imageData"].as_str().expect("stamp imageData");
    let pdf_b64 = img_url.strip_prefix("data:application/pdf;base64,").expect("pdf data url");
    let pdf_bytes = base64::engine::general_purpose::STANDARD.decode(pdf_b64).unwrap();
    crate::render::init(None);
    crate::render::open_blocking("btx-stamp-rot270".into(), pdf_bytes).unwrap();
    let px = crate::render::tile_blocking("btx-stamp-rot270".into(), 0, 1.0, 0.0, 0.0, 30, 80, false).unwrap();
    let _ = crate::render::render_close("btx-stamp-rot270".into());
    let red_px = px.chunks_exact(4).filter(|p| p[0] > 200 && p[1] < 50 && p[2] < 50).count();
    assert!(red_px > 2000, "rotated BTX stamp must fill portrait 30x80 rect (got {red_px} red px)");

    // Item 2: PolyLineSketchToScale with /Cap true -> measure-polylength
    assert_eq!(tools[2]["name"], "Beam B1");
    assert_eq!(tools[2]["type"], "measure-polylength");
    assert_eq!(tools[2]["defaults"]["lineStyle"], "dashdot");

    // Item 3: EllipseSketchToScale -> ellipse
    assert_eq!(tools[3]["name"], "Bolt Hole");
    assert_eq!(tools[3]["type"], "ellipse");

    // Item 4: FreeTextTypewriter (lowercase 'w') with /DS bold/center/blue + /RC text
    assert_eq!(tools[4]["name"], "Grid Line A");
    assert_eq!(tools[4]["type"], "textbox");
    assert_eq!(tools[4]["defaults"]["bold"], true);
    assert_eq!(tools[4]["defaults"]["textAlign"], "center");
    assert_eq!(tools[4]["defaults"]["textColor"], "#0000ff");
    assert_eq!(tools[4]["defaults"]["calloutBoxed"], false);

    // 3. Round-trip through serialize_btx_xml preserves scale, scaleEnabled=false, shapes, and stamps
    let mut set_off = set.clone();
    set_off["scaleEnabled"] = serde_json::json!(false);
    let exported = serialize_btx_xml(&set_off);
    assert!(exported.contains("<DoScale>false</DoScale>"));
    assert!(exported.contains("<BaselineScale>1 mm = 20 mm</BaselineScale>"));
    assert!(exported.contains("<FoenixScale>"));
    let reimported = import_btx_bytes(exported.as_bytes(), "rt").expect("re-import exported btx");
    assert_eq!(reimported["name"], "Structural Details");
    assert_eq!(reimported["scale"]["label"], "1:20");
    assert_eq!(reimported["scaleEnabled"], false);
    assert_eq!(reimported["tools"].as_array().unwrap().len(), 5);
    assert_eq!(reimported["tools"][0]["shapes"].as_array().unwrap().len(), 3);
    assert_eq!(reimported["tools"][1]["shapes"][0]["imageData"], tools[1]["shapes"][0]["imageData"]);
}

#[test]
fn regression_btx_empty_c_callout_leaders_cr_newlines_hatches_bm_unique_ids_and_footer_scale() {
    use crate::btx::{import_btx_bytes, serialize_btx_xml};

    let zhex = |data: &[u8]| -> String {
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use std::io::Write;
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap().iter().map(|b| format!("{b:02X}")).collect()
    };

    // 1. Borderless callout with /BS /W 0, /C [], /LES 0.25, /LEIC [0.502 0 1], and UTF-16BE CR newline
    let callout_raw = b"<< /Subtype /FreeText /IT /FreeTextCallout \
        /Rect [0 0 180 50] /RD [50 5 5 20] /CL [5 40 30 12 50 12] \
        /C [] /BS << /W 0 /S /S >> /LE /ClosedArrow /LES 0.25 /LEIC [0.5019608 0 1] \
        /DA (0 0 0 rg /ArialNarrow 6 Tf) \
        /Contents <FEFF004C0049004E00450031000D004C0049004E00450032> \
        /Subj (Foundation Callout) >>";

    // 2. Borderless FreeText with /C [] and /BS /W 0.5 + blue /DS color (must NOT turn red!)
    let textbox_raw = b"<< /Subtype /FreeText /Rect [0 0 30 24] /C [] /BS << /W 0.5 /S /S >> \
        /DA (1 0 0 rg /Helv 12 Tf) /DS (font: Helvetica 12pt; color:#0F52BA) \
        /Contents (Check) /Subj (Blue Check) >>";

    // 3. Gravel & Weave hatched polygons + /BM /Multiply + properties mode keeping shapes
    let gravel_raw = b"<< /Subtype /Polygon /Vertices [0 0 40 0 40 20 0 20] /Rect [0 0 40 20] \
        /C [0 0 0] /BS << /W 0.5 /S /S >> /PatternName (Gravel) /PatternColor [0.5 0.5 0.5] \
        /BM /Multiply /Subj (Gravel Fill) >>";

    let weave_raw = b"<< /Subtype /Polygon /Vertices [0 0 40 0 40 20 0 20] /Rect [0 0 40 20] \
        /C [0 0 0] /BS << /W 0.5 /S /S >> /PatternName (Weave) /PatternColor [0.5 0.5 0.5] \
        /Subj (Weave Fill) >>";

    // Footer <DoScale>/<BaselineScale> AFTER </ToolChestItem> + self-closing <Child />
    let xml_a = format!(
        r#"<?xml version="1.0" encoding="utf-8"?>
<BluebeamRevuToolSet Version="1">
  <Title>{title}</Title>
  <ToolChestItem>
    <Name>{n0}</Name>
    <Mode>properties</Mode>
    <Raw>{r0}</Raw>
    <Child />
  </ToolChestItem>
  <ToolChestItem>
    <Name>{n1}</Name>
    <Mode>drawing</Mode>
    <Raw>{r1}</Raw>
  </ToolChestItem>
  <ToolChestItem>
    <Name>{n2}</Name>
    <Mode>properties</Mode>
    <Raw>{r2}</Raw>
  </ToolChestItem>
  <ToolChestItem>
    <Name>{n3}</Name>
    <Mode>drawing</Mode>
    <Raw>{r3}</Raw>
  </ToolChestItem>
  <DoScale>true</DoScale>
  <BaselineScale>{bs}</BaselineScale>
</BluebeamRevuToolSet>"#,
        title = zhex(b"Foundations A"),
        n0 = zhex(b"AAAAAAAAAAAAAAAA"),
        n1 = zhex(b"BBBBBBBBBBBBBBBB"),
        n2 = zhex(b"CCCCCCCCCCCCCCCC"),
        n3 = zhex(b"DDDDDDDDDDDDDDDD"),
        r0 = zhex(callout_raw),
        r1 = zhex(textbox_raw),
        r2 = zhex(gravel_raw),
        r3 = zhex(weave_raw),
        bs = zhex(b"1 in = 10 yd"),
    );

    let set_a = import_btx_bytes(xml_a.as_bytes(), "fallback").expect("import set A");
    assert_eq!(set_a["scale"]["unit"], "yd", "footer BaselineScale with yd must parse");
    assert_eq!(set_a["scaleEnabled"], true);

    let tools_a = set_a["tools"].as_array().unwrap();
    assert_eq!(tools_a.len(), 4);

    // Tool 0: borderless callout in properties mode
    let t0 = &tools_a[0];
    assert_eq!(t0["mode"], "properties");
    assert_eq!(t0["defaults"]["calloutBoxed"], false);
    assert!((t0["defaults"]["leaderWidth"].as_f64().unwrap() - 0.25).abs() < 1e-6);
    assert_eq!(t0["defaults"]["color"], "#8000ff", "empty /C [] callout must use /LEIC color, not red");
    assert_eq!(t0["defaults"]["endingFill"], "#8000ff", "/LEIC must populate endingFill");
    assert_eq!(t0["defaults"]["fontFamily"], "Arial Narrow", "/ArialNarrow in /DA must map to Arial Narrow");
    assert_eq!(t0["defaults"]["text"], "LINE1\nLINE2", "UTF-16BE CR must normalize to LF");
    assert!(
        t0["shapes"].as_array().map(|a| a.len()).unwrap_or(0) == 1,
        "properties-mode tool must keep captured shapes for mode switching"
    );

    // Tool 1: borderless textbox with /C [] and /W 0.5
    let t1 = &tools_a[1];
    assert_eq!(t1["defaults"]["calloutBoxed"], false);
    assert_eq!(t1["defaults"]["lineWidth"], 0.0);
    assert_eq!(t1["defaults"]["color"], "#0f52ba", "empty /C [] textbox must use /DS textColor, not red");

    // Tool 2: Gravel hatch + /BM /Multiply + properties mode keeps shape
    let t2 = &tools_a[2];
    let gravel_lines = t2["defaults"]["hatch"]["lines"].as_array().unwrap();
    assert_eq!(gravel_lines.len(), 3, "Gravel must map to 3-family PAT hatch, not 1-line 45deg fallback");
    assert_eq!(t2["shapes"][0]["blendMode"], "multiply", "/BM /Multiply must be preserved");

    // Tool 3: Weave hatch
    let weave_lines = tools_a[3]["defaults"]["hatch"]["lines"].as_array().unwrap();
    assert_eq!(weave_lines.len(), 4, "Weave must map to 4-family woven PAT hatch");

    // Unique per-set tool IDs across different BTX files
    let xml_b = xml_a.replace(&zhex(b"Foundations A"), &zhex(b"Foundations B"));
    let set_b = import_btx_bytes(xml_b.as_bytes(), "fallback").expect("import set B");
    assert_ne!(set_a["id"], set_b["id"]);
    assert_ne!(set_a["tools"][0]["id"], set_b["tools"][0]["id"]);

    // Round-trip yard scale via serialize_btx_xml
    let exported = serialize_btx_xml(&set_a);
    assert!(exported.contains("<BaselineScale>1 in = 10 yd</BaselineScale>"));
}

#[test]
fn forms_da_parsing_unmodified_preservation_multiline_wrap_and_pdfium_ffl_render() {
    use crate::forms::parse_da_font_size;
    use crate::render;

    // 1. Real PDF /DA font-size parsing (including auto-fit 0 Tf)
    assert_eq!(parse_da_font_size("0 g /Helv 10 Tf"), Some(10.0));
    assert_eq!(parse_da_font_size("/Calibri 8.5 Tf 0 g"), Some(8.5));
    assert_eq!(parse_da_font_size("/Helv 0 Tf 0 g "), Some(0.0));
    assert_eq!(parse_da_font_size("0 0 0 rg"), None);

    // 2. Build a PDF with /NeedAppearances true, a single-line widget with /DA 8.5 Tf & /Q 2,
    //    and a multiline widget — matching real Adobe/Word PS4 forms.
    let raw = blank_pdf(400.0, 300.0, 1);
    let mut doc = load_pdf_mem(&raw).unwrap();
    let pid = *doc.get_pages().get(&1).unwrap();

    let helv_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
    });
    let sentinel_ap_bytes = b"/Tx BMC q 1 1 198 18 re W n BT 0 g 2 5 Td /Helv 8.5 Tf (HELLO FORM) Tj ET Q EMC".to_vec();
    let ap1_id = doc.add_object(Object::Stream(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "BBox" => vec![0.into(), 0.into(), 200.into(), 20.into()],
            "Resources" => dictionary! { "Font" => dictionary! { "Helv" => helv_id } },
        },
        sentinel_ap_bytes.clone(),
    )));
    let w1_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Widget",
        "FT" => "Tx",
        "T" => Object::String(b"Clause".to_vec(), StringFormat::Literal),
        "V" => Object::String(b"HELLO FORM".to_vec(), StringFormat::Literal),
        "DA" => Object::String(b"0 g /Helv 8.5 Tf".to_vec(), StringFormat::Literal),
        "Q" => 2,
        "F" => 4,
        "Rect" => vec![40.0.into(), 220.0.into(), 240.0.into(), 240.0.into()],
        "P" => pid,
        "AP" => dictionary! { "N" => ap1_id },
    });
    let w2_id = doc.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Widget",
        "FT" => "Tx",
        "Ff" => 4096i64,
        "T" => Object::String(b"Schedule".to_vec(), StringFormat::Literal),
        "V" => Object::String(b"Initial note".to_vec(), StringFormat::Literal),
        "DA" => Object::String(b"0 g /Helv 9.5 Tf".to_vec(), StringFormat::Literal),
        "F" => 4,
        "Rect" => vec![40.0.into(), 60.0.into(), 200.0.into(), 180.0.into()],
        "P" => pid,
    });
    doc.get_dictionary_mut(pid)
        .unwrap()
        .set("Annots", vec![w1_id.into(), w2_id.into()]);
    let acro_id = doc.add_object(dictionary! {
        "Fields" => vec![w1_id.into(), w2_id.into()],
        "NeedAppearances" => true,
        "DR" => dictionary! { "Font" => dictionary! { "Helv" => helv_id } },
    });
    let root_id = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
    doc.get_dictionary_mut(root_id).unwrap().set("AcroForm", acro_id);

    let mut pdf_bytes = Vec::new();
    doc.save_to(&mut pdf_bytes).unwrap();

    // 3. Verify PDFium renders /NeedAppearances form fields (both full page & cropped tile!)
    render::init(None);
    let key = "test_need_appearances_form".to_string();
    render::open_blocking(key.clone(), pdf_bytes.clone()).expect("open pdf");

    // Widget 1 rect in PDF [40, 220, 240, 240] on 400x300 => view y = 60..80, x = 40..240.
    // At scale=2.0, view box is x=80..480, y=120..160. Render a cropped tile around it.
    let tile = render::tile_blocking(key.clone(), 0, 2.0, 60.0, 100.0, 440, 80, false).expect("tile render");
    let dark_px = tile
        .chunks_exact(4)
        .filter(|px| px[0] < 120 && px[1] < 120 && px[2] < 120)
        .count();
    render::close_blocking(key);
    assert!(
        dark_px > 50,
        "FPDF_FFLDraw must render /NeedAppearances widget text onto cropped tile (got {dark_px} dark px)"
    );

    // 4. Verify extract_form_fields parses real /DA font size & /Q alignment
    let mut doc2 = load_pdf_mem(&pdf_bytes).unwrap();
    let mut fields = extract_form_fields(&doc2);
    let f1 = fields.iter().find(|f| f.name == "Clause").unwrap();
    assert_eq!(f1.font_size, Some(8.5));
    assert_eq!(f1.text_align.as_deref(), Some("right"));

    // 5. Modify ONLY widget 2 with a long paragraph and save:
    //    - widget 1's untouched sentinel /AP must remain completely preserved
    //    - widget 2's new /AP must word-wrap across multiple Tj lines
    let f2 = fields.iter_mut().find(|f| f.name == "Schedule").unwrap();
    f2.value = "Scope Limitation: This Producer Statement covers Lot 1 concrete driveway slabs over stormwater soakpits only and excludes Lots 2 to 4.".into();
    f2.modified = Some(true);
    apply_form_fields_to_doc(&mut doc2, &fields).expect("apply forms");

    let ap1_after = doc2
        .get_dictionary(w1_id)
        .unwrap()
        .get(b"AP")
        .unwrap()
        .as_dict()
        .unwrap()
        .get(b"N")
        .unwrap()
        .as_reference()
        .unwrap();
    let ap1_stream = doc2.get_object(ap1_after).unwrap().as_stream().unwrap();
    assert_eq!(
        ap1_stream.content, sentinel_ap_bytes,
        "unmodified widget /AP must be preserved verbatim on save"
    );

    let ap2_ref = doc2
        .get_dictionary(w2_id)
        .unwrap()
        .get(b"AP")
        .unwrap()
        .as_dict()
        .unwrap()
        .get(b"N")
        .unwrap()
        .as_reference()
        .unwrap();
    let ap2_text = String::from_utf8_lossy(&doc2.get_object(ap2_ref).unwrap().as_stream().unwrap().content).into_owned();
    let tj_count = ap2_text.matches(" Tj").count();
    assert!(
        tj_count >= 3,
        "multiline widget /AP must word-wrap long paragraph into >=3 Tj lines (got {tj_count}): {ap2_text}"
    );
}
