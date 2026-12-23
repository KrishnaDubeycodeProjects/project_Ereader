use std::collections::HashMap;

use quick_xml::events::Event;
use quick_xml::Reader;
use serde::Serialize;

use crate::archive::EpubArchive;
use crate::security::{resolve_safe_path, resolve_safe_path_with_fragment};
use crate::EpubError;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EpubManifestItem {
    pub id: String,
    pub href: String,
    pub media_type: String,
    pub properties: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EpubSpineItem {
    pub idref: String,
    pub href: String,
    pub media_type: String,
    pub linear: bool,
    pub properties: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EpubTocItem {
    pub label: String,
    pub href: String,
    pub level: u32,
    pub children: Vec<EpubTocItem>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EpubMetadata {
    pub title: String,
    pub language: String,
    pub dir: String,
    pub opf_path: String,
    pub manifest: Vec<EpubManifestItem>,
    pub spine: Vec<EpubSpineItem>,
    pub toc: Vec<EpubTocItem>,
    pub warnings: Vec<String>,
}

/// Parse an entire EPUB archive (container.xml -> OPF -> EPUB 3 Nav or EPUB 2 NCX).
pub fn parse_epub(archive: &mut EpubArchive) -> Result<EpubMetadata, EpubError> {
    let container_xml = archive.read_entry_utf8("META-INF/container.xml")?;
    let opf_path = parse_container_xml(&container_xml)?;
    let opf_xml = archive.read_entry_utf8(&opf_path)?;
    let (mut meta, nav_path, ncx_path) = parse_opf_internal(&opf_xml, &opf_path)?;

    if let Some(ref np) = nav_path {
        match archive.read_entry_utf8(np) {
            Ok(nav_xml) => match parse_epub3_nav(&nav_xml, np, &mut meta.warnings) {
                Ok(items) if !items.is_empty() => meta.toc = items,
                Ok(_) => meta
                    .warnings
                    .push(format!("EPUB 3 nav '{np}' contained no TOC items.")),
                Err(e) => meta
                    .warnings
                    .push(format!("Failed parsing EPUB 3 nav '{np}': {e}")),
            },
            Err(e) => meta
                .warnings
                .push(format!("Missing EPUB 3 nav '{np}': {e}")),
        }
    }

    if meta.toc.is_empty() {
        if let Some(ref ncx) = ncx_path {
            match archive.read_entry_utf8(ncx) {
                Ok(ncx_xml) => match parse_ncx(&ncx_xml, ncx, &mut meta.warnings) {
                    Ok(items) => meta.toc = items,
                    Err(e) => meta
                        .warnings
                        .push(format!("Failed parsing NCX '{ncx}': {e}")),
                },
                Err(e) => meta.warnings.push(format!("Missing NCX '{ncx}': {e}")),
            }
        }
    }

    Ok(meta)
}

/// Extract the OPF `full-path` from `META-INF/container.xml`.
pub fn parse_container_xml(xml: &str) -> Result<String, EpubError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    reader.config_mut().expand_empty_elements = true;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                if local_name(e.name().as_ref()).eq_ignore_ascii_case("rootfile") {
                    for attr in e.attributes().flatten() {
                        if local_name(attr.key.as_ref()).eq_ignore_ascii_case("full-path") {
                            let val = attr
                                .unescape_value()
                                .map_err(|err| EpubError::XmlError(err.to_string()))?;
                            return resolve_safe_path("", val.as_ref());
                        }
                    }
                }
            }
            Ok(Event::DocType(_)) | Ok(Event::Comment(_)) | Ok(Event::PI(_)) => continue,
            Ok(Event::Eof) => break,
            Err(e) => return Err(EpubError::XmlError(format!("container.xml: {e}"))),
            _ => {}
        }
    }

    Err(EpubError::XmlError(
        "container.xml missing <rootfile full-path=...>".to_string(),
    ))
}

/// Parse an OPF 2/3 package document.
pub fn parse_opf(xml: &str, opf_path: &str) -> Result<EpubMetadata, EpubError> {
    let (meta, _, _) = parse_opf_internal(xml, opf_path)?;
    Ok(meta)
}

fn parse_opf_internal(
    xml: &str,
    opf_path: &str,
) -> Result<(EpubMetadata, Option<String>, Option<String>), EpubError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    reader.config_mut().expand_empty_elements = true;

    let mut title = String::new();
    let mut language = String::new();
    let mut dir = "ltr".to_string();
    let mut manifest = Vec::new();
    let mut manifest_by_id: HashMap<String, usize> = HashMap::new();
    let mut raw_spine: Vec<(String, bool, Vec<String>)> = Vec::new();
    let mut spine_toc_id: Option<String> = None;
    let mut nav_path: Option<String> = None;
    let mut ncx_fallback_path: Option<String> = None;
    let mut warnings = Vec::new();

    let mut in_metadata = false;
    let mut in_manifest = false;
    let mut in_spine = false;
    let mut text_target: Option<&'static str> = None;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    "metadata" => in_metadata = true,
                    "manifest" => in_manifest = true,
                    "spine" => {
                        in_spine = true;
                        for attr in e.attributes().flatten() {
                            let k = local_name(attr.key.as_ref());
                            let Ok(v) = attr.unescape_value() else {
                                continue;
                            };
                            if k.eq_ignore_ascii_case("page-progression-direction") {
                                let lowered = v.trim().to_ascii_lowercase();
                                dir = if lowered == "rtl" {
                                    "rtl".to_string()
                                } else {
                                    "ltr".to_string()
                                };
                            } else if k.eq_ignore_ascii_case("toc") {
                                let trimmed = v.trim();
                                if !trimmed.is_empty() {
                                    spine_toc_id = Some(trimmed.to_string());
                                }
                            }
                        }
                    }
                    "title" if in_metadata && title.is_empty() => text_target = Some("title"),
                    "language" if in_metadata && language.is_empty() => {
                        text_target = Some("language")
                    }
                    "item" if in_manifest => {
                        let mut id = String::new();
                        let mut raw_href = String::new();
                        let mut media_type = String::new();
                        let mut properties = Vec::new();

                        for attr in e.attributes().flatten() {
                            let k = local_name(attr.key.as_ref());
                            let Ok(v) = attr.unescape_value() else {
                                continue;
                            };
                            match k {
                                "id" => id = v.trim().to_string(),
                                "href" => raw_href = v.trim().to_string(),
                                "media-type" => media_type = v.trim().to_string(),
                                "properties" => {
                                    properties = v
                                        .split_whitespace()
                                        .map(|s| s.to_string())
                                        .collect();
                                }
                                _ => {}
                            }
                        }

                        if id.is_empty() || raw_href.is_empty() {
                            warnings.push("Skipped manifest item missing id or href.".to_string());
                            continue;
                        }

                        match resolve_safe_path(opf_path, &raw_href) {
                            Ok(href) => {
                                if nav_path.is_none()
                                    && properties.iter().any(|p| p.eq_ignore_ascii_case("nav"))
                                {
                                    nav_path = Some(href.clone());
                                }
                                if ncx_fallback_path.is_none()
                                    && media_type.eq_ignore_ascii_case("application/x-dtbncx+xml")
                                {
                                    ncx_fallback_path = Some(href.clone());
                                }
                                let idx = manifest.len();
                                manifest_by_id.insert(id.clone(), idx);
                                manifest.push(EpubManifestItem {
                                    id,
                                    href,
                                    media_type,
                                    properties,
                                });
                            }
                            Err(err) => {
                                warnings.push(format!(
                                    "Blocked unsafe manifest href '{raw_href}' (id='{id}'): {err}"
                                ));
                            }
                        }
                    }
                    "itemref" if in_spine => {
                        let mut idref = String::new();
                        let mut linear = true;
                        let mut properties = Vec::new();

                        for attr in e.attributes().flatten() {
                            let k = local_name(attr.key.as_ref());
                            let Ok(v) = attr.unescape_value() else {
                                continue;
                            };
                            match k {
                                "idref" => idref = v.trim().to_string(),
                                "linear" => linear = !v.trim().eq_ignore_ascii_case("no"),
                                "properties" => {
                                    properties = v
                                        .split_whitespace()
                                        .map(|s| s.to_string())
                                        .collect();
                                }
                                _ => {}
                            }
                        }

                        if !idref.is_empty() {
                            raw_spine.push((idref, linear, properties));
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if let Some(target) = text_target {
                    let txt = e.unescape().map_err(|err| EpubError::XmlError(err.to_string()))?;
                    match target {
                        "title" => title.push_str(txt.as_ref()),
                        "language" => language.push_str(txt.as_ref()),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    "metadata" => in_metadata = false,
                    "manifest" => in_manifest = false,
                    "spine" => in_spine = false,
                    "title" | "language" => text_target = None,
                    _ => {}
                }
            }
            // Safely skip DOCTYPE declarations (no DTD loading / no XXE expansion).
            Ok(Event::DocType(_)) | Ok(Event::Comment(_)) | Ok(Event::PI(_)) => continue,
            Ok(Event::Eof) => break,
            Err(e) => return Err(EpubError::XmlError(format!("OPF '{opf_path}': {e}"))),
            _ => {}
        }
    }

    let mut spine = Vec::with_capacity(raw_spine.len());
    for (idref, linear, properties) in raw_spine {
        if let Some(&idx) = manifest_by_id.get(&idref) {
            let item = &manifest[idx];
            spine.push(EpubSpineItem {
                idref,
                href: item.href.clone(),
                media_type: item.media_type.clone(),
                linear,
                properties,
            });
        } else {
            warnings.push(format!("Spine itemref '{idref}' missing from manifest."));
        }
    }

    let ncx_path = spine_toc_id
        .and_then(|id| manifest_by_id.get(&id).copied())
        .map(|idx| manifest[idx].href.clone())
        .or(ncx_fallback_path);

    let meta = EpubMetadata {
        title: title.trim().to_string(),
        language: language.trim().to_string(),
        dir,
        opf_path: opf_path.to_string(),
        manifest,
        spine,
        toc: Vec::new(),
        warnings,
    };

    Ok((meta, nav_path, ncx_path))
}

/// Parse an EPUB 3 Navigation Document (`<nav epub:type="toc">`).
pub fn parse_epub3_nav(
    xml: &str,
    nav_path: &str,
    warnings: &mut Vec<String>,
) -> Result<Vec<EpubTocItem>, EpubError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    reader.config_mut().expand_empty_elements = true;

    let mut nav_depth: usize = 0;
    let mut in_toc_nav = false;
    let mut root_items: Vec<EpubTocItem> = Vec::new();
    let mut li_stack: Vec<(EpubTocItem, bool)> = Vec::new(); // (item, has_valid_href)
    let mut in_label = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name.eq_ignore_ascii_case("nav") {
                    if in_toc_nav {
                        nav_depth += 1;
                    } else if is_epub_toc_nav(&e) {
                        in_toc_nav = true;
                        nav_depth = 1;
                    }
                    continue;
                }

                if !in_toc_nav {
                    continue;
                }

                match name {
                    "li" => {
                        let level = (li_stack.len() + 1) as u32;
                        li_stack.push((
                            EpubTocItem {
                                label: String::new(),
                                href: String::new(),
                                level,
                                children: Vec::new(),
                            },
                            false,
                        ));
                    }
                    "a" => {
                        if let Some((current, has_href)) = li_stack.last_mut() {
                            in_label = true;
                            for attr in e.attributes().flatten() {
                                if local_name(attr.key.as_ref()).eq_ignore_ascii_case("href") {
                                    if let Ok(raw_href) = attr.unescape_value() {
                                        match resolve_safe_path_with_fragment(
                                            nav_path,
                                            raw_href.as_ref(),
                                        ) {
                                            Ok(safe) => {
                                                current.href = safe;
                                                *has_href = true;
                                            }
                                            Err(err) => warnings.push(format!(
                                                "Blocked unsafe nav href '{}': {err}",
                                                raw_href.as_ref()
                                            )),
                                        }
                                    }
                                }
                            }
                        }
                    }
                    "span" => {
                        if li_stack.last().is_some_and(|(item, _)| item.label.is_empty()) {
                            in_label = true;
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if in_toc_nav && in_label {
                    if let Some((current, _)) = li_stack.last_mut() {
                        let txt = e
                            .unescape()
                            .map_err(|err| EpubError::XmlError(err.to_string()))?;
                        if !current.label.is_empty() && !txt.trim().is_empty() {
                            current.label.push(' ');
                        }
                        current.label.push_str(txt.trim());
                    }
                }
            }
            Ok(Event::End(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if !in_toc_nav {
                    continue;
                }
                match name {
                    "nav" => {
                        nav_depth = nav_depth.saturating_sub(1);
                        if nav_depth == 0 {
                            break;
                        }
                    }
                    "a" | "span" => {
                        in_label = false;
                    }
                    "li" => {
                        if let Some((mut item, has_href)) = li_stack.pop() {
                            item.label = item.label.trim().to_string();
                            let keep = !item.label.is_empty() && (has_href || !item.children.is_empty());
                            if keep {
                                if let Some((parent, _)) = li_stack.last_mut() {
                                    parent.children.push(item);
                                } else {
                                    root_items.push(item);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::DocType(_)) | Ok(Event::Comment(_)) | Ok(Event::PI(_)) => continue,
            Ok(Event::Eof) => break,
            Err(e) => return Err(EpubError::XmlError(format!("EPUB 3 nav '{nav_path}': {e}"))),
            _ => {}
        }
    }

    Ok(root_items)
}

/// Parse an EPUB 2 NCX table of contents (`<!DOCTYPE ncx>` safely skipped, no XXE).
pub fn parse_ncx(
    xml: &str,
    ncx_path: &str,
    warnings: &mut Vec<String>,
) -> Result<Vec<EpubTocItem>, EpubError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    reader.config_mut().expand_empty_elements = true;

    let mut in_nav_map = false;
    let mut in_nav_label = false;
    let mut in_text = false;
    let mut stack: Vec<(EpubTocItem, bool)> = Vec::new();
    let mut root_items: Vec<EpubTocItem> = Vec::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    "navMap" => in_nav_map = true,
                    "navPoint" if in_nav_map => {
                        let level = (stack.len() + 1) as u32;
                        stack.push((
                            EpubTocItem {
                                label: String::new(),
                                href: String::new(),
                                level,
                                children: Vec::new(),
                            },
                            false,
                        ));
                    }
                    "navLabel" if !stack.is_empty() => in_nav_label = true,
                    "text" if in_nav_label => in_text = true,
                    "content" if !stack.is_empty() => {
                        if let Some((current, has_href)) = stack.last_mut() {
                            for attr in e.attributes().flatten() {
                                if local_name(attr.key.as_ref()).eq_ignore_ascii_case("src") {
                                    if let Ok(raw_src) = attr.unescape_value() {
                                        match resolve_safe_path_with_fragment(
                                            ncx_path,
                                            raw_src.as_ref(),
                                        ) {
                                            Ok(safe) => {
                                                current.href = safe;
                                                *has_href = true;
                                            }
                                            Err(err) => warnings.push(format!(
                                                "Blocked unsafe NCX src '{}': {err}",
                                                raw_src.as_ref()
                                            )),
                                        }
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if in_text {
                    if let Some((current, _)) = stack.last_mut() {
                        let txt = e
                            .unescape()
                            .map_err(|err| EpubError::XmlError(err.to_string()))?;
                        current.label.push_str(txt.as_ref());
                    }
                }
            }
            Ok(Event::End(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    "text" => in_text = false,
                    "navLabel" => in_nav_label = false,
                    "navPoint" => {
                        if let Some((mut item, has_href)) = stack.pop() {
                            item.label = item.label.trim().to_string();
                            if !item.label.is_empty() && (has_href || !item.children.is_empty()) {
                                if let Some((parent, _)) = stack.last_mut() {
                                    parent.children.push(item);
                                } else {
                                    root_items.push(item);
                                }
                            }
                        }
                    }
                    "navMap" => in_nav_map = false,
                    _ => {}
                }
            }
            // Explicitly ignore <!DOCTYPE ncx ...> without DTD fetch or entity expansion.
            Ok(Event::DocType(_)) | Ok(Event::Comment(_)) | Ok(Event::PI(_)) => continue,
            Ok(Event::Eof) => break,
            Err(e) => return Err(EpubError::XmlError(format!("NCX '{ncx_path}': {e}"))),
            _ => {}
        }
    }

    Ok(root_items)
}

fn is_epub_toc_nav(e: &quick_xml::events::BytesStart<'_>) -> bool {
    for attr in e.attributes().flatten() {
        let key = local_name(attr.key.as_ref());
        if key.eq_ignore_ascii_case("type") {
            if let Ok(val) = attr.unescape_value() {
                if val
                    .split_whitespace()
                    .any(|tok| tok.eq_ignore_ascii_case("toc"))
                {
                    return true;
                }
            }
        }
    }
    false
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
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    fn make_epub(entries: &[(&str, &str)]) -> EpubArchive {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut w = ZipWriter::new(&mut cursor);
            for (name, body) in entries {
                let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
                w.start_file(*name, opts).unwrap();
                w.write_all(body.as_bytes()).unwrap();
            }
            w.finish().unwrap();
        }
        EpubArchive::open(cursor.into_inner()).unwrap()
    }

    #[test]
    fn parses_epub3_container_opf_and_nav() {
        let container = r#"<?xml version="1.0" encoding="UTF-8"?>
        <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
          <rootfiles>
            <rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/>
          </rootfiles>
        </container>"#;

        let opf = r#"<?xml version="1.0" encoding="UTF-8"?>
        <package version="3.0" xmlns="http://www.idpf.org/2007/opf">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:title>हिन्दी नमूना पुस्तक</dc:title>
            <dc:language>hi</dc:language>
          </metadata>
          <manifest>
            <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
            <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
            <item id="bad" href="../../evil.xhtml" media-type="application/xhtml+xml"/>
          </manifest>
          <spine page-progression-direction="rtl">
            <itemref idref="c1"/>
          </spine>
        </package>"#;

        let nav = r#"<?xml version="1.0" encoding="UTF-8"?>
        <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
          <body>
            <nav epub:type="toc">
              <ol>
                <li><a href="ch1.xhtml#s1">अध्याय 1</a>
                  <ol><li><a href="ch1.xhtml#s2">उपभाग</a></li></ol>
                </li>
                <li><a href="javascript:alert(1)">Bad</a></li>
              </ol>
            </nav>
          </body>
        </html>"#;

        let mut archive = make_epub(&[
            ("META-INF/container.xml", container),
            ("OEBPS/package.opf", opf),
            ("OEBPS/nav.xhtml", nav),
            ("OEBPS/ch1.xhtml", "<html/>"),
        ]);

        let meta = parse_epub(&mut archive).unwrap();
        assert_eq!(meta.title, "हिन्दी नमूना पुस्तक");
        assert_eq!(meta.language, "hi");
        assert_eq!(meta.dir, "rtl");
        assert_eq!(meta.opf_path, "OEBPS/package.opf");
        assert_eq!(meta.manifest.len(), 2);
        assert_eq!(meta.spine.len(), 1);
        assert_eq!(meta.spine[0].href, "OEBPS/ch1.xhtml");
        assert_eq!(meta.toc.len(), 1);
        assert_eq!(meta.toc[0].label, "अध्याय 1");
        assert_eq!(meta.toc[0].href, "OEBPS/ch1.xhtml#s1");
        assert_eq!(meta.toc[0].children.len(), 1);
        assert!(meta.warnings.iter().any(|w| w.contains("evil.xhtml")));
        assert!(meta.warnings.iter().any(|w| w.contains("javascript:")));
    }

    #[test]
    fn skips_epub2_doctype_ncx_without_xxe() {
        let ncx = r#"<?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN"
          "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd" [
          <!ENTITY xxe SYSTEM "file:///etc/passwd">
        ]>
        <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
          <navMap>
            <navPoint id="p1" playOrder="1">
              <navLabel><text>Chapter One</text></navLabel>
              <content src="text/ch1.xhtml#start"/>
              <navPoint id="p1a" playOrder="2">
                <navLabel><text>Section 1.1</text></navLabel>
                <content src="text/ch1.xhtml#s11"/>
              </navPoint>
            </navPoint>
            <navPoint id="p2" playOrder="3">
              <navLabel><text>Evil</text></navLabel>
              <content src="../../etc/passwd"/>
            </navPoint>
          </navMap>
        </ncx>"#;

        let mut warnings = Vec::new();
        let toc = parse_ncx(ncx, "OEBPS/toc.ncx", &mut warnings).unwrap();
        assert_eq!(toc.len(), 1);
        assert_eq!(toc[0].label, "Chapter One");
        assert_eq!(toc[0].href, "OEBPS/text/ch1.xhtml#start");
        assert_eq!(toc[0].children.len(), 1);
        assert_eq!(toc[0].children[0].href, "OEBPS/text/ch1.xhtml#s11");
        assert!(warnings.iter().any(|w| w.contains("etc/passwd")));
    }
}
