//! PDF Security (Password Encryption / Decryption / Permissions via lopdf) and
//! Digital Signatures (Inspect `/Sig` fields, Sign & Seal with visual appearance
//! + pure-Rust ISO 32000 PKCS#7 `/adbe.pkcs7.detached` `/ByteRange` signing & verification).

use crate::annotate::{add_image_xobject, pdf_date, to_pdf, FontSet, Painter};
use crate::import_annots::decode_pdf_string;
use crate::model::{pdf_text, Pt, RectBox};
use crate::pdf::{doc_to_bytes, load_input, load_pdf_mem, page_box, page_rotation, with_dict};
use base64::Engine;
use lopdf::encryption::{EncryptionState, EncryptionVersion, Permissions};
use lopdf::{dictionary, Document, Object, Stream};
use rsa::pkcs1::DecodeRsaPrivateKey;
use rsa::pkcs1v15::{Signature as RsaSignature, SigningKey, VerifyingKey};
use rsa::pkcs8::{DecodePrivateKey, DecodePublicKey, EncodePublicKey};
use rsa::signature::{SignatureEncoding, Signer, Verifier};
use rsa::{RsaPrivateKey, RsaPublicKey};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha384, Sha512};
use tauri::ipc::Response;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityInfo {
    pub encrypted: bool,
    pub requires_user_password: bool,
    pub can_print: bool,
    pub can_modify: bool,
    pub can_copy: bool,
    pub can_annotate: bool,
    pub can_fill_forms: bool,
    pub encryption_version: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptRequest {
    pub user_password: String,
    pub owner_password: String,
    #[serde(default = "default_true")]
    pub allow_print: bool,
    #[serde(default = "default_true")]
    pub allow_modify: bool,
    #[serde(default = "default_true")]
    pub allow_copy: bool,
    #[serde(default = "default_true")]
    pub allow_annotate: bool,
    #[serde(default = "default_true")]
    pub allow_fill_forms: bool,
}

fn default_true() -> bool {
    true
}

pub fn inspect_security_bytes(data: &[u8]) -> Result<SecurityInfo, String> {
    let doc = Document::load_mem(data).map_err(|e| format!("parse pdf: {e}"))?;
    if !doc.is_encrypted() {
        return Ok(SecurityInfo {
            encrypted: false,
            requires_user_password: false,
            can_print: true,
            can_modify: true,
            can_copy: true,
            can_annotate: true,
            can_fill_forms: true,
            encryption_version: 0,
        });
    }
    let enc = doc.get_encrypted().map_err(|e| format!("read /Encrypt: {e}"))?;
    let v = enc.get(b"V").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0);
    let p_bits = enc.get(b"P").ok().and_then(|o| o.as_i64().ok()).unwrap_or(-1) as u64;
    let empty_ok = doc.authenticate_password("").is_ok();
    Ok(SecurityInfo {
        encrypted: true,
        requires_user_password: !empty_ok,
        can_print: (p_bits & Permissions::PRINTABLE.bits()) != 0,
        can_modify: (p_bits & Permissions::MODIFIABLE.bits()) != 0,
        can_copy: (p_bits & Permissions::COPYABLE.bits()) != 0,
        can_annotate: (p_bits & Permissions::ANNOTABLE.bits()) != 0,
        can_fill_forms: (p_bits & Permissions::FILLABLE.bits()) != 0,
        encryption_version: v,
    })
}

pub fn unlock_pdf_bytes(data: &[u8], password: &str) -> Result<Vec<u8>, String> {
    let mut doc = Document::load_mem(data).map_err(|e| format!("parse pdf: {e}"))?;
    if !doc.is_encrypted() {
        return Ok(data.to_vec());
    }
    doc.decrypt(password)
        .map_err(|e| format!("incorrect password or unsupported encryption: {e}"))?;
    doc_to_bytes(&mut doc)
}

pub fn encrypt_pdf_bytes(data: &[u8], req: &EncryptRequest) -> Result<Vec<u8>, String> {
    let mut doc = load_pdf_mem(data).map_err(|e| format!("parse pdf: {e}"))?;
    if doc.is_encrypted() {
        return Err("document is already encrypted; unlock or remove security first".into());
    }
    // Ensure a trailer /ID exists (required by ISO 32000 standard encryption)
    if !doc.trailer.has(b"ID") {
        let seed = format!(
            "fxpdf-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let id_bytes = seed.as_bytes()[..seed.len().min(16)].to_vec();
        doc.trailer.set(
            "ID",
            vec![
                Object::String(id_bytes.clone(), lopdf::StringFormat::Hexadecimal),
                Object::String(id_bytes, lopdf::StringFormat::Hexadecimal),
            ],
        );
    }

    let mut perms = Permissions::COPYABLE_FOR_ACCESSIBILITY;
    if req.allow_print {
        perms |= Permissions::PRINTABLE | Permissions::PRINTABLE_IN_HIGH_QUALITY;
    }
    if req.allow_modify {
        perms |= Permissions::MODIFIABLE | Permissions::ASSEMBLABLE;
    }
    if req.allow_copy {
        perms |= Permissions::COPYABLE;
    }
    if req.allow_annotate {
        perms |= Permissions::ANNOTABLE;
    }
    if req.allow_fill_forms {
        perms |= Permissions::FILLABLE;
    }

    let owner = if req.owner_password.is_empty() {
        req.user_password.as_str()
    } else {
        req.owner_password.as_str()
    };

    // Use Standard V2 (128-bit RC4, universally supported by external PDF viewers, Preview, external AEC, PDFium, pdf.js)
    let version = EncryptionVersion::V2 {
        document: &doc,
        owner_password: owner,
        user_password: &req.user_password,
        key_length: 128,
        permissions: perms,
    };
    let state = EncryptionState::try_from(version).map_err(|e| format!("init encryption: {e}"))?;
    doc.encrypt(&state).map_err(|e| format!("encrypt pdf: {e}"))?;
    doc_to_bytes(&mut doc)
}

#[tauri::command]
pub async fn check_pdf_security(path: Option<String>, bytes: Option<Vec<u8>>) -> Result<SecurityInfo, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &path)?;
        inspect_security_bytes(&data)
    })
    .await
}

#[tauri::command]
pub async fn unlock_pdf(path: Option<String>, bytes: Option<Vec<u8>>, password: String) -> Result<Response, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &path)?;
        Ok(Response::new(unlock_pdf_bytes(&data, &password)?))
    })
    .await
}

#[tauri::command]
pub async fn encrypt_pdf(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    req: EncryptRequest,
    output_path: Option<String>,
) -> Result<Response, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        let encrypted = encrypt_pdf_bytes(&data, &req)?;
        if let Some(p) = output_path {
            std::fs::write(&p, &encrypted).map_err(|e| format!("write {p}: {e}"))?;
        }
        Ok(Response::new(encrypted))
    })
    .await
}

// ---------------- Digital Signatures (ISO 32000 /Sig + PKCS#7 via OpenSSL) ----------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureInfo {
    pub field_name: String,
    pub page: u32,
    pub signer_name: String,
    pub reason: String,
    pub location: String,
    pub signing_time: String,
    pub sub_filter: String,
    pub has_byte_range: bool,
    pub valid_crypto: Option<bool>,
    pub verify_detail: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignRequest {
    pub page: u32, // 0-based
    pub rect: RectBox,
    pub signer_name: String,
    pub reason: String,
    pub location: String,
    /// Optional PNG/JPEG data URL of a handwritten signature or PE seal image.
    pub appearance_image: Option<String>,
    /// Optional path to a `.p12`/`.pfx` or PEM certificate file for PKCS#7 cryptographic signing.
    pub cert_path: Option<String>,
    /// Optional path to a PEM private key (if `cert_path` is PEM rather than `.p12`).
    pub key_path: Option<String>,
    /// Password for `.p12` / encrypted key.
    pub cert_password: Option<String>,
    /// If true and no cert_path is supplied, generate an ephemeral self-signed X.509 cert via openssl.
    #[serde(default)]
    pub self_signed: bool,
}

/// Inspect existing `/Sig` annotations/fields in a PDF and verify PKCS#7 ByteRange if possible.
pub fn inspect_signatures_bytes(data: &[u8]) -> Result<Vec<SignatureInfo>, String> {
    let doc = load_pdf_mem(data).map_err(|e| format!("parse pdf: {e}"))?;
    let pages = doc.get_pages();
    let mut out = Vec::new();

    for (&page_no1, &page_id) in &pages {
        let annots_obj = match doc.get_dictionary(page_id).ok().and_then(|d| d.get(b"Annots").ok()) {
            Some(Object::Reference(id)) => doc.get_object(*id).ok(),
            Some(other) => Some(other),
            None => None,
        };
        let Some(Object::Array(annots)) = annots_obj else { continue };
        for item in annots {
            let Object::Reference(oid) = item else { continue };
            let Ok(d) = doc.get_dictionary(*oid) else { continue };
            let parent_dict = d
                .get(b"Parent")
                .ok()
                .and_then(|o| o.as_reference().ok())
                .and_then(|pid| doc.get_dictionary(pid).ok());
            let ft = d
                .get(b"FT")
                .ok()
                .or_else(|| parent_dict.and_then(|pd| pd.get(b"FT").ok()))
                .and_then(|o| o.as_name().ok());
            if ft != Some(b"Sig".as_slice()) {
                continue;
            }
            let field_name = d
                .get(b"T")
                .ok()
                .or_else(|| parent_dict.and_then(|pd| pd.get(b"T").ok()))
                .and_then(|o| match o {
                    Object::String(b, _) => Some(decode_pdf_string(b)),
                    _ => None,
                })
                .unwrap_or_else(|| format!("Signature_{}", oid.0));

            let sig_dict = d
                .get(b"V")
                .ok()
                .or_else(|| parent_dict.and_then(|pd| pd.get(b"V").ok()))
                .and_then(|o| match o {
                    Object::Reference(r) => doc.get_dictionary(*r).ok(),
                    Object::Dictionary(dd) => Some(dd),
                    _ => None,
                });

            if let Some(sd) = sig_dict {
                let get_s = |k: &[u8]| {
                    sd.get(k)
                        .ok()
                        .and_then(|o| match o {
                            Object::String(b, _) => Some(decode_pdf_string(b)),
                            Object::Name(n) => Some(String::from_utf8_lossy(n).into_owned()),
                            _ => None,
                        })
                        .unwrap_or_default()
                };
                let br = sd
                    .get(b"ByteRange")
                    .ok()
                    .and_then(|o| o.as_array().ok())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_i64().ok().map(|v| v as usize))
                            .collect::<Vec<_>>()
                    });
                let contents = sd.get(b"Contents").ok().and_then(|o| match o {
                    Object::String(b, _) => Some(b.clone()),
                    _ => None,
                });

                let (valid_crypto, verify_detail) = match (&br, &contents) {
                    (Some(r), Some(sig_der)) if r.len() == 4 && !sig_der.is_empty() => {
                        verify_pkcs7_byterange(data, r, sig_der)
                    }
                    _ => (None, "Visual / unsigned signature field".into()),
                };

                out.push(SignatureInfo {
                    field_name,
                    page: page_no1 - 1,
                    signer_name: get_s(b"Name"),
                    reason: get_s(b"Reason"),
                    location: get_s(b"Location"),
                    signing_time: get_s(b"M"),
                    sub_filter: get_s(b"SubFilter"),
                    has_byte_range: br.is_some(),
                    valid_crypto,
                    verify_detail,
                });
            } else {
                out.push(SignatureInfo {
                    field_name,
                    page: page_no1 - 1,
                    signer_name: String::new(),
                    reason: String::new(),
                    location: String::new(),
                    signing_time: String::new(),
                    sub_filter: String::new(),
                    has_byte_range: false,
                    valid_crypto: None,
                    verify_detail: "Unsigned signature field".into(),
                });
            }
        }
    }
    Ok(out)
}

// ---------------- Pure-Rust ASN.1 DER + X.509v3 + CMS PKCS#7 Engine ----------------

const OID_DATA: &[u32] = &[1, 2, 840, 113549, 1, 7, 1];
const OID_SIGNED_DATA: &[u32] = &[1, 2, 840, 113549, 1, 7, 2];
const OID_RSA_ENCRYPTION: &[u32] = &[1, 2, 840, 113549, 1, 1, 1];
const OID_SHA256_WITH_RSA: &[u32] = &[1, 2, 840, 113549, 1, 1, 11];
const OID_CONTENT_TYPE: &[u32] = &[1, 2, 840, 113549, 1, 9, 3];
const OID_MESSAGE_DIGEST: &[u32] = &[1, 2, 840, 113549, 1, 9, 4];
const OID_SIGNING_TIME: &[u32] = &[1, 2, 840, 113549, 1, 9, 5];
const OID_SHA1: &[u32] = &[1, 3, 14, 3, 2, 26];
const OID_SHA256: &[u32] = &[2, 16, 840, 1, 101, 3, 4, 2, 1];
const OID_SHA384: &[u32] = &[2, 16, 840, 1, 101, 3, 4, 2, 2];
const OID_SHA512: &[u32] = &[2, 16, 840, 1, 101, 3, 4, 2, 3];
const OID_COMMON_NAME: &[u32] = &[2, 5, 4, 3];
const OID_KEY_USAGE: &[u32] = &[2, 5, 29, 15];
const OID_BASIC_CONSTRAINTS: &[u32] = &[2, 5, 29, 19];
const OID_SUBJECT_KEY_ID: &[u32] = &[2, 5, 29, 14];

fn der_tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len() + 6);
    out.push(tag);
    let len = body.len();
    if len < 0x80 {
        out.push(len as u8);
    } else if len <= 0xFF {
        out.push(0x81);
        out.push(len as u8);
    } else if len <= 0xFFFF {
        out.push(0x82);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else if len <= 0xFF_FFFF {
        out.push(0x83);
        out.push((len >> 16) as u8);
        out.push((len >> 8) as u8);
        out.push(len as u8);
    } else {
        out.push(0x84);
        out.extend_from_slice(&(len as u32).to_be_bytes());
    }
    out.extend_from_slice(body);
    out
}

fn der_concat(parts: &[Vec<u8>]) -> Vec<u8> {
    let mut body = Vec::with_capacity(parts.iter().map(|p| p.len()).sum());
    for p in parts {
        body.extend_from_slice(p);
    }
    body
}

fn der_seq(parts: &[Vec<u8>]) -> Vec<u8> {
    der_tlv(0x30, &der_concat(parts))
}

fn der_set_of(mut parts: Vec<Vec<u8>>) -> Vec<u8> {
    // X.690 §11.6: SET OF elements MUST be sorted in ascending lexicographic DER order.
    parts.sort();
    der_tlv(0x31, &der_concat(&parts))
}

fn der_ctx_explicit(n: u8, inner: &[u8]) -> Vec<u8> {
    der_tlv(0xA0 | n, inner)
}

fn der_null() -> Vec<u8> {
    vec![0x05, 0x00]
}

fn der_integer_bytes(raw: &[u8]) -> Vec<u8> {
    let mut slice = raw;
    while slice.len() > 1 && slice[0] == 0 {
        slice = &slice[1..];
    }
    let mut body = Vec::with_capacity(slice.len() + 1);
    if slice.is_empty() {
        body.push(0);
    } else {
        if slice[0] & 0x80 != 0 {
            body.push(0);
        }
        body.extend_from_slice(slice);
    }
    der_tlv(0x02, &body)
}

fn der_integer_u64(v: u64) -> Vec<u8> {
    der_integer_bytes(&v.to_be_bytes())
}

fn der_octet_string(data: &[u8]) -> Vec<u8> {
    der_tlv(0x04, data)
}

fn der_bit_string(data: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(data.len() + 1);
    body.push(0x00); // 0 unused bits
    body.extend_from_slice(data);
    der_tlv(0x03, &body)
}

fn der_utf8_string(s: &str) -> Vec<u8> {
    der_tlv(0x0C, s.as_bytes())
}

fn der_oid(arcs: &[u32]) -> Vec<u8> {
    let mut body = Vec::with_capacity(arcs.len() * 2);
    if arcs.len() >= 2 {
        body.push((arcs[0] * 40 + arcs[1]) as u8);
        for &arc in &arcs[2..] {
            if arc < 0x80 {
                body.push(arc as u8);
            } else {
                let mut tmp = [0u8; 5];
                let mut n = 0usize;
                let mut v = arc;
                tmp[n] = (v & 0x7F) as u8;
                n += 1;
                v >>= 7;
                while v > 0 {
                    tmp[n] = ((v & 0x7F) as u8) | 0x80;
                    n += 1;
                    v >>= 7;
                }
                for i in (0..n).rev() {
                    body.push(tmp[i]);
                }
            }
        }
    }
    der_tlv(0x06, &body)
}

fn der_alg_id(oid: &[u32]) -> Vec<u8> {
    der_seq(&[der_oid(oid), der_null()])
}

/// Convert Unix timestamp (seconds) into UTC calendar `(year, month, day, hour, min, sec)`.
fn unix_to_utc(secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400) as u32;
    let h = rem / 3600;
    let m = (rem % 3600) / 60;
    let s = rem % 60;
    // Howard Hinnant civil_from_days algorithm (exact for all proleptic Gregorian dates)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let mo = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + if mo <= 2 { 1 } else { 0 };
    (year, mo, d, h, m, s)
}

fn der_utc_time(unix_secs: i64) -> Vec<u8> {
    let (y, mo, d, h, m, s) = unix_to_utc(unix_secs);
    if (1950..2050).contains(&y) {
        let s_str = format!("{:02}{:02}{:02}{:02}{:02}{:02}Z", y % 100, mo, d, h, m, s);
        der_tlv(0x17, s_str.as_bytes())
    } else {
        let s_str = format!("{:04}{:02}{:02}{:02}{:02}{:02}Z", y, mo, d, h, m, s);
        der_tlv(0x18, s_str.as_bytes())
    }
}

#[derive(Clone, Copy)]
struct DerNode<'a> {
    tag: u8,
    raw: &'a [u8],
    body: &'a [u8],
}

fn parse_der_one(input: &[u8]) -> Option<(DerNode<'_>, &[u8])> {
    if input.len() < 2 {
        return None;
    }
    let tag = input[0];
    let len_byte = input[1];
    let (hdr_len, body_len) = if len_byte < 0x80 {
        (2usize, len_byte as usize)
    } else if len_byte == 0x80 {
        // Indefinite length (BER): find matching 0x00 0x00 terminator by parsing children.
        let mut pos = 2usize;
        while pos + 2 <= input.len() {
            if input[pos] == 0x00 && input[pos + 1] == 0x00 {
                let raw = &input[..pos + 2];
                let body = &input[2..pos];
                return Some((DerNode { tag, raw, body }, &input[pos + 2..]));
            }
            let (child, _) = parse_der_one(&input[pos..])?;
            pos += child.raw.len();
        }
        return None;
    } else {
        let n = (len_byte & 0x7F) as usize;
        if n == 0 || n > 4 || input.len() < 2 + n {
            return None;
        }
        let mut l = 0usize;
        for &b in &input[2..2 + n] {
            l = (l << 8) | (b as usize);
        }
        (2 + n, l)
    };
    let end = hdr_len.checked_add(body_len)?;
    if end > input.len() {
        return None;
    }
    Some((
        DerNode {
            tag,
            raw: &input[..end],
            body: &input[hdr_len..end],
        },
        &input[end..],
    ))
}

fn parse_der_children(mut body: &[u8]) -> Option<Vec<DerNode<'_>>> {
    let mut out = Vec::new();
    while !body.is_empty() {
        let (node, rest) = parse_der_one(body)?;
        out.push(node);
        body = rest;
    }
    Some(out)
}

fn parse_der_oid(body: &[u8]) -> Option<Vec<u32>> {
    if body.is_empty() {
        return None;
    }
    let mut out = vec![(body[0] / 40) as u32, (body[0] % 40) as u32];
    let mut i = 1usize;
    while i < body.len() {
        let mut v = 0u32;
        loop {
            let b = *body.get(i)?;
            i += 1;
            v = v.checked_shl(7)?.checked_add((b & 0x7F) as u32)?;
            if b & 0x80 == 0 {
                break;
            }
        }
        out.push(v);
    }
    Some(out)
}

struct ParsedCert<'a> {
    issuer_raw: &'a [u8],
    serial_raw: &'a [u8],
    spki_raw: &'a [u8],
    ski: Option<&'a [u8]>,
}

fn parse_x509_cert(cert_der: &[u8]) -> Option<ParsedCert<'_>> {
    let (cert_node, _) = parse_der_one(cert_der)?;
    if cert_node.tag != 0x30 {
        return None;
    }
    let cert_children = parse_der_children(cert_node.body)?;
    let tbs = cert_children.first()?;
    if tbs.tag != 0x30 {
        return None;
    }
    let fields = parse_der_children(tbs.body)?;
    let mut idx = 0usize;
    if fields.get(idx).is_some_and(|n| n.tag == 0xA0) {
        idx += 1; // optional [0] version
    }
    let serial = fields.get(idx)?;
    let _sig_alg = fields.get(idx + 1)?;
    let issuer = fields.get(idx + 2)?;
    let _validity = fields.get(idx + 3)?;
    let _subject = fields.get(idx + 4)?;
    let spki = fields.get(idx + 5)?;

    let mut ski: Option<&[u8]> = None;
    for f in &fields[idx + 6..] {
        if f.tag == 0xA3 {
            if let Some((exts_seq, _)) = parse_der_one(f.body) {
                if let Some(exts) = parse_der_children(exts_seq.body) {
                    for ext in exts {
                        if let Some(ec) = parse_der_children(ext.body) {
                            if ec.first().and_then(|n| parse_der_oid(n.body)).as_deref() == Some(OID_SUBJECT_KEY_ID) {
                                if let Some(val_oct) = ec.last().filter(|n| n.tag == 0x04) {
                                    if let Some((inner_oct, _)) = parse_der_one(val_oct.body) {
                                        if inner_oct.tag == 0x04 {
                                            ski = Some(inner_oct.body);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Some(ParsedCert {
        issuer_raw: issuer.raw,
        serial_raw: serial.raw,
        spki_raw: spki.raw,
        ski,
    })
}

/// Generate a fresh self-signed X.509v3 RSA-2048 certificate completely in memory.
fn generate_self_signed_rsa(cn: &str) -> Result<(RsaPrivateKey, Vec<u8>), String> {
    use rand_08::RngCore;
    let mut rng = rand_08::rngs::OsRng;
    let priv_key = RsaPrivateKey::new(&mut rng, 2048).map_err(|e| format!("RSA-2048 keygen failed: {e}"))?;
    let pub_key = RsaPublicKey::from(&priv_key);
    let spki_der = pub_key
        .to_public_key_der()
        .map_err(|e| format!("SPKI encode failed: {e}"))?
        .as_bytes()
        .to_vec();

    let clean_cn = cn.replace(['/', '='], " ");
    let cn_val = if clean_cn.trim().is_empty() {
        "foenixPDF Signer"
    } else {
        clean_cn.trim()
    };
    let name = der_seq(&[der_set_of(vec![der_seq(&[der_oid(OID_COMMON_NAME), der_utf8_string(cn_val)])])]);

    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(1_700_000_000);
    let validity = der_seq(&[der_utc_time(now_secs - 60), der_utc_time(now_secs + 365 * 86_400)]);

    let mut serial_bytes = [0u8; 8];
    rng.fill_bytes(&mut serial_bytes);
    serial_bytes[0] = (serial_bytes[0] & 0x7F) | 0x40; // positive 63-bit serial
    let serial = der_integer_bytes(&serial_bytes);

    // X.509v3 extensions: BasicConstraints (CA:FALSE) + KeyUsage (digitalSignature | nonRepudiation)
    let ext_bc = der_seq(&[
        der_oid(OID_BASIC_CONSTRAINTS),
        vec![0x01, 0x01, 0xFF], // critical = TRUE
        der_octet_string(&der_seq(&[])),
    ]);
    let ext_ku = der_seq(&[
        der_oid(OID_KEY_USAGE),
        vec![0x01, 0x01, 0xFF],
        der_octet_string(&der_tlv(0x03, &[0x06, 0xC0])), // bits 0 (digitalSignature) + 1 (nonRepudiation)
    ]);
    let extensions = der_ctx_explicit(3, &der_seq(&[ext_bc, ext_ku]));

    let tbs = der_seq(&[
        der_ctx_explicit(0, &der_integer_u64(2)), // v3
        serial,
        der_alg_id(OID_SHA256_WITH_RSA),
        name.clone(),
        validity,
        name,
        spki_der,
        extensions,
    ]);

    let signing_key = SigningKey::<Sha256>::new(priv_key.clone());
    let sig = signing_key.sign(&tbs);
    let cert_der = der_seq(&[tbs, der_alg_id(OID_SHA256_WITH_RSA), der_bit_string(&sig.to_bytes())]);
    Ok((priv_key, cert_der))
}

fn parse_pem_blocks(raw: &[u8], label_filter: Option<&str>) -> Vec<Vec<u8>> {
    let Ok(text) = std::str::from_utf8(raw) else { return Vec::new() };
    let mut out = Vec::new();
    let mut cur: Option<String> = None;
    for line in text.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("-----BEGIN ").and_then(|s| s.strip_suffix("-----")) {
            if label_filter.is_none_or(|want| rest.contains(want)) {
                cur = Some(String::new());
            }
        } else if t.starts_with("-----END ") {
            if let Some(b64) = cur.take() {
                if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(&b64) {
                    out.push(decoded);
                }
            }
        } else if let Some(ref mut buf) = cur {
            buf.push_str(t);
        }
    }
    out
}

fn decode_rsa_private_key(raw: &[u8]) -> Result<RsaPrivateKey, String> {
    if let Ok(text) = std::str::from_utf8(raw) {
        if text.contains("-----BEGIN") {
            if let Ok(k) = RsaPrivateKey::from_pkcs8_pem(text) {
                return Ok(k);
            }
            if let Ok(k) = RsaPrivateKey::from_pkcs1_pem(text) {
                return Ok(k);
            }
            // Fallback: extract any PRIVATE KEY PEM block and parse DER
            for der in parse_pem_blocks(raw, Some("PRIVATE KEY")) {
                if let Ok(k) = RsaPrivateKey::from_pkcs8_der(&der) {
                    return Ok(k);
                }
                if let Ok(k) = RsaPrivateKey::from_pkcs1_der(&der) {
                    return Ok(k);
                }
            }
        }
    }
    if let Ok(k) = RsaPrivateKey::from_pkcs8_der(raw) {
        return Ok(k);
    }
    if let Ok(k) = RsaPrivateKey::from_pkcs1_der(raw) {
        return Ok(k);
    }
    Err("could not decode RSA private key (expected unencrypted PKCS#8 or PKCS#1 PEM/DER)".into())
}

/// Load `(private_key, cert_chain_der)` completely in memory from `.p12`/`.pfx`, PEM/DER, or fresh self-signed.
fn load_signing_credentials(req: &SignRequest) -> Result<(RsaPrivateKey, Vec<Vec<u8>>), String> {
    if let Some(cp) = &req.cert_path {
        let lower = cp.to_ascii_lowercase();
        let raw_cert = std::fs::read(cp).map_err(|e| format!("read cert {cp}: {e}"))?;
        if lower.ends_with(".p12") || lower.ends_with(".pfx") {
            let pass = req.cert_password.as_deref().unwrap_or("");
            let ks = p12_keystore::KeyStore::from_pkcs12(&raw_cert, pass)
                .map_err(|e| format!("PKCS#12 unlock/parse failed: {e}"))?;
            let (_, chain) = ks
                .private_key_chain()
                .ok_or("PKCS#12 keystore contains no private key + certificate chain")?;
            let priv_key = decode_rsa_private_key(chain.key())?;
            let certs: Vec<Vec<u8>> = chain.chain().iter().map(|c| c.as_der().to_vec()).collect();
            if certs.is_empty() {
                return Err("PKCS#12 keystore contains no leaf certificate".into());
            }
            return Ok((priv_key, certs));
        }

        let mut certs = parse_pem_blocks(&raw_cert, Some("CERTIFICATE"));
        if certs.is_empty() && raw_cert.first() == Some(&0x30) {
            certs.push(raw_cert.clone());
        }
        if certs.is_empty() {
            return Err("certificate file contains no X.509 PEM or DER certificate".into());
        }
        let raw_key = if let Some(kp) = &req.key_path {
            std::fs::read(kp).map_err(|e| format!("read private key {kp}: {e}"))?
        } else {
            raw_cert
        };
        let priv_key = decode_rsa_private_key(&raw_key)?;
        return Ok((priv_key, certs));
    }

    let (priv_key, cert_der) = generate_self_signed_rsa(&req.signer_name)?;
    Ok((priv_key, vec![cert_der]))
}

/// Build an RFC 5652 / ISO 32000 `adbe.pkcs7.detached` DER CMS `ContentInfo(SignedData)`
/// completely in memory (zero temp files, zero OpenSSL).
fn build_detached_pkcs7(
    signed_bytes: &[u8],
    priv_key: &RsaPrivateKey,
    cert_chain: &[Vec<u8>],
) -> Result<Vec<u8>, String> {
    let leaf_der = cert_chain.first().ok_or("missing leaf certificate")?;
    let leaf = parse_x509_cert(leaf_der).ok_or("could not parse leaf X.509 certificate")?;

    let digest = Sha256::digest(signed_bytes);
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(1_700_000_000);

    // RFC 5652 §5.3 signedAttrs: contentType, signingTime, messageDigest
    let attr_ct = der_seq(&[der_oid(OID_CONTENT_TYPE), der_set_of(vec![der_oid(OID_DATA)])]);
    let attr_time = der_seq(&[der_oid(OID_SIGNING_TIME), der_set_of(vec![der_utc_time(now_secs)])]);
    let attr_md = der_seq(&[
        der_oid(OID_MESSAGE_DIGEST),
        der_set_of(vec![der_octet_string(&digest)]),
    ]);

    // RFC 5652 §5.4: sign over EXPLICIT SET OF (0x31), store as IMPLICIT [0] (0xA0)
    let mut signed_attrs_set = der_set_of(vec![attr_ct, attr_time, attr_md]);
    let signing_key = SigningKey::<Sha256>::new(priv_key.clone());
    let sig_bytes = signing_key.sign(&signed_attrs_set).to_bytes();
    signed_attrs_set[0] = 0xA0; // IMPLICIT [0] CONSTRUCTED

    let issuer_and_serial = der_seq(&[leaf.issuer_raw.to_vec(), leaf.serial_raw.to_vec()]);
    let signer_info = der_seq(&[
        der_integer_u64(1), // version = 1 (IssuerAndSerialNumber)
        issuer_and_serial,
        der_alg_id(OID_SHA256),
        signed_attrs_set,
        der_alg_id(OID_RSA_ENCRYPTION),
        der_octet_string(&sig_bytes),
    ]);

    let certs_body = der_concat(cert_chain);
    let certs_implicit = der_tlv(0xA0, &certs_body);
    let encap_content = der_seq(&[der_oid(OID_DATA)]); // detached (no eContent)

    let signed_data = der_seq(&[
        der_integer_u64(1), // version = 1
        der_set_of(vec![der_alg_id(OID_SHA256)]),
        encap_content,
        certs_implicit,
        der_set_of(vec![signer_info]),
    ]);

    Ok(der_seq(&[der_oid(OID_SIGNED_DATA), der_ctx_explicit(0, &signed_data)]))
}

/// Extract exact ASN.1 DER object length from a zero-padded PDF `/Contents` buffer.
fn slice_der_envelope(sig_bytes: &[u8]) -> &[u8] {
    if let Some((node, _)) = parse_der_one(sig_bytes) {
        if node.tag == 0x30 {
            return node.raw;
        }
    }
    let mut trimmed = sig_bytes;
    while trimmed.last() == Some(&0) && trimmed.len() > 2 {
        trimmed = &trimmed[..trimmed.len() - 1];
    }
    trimmed
}

#[derive(Clone, Copy)]
enum HashAlg {
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

impl HashAlg {
    fn from_oid(oid: &[u32]) -> Option<Self> {
        if oid == OID_SHA256 {
            Some(Self::Sha256)
        } else if oid == OID_SHA384 {
            Some(Self::Sha384)
        } else if oid == OID_SHA512 {
            Some(Self::Sha512)
        } else if oid == OID_SHA1 {
            Some(Self::Sha1)
        } else {
            None
        }
    }

    fn digest(self, data: &[u8]) -> Vec<u8> {
        match self {
            Self::Sha1 => Sha1::digest(data).to_vec(),
            Self::Sha256 => Sha256::digest(data).to_vec(),
            Self::Sha384 => Sha384::digest(data).to_vec(),
            Self::Sha512 => Sha512::digest(data).to_vec(),
        }
    }

    fn verify_rsa(self, pub_key: RsaPublicKey, msg: &[u8], sig_bytes: &[u8]) -> Result<(), String> {
        if matches!(self, Self::Sha1) {
            // RFC 8017 §9.2 DigestInfo prefix for SHA-1 + 20-byte digest
            const SHA1_PREFIX: &[u8] = &[
                0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14,
            ];
            let mut di = Vec::with_capacity(SHA1_PREFIX.len() + 20);
            di.extend_from_slice(SHA1_PREFIX);
            di.extend_from_slice(&Sha1::digest(msg));
            return pub_key
                .verify(rsa::Pkcs1v15Sign::new_unprefixed(), &di, sig_bytes)
                .map_err(|e| format!("RSA-SHA1 signature mismatch: {e}"));
        }
        let sig = RsaSignature::try_from(sig_bytes).map_err(|e| format!("invalid RSA signature encoding: {e}"))?;
        match self {
            Self::Sha256 => VerifyingKey::<Sha256>::new(pub_key).verify(msg, &sig),
            Self::Sha384 => VerifyingKey::<Sha384>::new(pub_key).verify(msg, &sig),
            Self::Sha512 => VerifyingKey::<Sha512>::new(pub_key).verify(msg, &sig),
            Self::Sha1 => unreachable!(),
        }
        .map_err(|e| format!("RSA signature mismatch: {e}"))
    }
}

/// Pure-Rust cryptographic verification of a PDF `/ByteRange` + detached CMS/PKCS#7 `/Contents` signature.
fn verify_pkcs7_byterange(pdf: &[u8], br: &[usize], sig_bytes: &[u8]) -> (Option<bool>, String) {
    if br.len() != 4 || br[0] + br[1] > pdf.len() || br[2] + br[3] > pdf.len() {
        return (Some(false), "ByteRange out of bounds".into());
    }
    let trimmed = slice_der_envelope(sig_bytes);
    if trimmed.is_empty() {
        return (Some(false), "Empty signature payload".into());
    }

    let mut signed_buf = Vec::with_capacity(br[1] + br[3]);
    signed_buf.extend_from_slice(&pdf[br[0]..br[0] + br[1]]);
    signed_buf.extend_from_slice(&pdf[br[2]..br[2] + br[3]]);

    let res: Result<String, String> = (|| {
        // ContentInfo ::= SEQUENCE { contentType OID, content [0] EXPLICIT SignedData }
        let (ci, _) = parse_der_one(trimmed).ok_or("malformed CMS ContentInfo")?;
        if ci.tag != 0x30 {
            return Err("CMS ContentInfo is not a SEQUENCE".into());
        }
        let ci_parts = parse_der_children(ci.body).ok_or("malformed ContentInfo children")?;
        let ct_oid = ci_parts.first().and_then(|n| parse_der_oid(n.body));
        if ct_oid.as_deref() != Some(OID_SIGNED_DATA) {
            return Err("CMS payload is not SignedData".into());
        }
        let sd_ctx = ci_parts.get(1).filter(|n| n.tag == 0xA0).ok_or("missing SignedData [0]")?;
        let (sd, _) = parse_der_one(sd_ctx.body).ok_or("malformed SignedData")?;
        let sd_parts = parse_der_children(sd.body).ok_or("malformed SignedData fields")?;
        if sd_parts.len() < 4 {
            return Err("truncated SignedData".into());
        }

        let mut certs: Vec<ParsedCert<'_>> = Vec::new();
        let mut signer_infos_node: Option<DerNode<'_>> = None;
        for node in &sd_parts[3..] {
            if node.tag == 0xA0 {
                if let Some(raw_certs) = parse_der_children(node.body) {
                    for c in raw_certs {
                        if let Some(pc) = parse_x509_cert(c.raw) {
                            certs.push(pc);
                        }
                    }
                }
            } else if node.tag == 0x31 {
                signer_infos_node = Some(*node);
            }
        }
        let si_set = signer_infos_node.ok_or("SignedData missing SignerInfos")?;
        let signers = parse_der_children(si_set.body).ok_or("malformed SignerInfos")?;
        let si = signers.first().ok_or("no SignerInfo entries")?;
        let si_fields = parse_der_children(si.body).ok_or("malformed SignerInfo")?;
        if si_fields.len() < 5 {
            return Err("truncated SignerInfo".into());
        }

        // SignerInfo: version, sid, digestAlgorithm, [0] signedAttrs (opt), signatureAlgorithm, signature
        let sid = si_fields[1];
        let dig_alg_fields = parse_der_children(si_fields[2].body).ok_or("malformed digestAlgorithm")?;
        let dig_oid = dig_alg_fields
            .first()
            .and_then(|n| parse_der_oid(n.body))
            .ok_or("missing digest OID")?;
        let hash_alg = HashAlg::from_oid(&dig_oid).ok_or("unsupported digest algorithm in signature")?;

        let mut idx = 3usize;
        let signed_attrs_node = if si_fields.get(idx).is_some_and(|n| n.tag == 0xA0) {
            let n = si_fields[idx];
            idx += 1;
            Some(n)
        } else {
            None
        };
        let _sig_alg = si_fields.get(idx).ok_or("missing signatureAlgorithm")?;
        let sig_oct = si_fields
            .get(idx + 1)
            .filter(|n| n.tag == 0x04)
            .ok_or("missing signature OCTET STRING")?;

        // Match signer certificate by IssuerAndSerialNumber or SubjectKeyIdentifier
        let signer_cert = if sid.tag == 0x30 {
            let ias = parse_der_children(sid.body).ok_or("malformed IssuerAndSerialNumber")?;
            let (want_issuer, want_serial) = (ias.first().ok_or("missing issuer")?.raw, ias.get(1).ok_or("missing serial")?.raw);
            certs
                .iter()
                .find(|c| c.issuer_raw == want_issuer && c.serial_raw == want_serial)
                .or_else(|| (certs.len() == 1).then(|| &certs[0]))
        } else if sid.tag == 0x80 {
            certs
                .iter()
                .find(|c| c.ski == Some(sid.body))
                .or_else(|| (certs.len() == 1).then(|| &certs[0]))
        } else {
            (certs.len() == 1).then(|| &certs[0])
        }
        .ok_or("signer certificate not found in CMS SignedData")?;

        let pub_key = RsaPublicKey::from_public_key_der(signer_cert.spki_raw)
            .map_err(|e| format!("unsupported or invalid signer public key: {e}"))?;

        let computed_digest = hash_alg.digest(&signed_buf);
        if let Some(sa) = signed_attrs_node {
            // Check messageDigest attribute == computed_digest
            let attrs = parse_der_children(sa.body).ok_or("malformed signedAttrs")?;
            let mut found_md: Option<&[u8]> = None;
            for attr in attrs {
                let parts = parse_der_children(attr.body).unwrap_or_default();
                if parts.first().and_then(|n| parse_der_oid(n.body)).as_deref() == Some(OID_MESSAGE_DIGEST) {
                    if let Some(val_set) = parts.get(1).filter(|n| n.tag == 0x31) {
                        if let Some((oct, _)) = parse_der_one(val_set.body) {
                            if oct.tag == 0x04 {
                                found_md = Some(oct.body);
                            }
                        }
                    }
                }
            }
            let md = found_md.ok_or("signedAttrs missing messageDigest attribute")?;
            if md != computed_digest.as_slice() {
                return Err("document modified after signing (ByteRange messageDigest mismatch)".into());
            }
            // RFC 5652 §5.4: verify RSA signature over EXPLICIT SET (0x31) of signedAttrs
            let mut to_verify = der_tlv(0x31, sa.body);
            // If `sa.raw` used exact DER, re-tagging the first byte matches verbatim
            if sa.raw.first() == Some(&0xA0) && sa.raw.get(1).is_some_and(|&b| b != 0x80) {
                to_verify = sa.raw.to_vec();
                to_verify[0] = 0x31;
            }
            hash_alg.verify_rsa(pub_key, &to_verify, sig_oct.body)?;
        } else {
            // Direct signature over the raw ByteRange content (no signedAttrs)
            hash_alg.verify_rsa(pub_key, &signed_buf, sig_oct.body)?;
        }

        Ok("Cryptographic ByteRange digest & RSA signature verified (note: signer certificate chain not checked against external CA)".into())
    })();

    match res {
        Ok(detail) => (Some(true), detail),
        Err(err) => (Some(false), format!("Signature verification failed: {err}")),
    }
}

/// Sign a PDF by embedding a visual `/Sig` widget + ISO 32000 signature dictionary,
/// optionally creating a real PKCS#7 `/adbe.pkcs7.detached` `/ByteRange` signature via OpenSSL.
pub fn sign_pdf_bytes(data: &[u8], req: &SignRequest) -> Result<Vec<u8>, String> {
    let mut doc = load_pdf_mem(data).map_err(|e| format!("parse pdf: {e}"))?;
    let pages = doc.get_pages();
    let &page_id = pages
        .get(&(req.page + 1))
        .ok_or_else(|| format!("page {} out of range", req.page + 1))?;
    let pbox = page_box(&doc, page_id);
    let rot = page_rotation(&doc, page_id);

    let tl = to_pdf(&Pt { x: req.rect.x, y: req.rect.y }, rot, pbox);
    let br = to_pdf(&Pt { x: req.rect.x + req.rect.w, y: req.rect.y + req.rect.h }, rot, pbox);
    let rx0 = tl.0.min(br.0);
    let ry0 = tl.1.min(br.1);
    let rx1 = tl.0.max(br.0);
    let ry1 = tl.1.max(br.1);
    let w = req.rect.w.max(60.0);
    let h = req.rect.h.max(24.0);
    let rot_norm = rot.rem_euclid(360);
    // Map the upright appearance BBox [0..w, 0..h] into user-space Rect when page is rotated
    let ap_matrix: Vec<Object> = match rot_norm {
        90 => vec![0.into(), 1.into(), (-1).into(), 0.into(), Object::Real(h as f32), 0.into()],
        180 => vec![(-1).into(), 0.into(), 0.into(), (-1).into(), Object::Real(w as f32), Object::Real(h as f32)],
        270 => vec![0.into(), (-1).into(), 1.into(), 0.into(), 0.into(), Object::Real(w as f32)],
        _ => vec![1.into(), 0.into(), 0.into(), 1.into(), 0.into(), 0.into()],
    };

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let date_str = pdf_date(now_ms);

    // Build signature visual appearance stream
    let fonts = FontSet::add(&mut doc, "Helvetica");
    let f_bold = fonts.helvetica(true, false);
    let f_reg = fonts.helvetica(false, false);
    let mut p = Painter::new();
    p.fill_color("#f8fafc");
    p.stroke_color("#1e40af");
    p.line_width(1.0);
    p.rect(0.5, 0.5, w - 1.0, h - 1.0);
    p.fill_stroke();

    let mut xobj_res = lopdf::Dictionary::new();
    let mut text_x = 6.0;
    if let Some(img_url) = &req.appearance_image {
        if let Ok(Some((xid, (iw, ih)))) = add_image_xobject(&mut doc, img_url) {
            let max_w = w * 0.42;
            let max_h = h - 6.0;
            let aspect = if ih > 0 { iw as f64 / ih as f64 } else { 2.0 };
            let (dw, dh) = if max_w / aspect <= max_h {
                (max_w, max_w / aspect)
            } else {
                (max_h * aspect, max_h)
            };
            p.save_state();
            p.op(&format!(
                "{} 0 0 {} 4 {} cm /SigImg Do",
                Painter::num(dw),
                Painter::num(dh),
                Painter::num((h - dh) / 2.0)
            ));
            p.restore_state();
            xobj_res.set("SigImg", Object::Reference(xid));
            text_x = dw + 10.0;
        }
    }

    let human_date = if date_str.len() >= 14 && date_str.starts_with("D:") {
        format!(
            "{}-{}-{} {}:{} UTC",
            &date_str[2..6],
            &date_str[6..8],
            &date_str[8..10],
            &date_str[10..12],
            &date_str[12..14],
        )
    } else {
        date_str.clone()
    };

    let avail_w = (w - text_x - 5.0).max(24.0);
    let fit_and_draw = |p: &mut Painter, face: &crate::fonts::TextFace, base_sz: f64, y: f64, raw: &str, hex: &str| {
        let raw_w = face.width(raw, base_sz);
        let sz = if raw_w > avail_w && raw_w > 0.0 {
            (base_sz * (avail_w / raw_w) * 0.985).max(5.5)
        } else {
            base_sz
        };
        let mut s = raw.to_string();
        if face.width(&s, sz) > avail_w {
            while !s.is_empty() && face.width(&format!("{s}..."), sz) > avail_w {
                s.pop();
            }
            if !s.is_empty() {
                s.push_str("...");
            }
        }
        p.text(face, sz, text_x, y, &s, hex);
    };

    p.save_state();
    p.rect(1.5, 1.5, (w - 3.0).max(1.0), (h - 3.0).max(1.0));
    p.clip();
    let line_h = ((h - 8.0) / 3.4).clamp(6.0, 10.0);
    fit_and_draw(
        &mut p,
        &f_bold,
        line_h,
        h - line_h - 4.0,
        &format!("Digitally signed by {}", req.signer_name),
        "#0f172a",
    );
    if !req.reason.is_empty() {
        fit_and_draw(
            &mut p,
            &f_reg,
            line_h * 0.85,
            h - line_h * 2.2 - 4.0,
            &format!("Reason: {}", req.reason),
            "#334155",
        );
    }
    let loc_line = if req.location.is_empty() {
        format!("Date: {human_date}")
    } else {
        format!("{} | {human_date}", req.location)
    };
    fit_and_draw(&mut p, &f_reg, line_h * 0.78, 5.0, &loc_line, "#475569");
    p.restore_state();

    let mut res = dictionary! {
        "Font" => Object::Dictionary(fonts.resource_dict()),
    };
    if !xobj_res.is_empty() {
        res.set("XObject", Object::Dictionary(xobj_res));
    }
    let ap_id = doc.add_object(Object::Stream(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "BBox" => vec![0.into(), 0.into(), Object::Real(w as f32), Object::Real(h as f32)],
            "Matrix" => ap_matrix,
            "Resources" => Object::Dictionary(res),
        },
        p.finish(),
    )));

    // Reserve fixed-size hex placeholder for PKCS#7 signature (8192 bytes = 16384 hex chars)
    let want_crypto = req.cert_path.is_some() || req.self_signed;
    const SIG_HEX_LEN: usize = 8192;
    let placeholder_marker: Vec<u8> = if want_crypto {
        vec![0xAB; SIG_HEX_LEN]
    } else {
        Vec::new()
    };

    let mut sig_dict = dictionary! {
        "Type" => "Sig",
        "Filter" => "Adobe.PPKLite",
        "SubFilter" => if want_crypto { "adbe.pkcs7.detached" } else { "foenix.visual" },
        "Name" => pdf_text(&req.signer_name),
        "Reason" => pdf_text(&req.reason),
        "Location" => pdf_text(&req.location),
        "M" => pdf_text(&date_str),
    };
    if want_crypto {
        // Fixed-width ByteRange placeholder patched in-place after serialization
        sig_dict.set(
            "ByteRange",
            vec![
                Object::Integer(0),
                Object::Integer(1_000_000_001),
                Object::Integer(1_000_000_002),
                Object::Integer(1_000_000_003),
            ],
        );
        sig_dict.set("Contents", Object::String(placeholder_marker, lopdf::StringFormat::Hexadecimal));
    }
    let sig_id = doc.add_object(Object::Dictionary(sig_dict));

    let field_name = format!("Signature_{now_ms}");
    let widget = dictionary! {
        "Type" => "Annot",
        "Subtype" => "Widget",
        "FT" => "Sig",
        "T" => pdf_text(&field_name),
        "V" => Object::Reference(sig_id),
        "Rect" => vec![
            Object::Real(rx0 as f32),
            Object::Real(ry0 as f32),
            Object::Real(rx1 as f32),
            Object::Real(ry1 as f32),
        ],
        "F" => 132, // Print + Locked
        "P" => Object::Reference(page_id),
        "AP" => Object::Dictionary(dictionary! { "N" => Object::Reference(ap_id) }),
    };
    let wid = doc.add_object(Object::Dictionary(widget));

    // Attach to page /Annots
    let existing_annots = doc
        .get_dictionary(page_id)
        .ok()
        .and_then(|d| d.get(b"Annots").ok().cloned());
    match existing_annots {
        Some(Object::Reference(aid)) => {
            if let Ok(Object::Array(mut arr)) = doc.get_object(aid).cloned() {
                arr.push(Object::Reference(wid));
                doc.objects.insert(aid, Object::Array(arr));
            }
        }
        Some(Object::Array(mut arr)) => {
            arr.push(Object::Reference(wid));
            with_dict(&mut doc, page_id, |d| d.set("Annots", Object::Array(arr)));
        }
        _ => with_dict(&mut doc, page_id, |d| d.set("Annots", vec![Object::Reference(wid)])),
    }

    // Attach to catalog /AcroForm /Fields & /SigFlags 3
    if let Ok(root_id) = doc.trailer.get(b"Root").and_then(|o| o.as_reference()) {
        let acro = doc
            .get_dictionary(root_id)
            .ok()
            .and_then(|d| d.get(b"AcroForm").ok().cloned());
        match acro {
            Some(Object::Reference(aid)) => {
                let mut fields = doc
                    .get_dictionary(aid)
                    .ok()
                    .and_then(|d| d.get(b"Fields").ok())
                    .and_then(|o| o.as_array().ok())
                    .cloned()
                    .unwrap_or_default();
                fields.push(Object::Reference(wid));
                with_dict(&mut doc, aid, |d| {
                    d.set("Fields", Object::Array(fields));
                    d.set("SigFlags", 3);
                });
            }
            Some(Object::Dictionary(mut ad)) => {
                let mut fields = ad
                    .get(b"Fields")
                    .ok()
                    .and_then(|o| o.as_array().ok())
                    .cloned()
                    .unwrap_or_default();
                fields.push(Object::Reference(wid));
                ad.set("Fields", Object::Array(fields));
                ad.set("SigFlags", 3);
                with_dict(&mut doc, root_id, |d| d.set("AcroForm", Object::Dictionary(ad)));
            }
            _ => {
                let aid = doc.add_object(Object::Dictionary(dictionary! {
                    "Fields" => vec![Object::Reference(wid)],
                    "SigFlags" => 3,
                }));
                with_dict(&mut doc, root_id, |d| d.set("AcroForm", Object::Reference(aid)));
            }
        }
    }

    let mut pdf_bytes = doc_to_bytes(&mut doc)?;
    if !want_crypto {
        return Ok(pdf_bytes);
    }

    // Patch ByteRange and compute detached PKCS#7 CMS signature over the exact byte ranges
    let hex_needle = format!("<{}>", "AB".repeat(SIG_HEX_LEN));
    let contents_pos = pdf_bytes
        .windows(hex_needle.len())
        .position(|w| w == hex_needle.as_bytes())
        .ok_or("could not locate signature Contents placeholder")?;
    let contents_end = contents_pos + hex_needle.len();

    let br_needle = b"[0 1000000001 1000000002 1000000003]";
    let br_pos = pdf_bytes
        .windows(br_needle.len())
        .position(|w| w == br_needle)
        .ok_or("could not locate signature ByteRange placeholder")?;

    let part1_len = contents_pos;
    let part2_start = contents_end;
    let part2_len = pdf_bytes.len() - part2_start;
    let real_br = format!("[0 {part1_len} {part2_start} {part2_len}]");
    if real_br.len() > br_needle.len() {
        return Err("ByteRange formatted length exceeded placeholder".into());
    }
    let mut padded_br = real_br.into_bytes();
    padded_br.resize(br_needle.len(), b' ');
    pdf_bytes[br_pos..br_pos + br_needle.len()].copy_from_slice(&padded_br);

    // Build detached RFC 5652 PKCS#7 CMS signature completely in memory (zero temp files / zero OpenSSL!)
    let mut signed_buf = Vec::with_capacity(part1_len + part2_len);
    signed_buf.extend_from_slice(&pdf_bytes[..part1_len]);
    signed_buf.extend_from_slice(&pdf_bytes[part2_start..]);

    let (priv_key, cert_chain) = load_signing_credentials(req)?;
    let der = build_detached_pkcs7(&signed_buf, &priv_key, &cert_chain)?;
    if der.len() > SIG_HEX_LEN {
        return Err(format!("PKCS#7 signature ({} bytes) exceeds reserved slot ({SIG_HEX_LEN} bytes)", der.len()));
    }

    let mut hex_sig = String::with_capacity(SIG_HEX_LEN * 2 + 2);
    hex_sig.push('<');
    for b in &der {
        hex_sig.push_str(&format!("{b:02X}"));
    }
    for _ in der.len()..SIG_HEX_LEN {
        hex_sig.push_str("00");
    }
    hex_sig.push('>');

    pdf_bytes[contents_pos..contents_end].copy_from_slice(hex_sig.as_bytes());
    Ok(pdf_bytes)
}

#[tauri::command]
pub async fn list_signatures(path: Option<String>, bytes: Option<Vec<u8>>) -> Result<Vec<SignatureInfo>, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &path)?;
        inspect_signatures_bytes(&data)
    })
    .await
}

#[tauri::command]
pub async fn sign_pdf(
    input_path: Option<String>,
    bytes: Option<Vec<u8>>,
    req: SignRequest,
    output_path: Option<String>,
) -> Result<Response, String> {
    crate::pdf::run_blocking(move || {
        let data = load_input(&bytes, &input_path)?;
        let signed = sign_pdf_bytes(&data, &req)?;
        if let Some(p) = output_path {
            std::fs::write(&p, &signed).map_err(|e| format!("write {p}: {e}"))?;
        }
        Ok(Response::new(signed))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pure_rust_self_signed_pkcs7_verifies_detects_tamper_and_matches_openssl() {
        let mut doc = Document::with_version("1.4");
        let pages_id = doc.new_object_id();
        let content_id = doc.add_object(Object::Stream(Stream::new(dictionary! {}, b"BT /F1 12 Tf 72 720 Td (Signed Drawing) Tj ET".to_vec())));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Contents" => content_id,
        });
        doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page_id.into()], "Count" => 1 }));
        let cat_id = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat_id);
        let base_pdf = doc_to_bytes(&mut doc).unwrap();

        let signed = sign_pdf_bytes(
            &base_pdf,
            &SignRequest {
                page: 0,
                rect: RectBox { x: 72.0, y: 72.0, w: 200.0, h: 64.0 },
                signer_name: "Jane Engineer, PE".into(),
                reason: "Issued for Construction".into(),
                location: "Auckland, NZ".into(),
                appearance_image: None,
                cert_path: None,
                key_path: None,
                cert_password: None,
                self_signed: true,
            },
        )
        .expect("pure-Rust PKCS#7 signing must succeed without OpenSSL");

        // 1. Pure-Rust verifier accepts the signature
        let sigs = inspect_signatures_bytes(&signed).expect("inspect signatures");
        assert_eq!(sigs.len(), 1);
        assert_eq!(sigs[0].sub_filter, "adbe.pkcs7.detached");
        assert!(sigs[0].has_byte_range);
        assert_eq!(sigs[0].valid_crypto, Some(true), "verify detail: {}", sigs[0].verify_detail);

        // 2. Tampering 1 byte of signed PDF content invalidates the signature!
        let mut tampered = signed.clone();
        if let Some(pos) = tampered.windows(14).position(|w| w == b"Signed Drawing") {
            tampered[pos] = b'X';
        }
        let tampered_sigs = inspect_signatures_bytes(&tampered).expect("inspect tampered");
        assert_eq!(tampered_sigs[0].valid_crypto, Some(false), "tampered PDF must fail verification");

        // 3. Cross-check DER interoperability with OpenSSL CMS if installed on the test host
        let doc_s = load_pdf_mem(&signed).unwrap();
        let mut found_der = None;
        let mut found_br = None;
        for (_, obj) in &doc_s.objects {
            if let Ok(d) = obj.as_dict() {
                if d.get(b"Type").ok().and_then(|o| o.as_name().ok()) == Some(b"Sig".as_slice()) {
                    if let (Ok(Object::Array(br)), Ok(Object::String(c, _))) = (d.get(b"ByteRange"), d.get(b"Contents")) {
                        found_br = Some(br.iter().map(|o| o.as_i64().unwrap() as usize).collect::<Vec<_>>());
                        found_der = Some(slice_der_envelope(c).to_vec());
                    }
                }
            }
        }
        if let (Some(br), Some(der)) = (found_br, found_der) {
            let tmp = std::env::temp_dir().join(format!("fx-ossl-interop-{}", std::process::id()));
            let _ = std::fs::create_dir_all(&tmp);
            let mut payload = Vec::new();
            payload.extend_from_slice(&signed[br[0]..br[0] + br[1]]);
            payload.extend_from_slice(&signed[br[2]..br[2] + br[3]]);
            std::fs::write(tmp.join("data.bin"), &payload).unwrap();
            std::fs::write(tmp.join("sig.der"), &der).unwrap();
            if let Ok(o) = std::process::Command::new("openssl")
                .args(["cms", "-verify", "-binary", "-inform", "DER", "-in"])
                .arg(tmp.join("sig.der"))
                .arg("-content")
                .arg(tmp.join("data.bin"))
                .args(["-noverify", "-out"])
                .arg(tmp.join("out.bin"))
                .output()
            {
                assert!(
                    o.status.success(),
                    "OpenSSL must verify our pure-Rust CMS signature: {}",
                    String::from_utf8_lossy(&o.stderr)
                );
            }
            let _ = std::fs::remove_dir_all(&tmp);
        }
    }
}
