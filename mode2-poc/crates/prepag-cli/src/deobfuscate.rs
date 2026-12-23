use std::collections::HashMap;

use quick_xml::events::Event;
use quick_xml::Reader;
use sha1::{Digest, Sha1};

pub const IDPF_FONT_ALG: &str = "http://www.idpf.org/2008/embedding";
pub const ADOBE_FONT_ALG: &str = "http://ns.adobe.com/pdf/enc#RC";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EncryptionKind {
    IdpfFontObfuscation,
    AdobeFontObfuscation,
    UnsupportedDrm(String),
}

/// Parses `META-INF/encryption.xml` and returns `{ normalized_path -> EncryptionKind }`.
/// Allows only EPUB font obfuscation URIs; flags real DRM (LCP/ADEPT/FairPlay) explicitly.
pub fn parse_encryption_xml(xml: &str) -> HashMap<String, EncryptionKind> {
    let mut map = HashMap::new();
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    reader.config_mut().expand_empty_elements = true;

    let mut current_alg: Option<String> = None;
    let mut current_uri: Option<String> = None;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = local_name(e.name().as_ref());
                if name.eq_ignore_ascii_case("EncryptedData") {
                    current_alg = None;
                    current_uri = None;
                } else if name.eq_ignore_ascii_case("EncryptionMethod") {
                    for attr in e.attributes().flatten() {
                        if local_name(attr.key.as_ref()).eq_ignore_ascii_case("Algorithm") {
                            if let Ok(v) = attr.unescape_value() {
                                current_alg = Some(v.trim().to_string());
                            }
                        }
                    }
                } else if name.eq_ignore_ascii_case("CipherReference") {
                    for attr in e.attributes().flatten() {
                        if local_name(attr.key.as_ref()).eq_ignore_ascii_case("URI") {
                            if let Ok(v) = attr.unescape_value() {
                                current_uri = Some(v.trim().trim_start_matches('/').to_string());
                            }
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                if local_name(e.name().as_ref()).eq_ignore_ascii_case("EncryptedData") {
                    if let (Some(alg), Some(uri)) = (current_alg.take(), current_uri.take()) {
                        let kind = if alg == IDPF_FONT_ALG {
                            EncryptionKind::IdpfFontObfuscation
                        } else if alg == ADOBE_FONT_ALG {
                            EncryptionKind::AdobeFontObfuscation
                        } else {
                            EncryptionKind::UnsupportedDrm(alg)
                        };
                        map.insert(uri, kind);
                    }
                }
            }
            Ok(Event::DocType(_)) | Ok(Event::Comment(_)) | Ok(Event::PI(_)) => continue,
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }
    map
}

/// W3C EPUB 3.3 §Font Obfuscation (IDPF): SHA-1 of XML-whitespace-stripped `dc:identifier`,
/// XOR first 1040 bytes cyclically with the 20-byte digest.
pub fn deobfuscate_idpf_font(data: &[u8], unique_identifier: &str) -> Vec<u8> {
    let stripped: String = unique_identifier
        .chars()
        .filter(|c| !matches!(*c, ' ' | '\t' | '\r' | '\n'))
        .collect();
    let digest = Sha1::digest(stripped.as_bytes());
    let mut out = data.to_vec();
    let limit = out.len().min(1040);
    for (i, b) in out[..limit].iter_mut().enumerate() {
        *b ^= digest[i % 20];
    }
    out
}

/// Legacy Adobe font obfuscation: strip `urn:uuid:` & dashes, hex-decode to 16 bytes,
/// XOR first 1024 bytes cyclically.
pub fn deobfuscate_adobe_font(data: &[u8], urn_uuid: &str) -> Result<Vec<u8>, String> {
    let hex_str: String = urn_uuid
        .trim()
        .trim_start_matches("urn:uuid:")
        .chars()
        .filter(|c| *c != '-' && !c.is_whitespace())
        .collect();
    if hex_str.len() != 32 {
        return Err(format!("expected 32 hex chars in Adobe UUID, got {}", hex_str.len()));
    }
    let mut key = [0u8; 16];
    for i in 0..16 {
        key[i] = u8::from_str_radix(&hex_str[i * 2..i * 2 + 2], 16)
            .map_err(|e| format!("invalid UUID hex: {e}"))?;
    }
    let mut out = data.to_vec();
    let limit = out.len().min(1024);
    for (i, b) in out[..limit].iter_mut().enumerate() {
        *b ^= key[i % 16];
    }
    Ok(out)
}

fn local_name(raw: &[u8]) -> &str {
    let s = core::str::from_utf8(raw).unwrap_or("");
    match s.rsplit_once(':') {
        Some((_, local)) => local,
        None => s,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idpf_roundtrip_1040_bytes() {
        let raw: Vec<u8> = (0..2048).map(|i| (i % 251) as u8).collect();
        let id = "urn:uuid: 12345678-1234-5678-1234-567812345678\n";
        let obf = deobfuscate_idpf_font(&raw, id);
        assert_ne!(&obf[..1040], &raw[..1040]);
        assert_eq!(&obf[1040..], &raw[1040..]);
        let restored = deobfuscate_idpf_font(&obf, "urn:uuid:12345678-1234-5678-1234-567812345678");
        assert_eq!(restored, raw);
    }

    #[test]
    fn adobe_roundtrip_1024_bytes() {
        let raw: Vec<u8> = (0..1500).map(|i| (i % 241) as u8).collect();
        let id = "urn:uuid:12345678-1234-5678-1234-567812345678";
        let obf = deobfuscate_adobe_font(&raw, id).unwrap();
        assert_ne!(&obf[..1024], &raw[..1024]);
        assert_eq!(&obf[1024..], &raw[1024..]);
        let restored = deobfuscate_adobe_font(&obf, id).unwrap();
        assert_eq!(restored, raw);
    }

    #[test]
    fn parses_encryption_xml_and_flags_drm() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"
                    xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
          <enc:EncryptedData>
            <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
            <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/body.woff2"/></enc:CipherData>
          </enc:EncryptedData>
          <enc:EncryptedData>
            <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/>
            <enc:CipherData><enc:CipherReference URI="OEBPS/ch1.xhtml"/></enc:CipherData>
          </enc:EncryptedData>
        </encryption>"#;
        let map = parse_encryption_xml(xml);
        assert_eq!(map.get("OEBPS/fonts/body.woff2"), Some(&EncryptionKind::IdpfFontObfuscation));
        assert!(matches!(map.get("OEBPS/ch1.xhtml"), Some(EncryptionKind::UnsupportedDrm(_))));
    }
}
