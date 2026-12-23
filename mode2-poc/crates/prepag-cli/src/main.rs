mod assemble;
mod deobfuscate;

use std::fs;
use std::path::{Path, PathBuf};

use assemble::{assemble_chapter_html, parse_fxl_viewport, PageConfig};
use deobfuscate::{deobfuscate_adobe_font, deobfuscate_idpf_font, parse_encryption_xml, EncryptionKind};
use epub_core::{parse_epub, EpubArchive};
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StagedChapter {
    id: String,
    source_href: String,
    staged_file: String,
    layout: String,
    dir: String,
    width_px: u32,
    height_px: u32,
    title: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StagedManifest {
    title: String,
    language: String,
    dir: String,
    is_epub: bool,
    chapters: Vec<StagedChapter>,
    obfuscated_fonts_decoded: usize,
    warnings: Vec<String>,
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let input = get_arg(&args, "--input").unwrap_or_else(|| "samples".into());
    let out = get_arg(&args, "--out").unwrap_or_else(|| "mode2-poc/artifacts/demo-book".into());
    let width_px: u32 = get_arg(&args, "--width").and_then(|v| v.parse().ok()).unwrap_or(520);
    let height_px: u32 = get_arg(&args, "--height").and_then(|v| v.parse().ok()).unwrap_or(680);

    let input_path = PathBuf::from(&input);
    let out_dir = PathBuf::from(&out);
    let staged_dir = out_dir.join("staged");
    fs::create_dir_all(&staged_dir).expect("create staged dir");

    let manifest = if input_path.is_file()
        && input_path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("epub"))
    {
        stage_epub(&input_path, &staged_dir, width_px, height_px)
    } else {
        stage_dir(&input_path, &staged_dir, width_px, height_px)
    };

    let manifest_json = serde_json::to_string_pretty(&manifest).expect("serialize staged manifest");
    fs::write(out_dir.join("staged-manifest.json"), manifest_json).expect("write staged-manifest.json");
    println!(
        "Staged {} chapters ({} obfuscated fonts decoded, {} warnings) -> {}",
        manifest.chapters.len(),
        manifest.obfuscated_fonts_decoded,
        manifest.warnings.len(),
        out_dir.display()
    );
}

fn get_arg(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|idx| args.get(idx + 1).cloned())
}

fn extract_unique_identifier(opf_xml: &str) -> Option<String> {
    use quick_xml::events::Event;
    use quick_xml::Reader;
    let mut reader = Reader::from_str(opf_xml);
    reader.config_mut().trim_text(true);
    reader.config_mut().expand_empty_elements = true;

    let mut target_id: Option<String> = None;
    let mut in_target = false;
    let mut collected = String::new();
    let mut first_dc_id = String::new();
    let mut in_any_dc_id = false;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let raw = core::str::from_utf8(e.name().as_ref()).unwrap_or("");
                let local = raw.rsplit_once(':').map(|(_, l)| l).unwrap_or(raw);
                if local.eq_ignore_ascii_case("package") {
                    for attr in e.attributes().flatten() {
                        let k = core::str::from_utf8(attr.key.as_ref()).unwrap_or("");
                        if k.eq_ignore_ascii_case("unique-identifier") {
                            if let Ok(v) = attr.unescape_value() {
                                target_id = Some(v.trim().to_string());
                            }
                        }
                    }
                } else if local.eq_ignore_ascii_case("identifier") {
                    let mut id_attr = None;
                    for attr in e.attributes().flatten() {
                        let k = core::str::from_utf8(attr.key.as_ref()).unwrap_or("");
                        if k.eq_ignore_ascii_case("id") {
                            if let Ok(v) = attr.unescape_value() {
                                id_attr = Some(v.trim().to_string());
                            }
                        }
                    }
                    if target_id.is_some() && id_attr == target_id {
                        in_target = true;
                        collected.clear();
                    }
                    if first_dc_id.is_empty() {
                        in_any_dc_id = true;
                    }
                }
            }
            Ok(Event::Text(e)) => {
                if let Ok(t) = e.unescape() {
                    if in_target {
                        collected.push_str(t.as_ref());
                    } else if in_any_dc_id && first_dc_id.is_empty() {
                        first_dc_id.push_str(t.as_ref());
                    }
                }
            }
            Ok(Event::End(e)) => {
                let raw = core::str::from_utf8(e.name().as_ref()).unwrap_or("");
                let local = raw.rsplit_once(':').map(|(_, l)| l).unwrap_or(raw);
                if local.eq_ignore_ascii_case("identifier") {
                    if in_target && !collected.trim().is_empty() {
                        return Some(collected.trim().to_string());
                    }
                    in_target = false;
                    in_any_dc_id = false;
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    if !first_dc_id.trim().is_empty() {
        Some(first_dc_id.trim().to_string())
    } else {
        None
    }
}

fn stage_epub(epub_path: &Path, staged_dir: &Path, width_px: u32, height_px: u32) -> StagedManifest {
    let bytes = fs::read(epub_path).expect("read .epub");
    let mut archive = EpubArchive::open(bytes).expect("open safe EpubArchive");
    let meta = parse_epub(&mut archive).expect("parse OPF/NAV/NCX");

    let opf_xml = archive.read_entry_utf8(&meta.opf_path).unwrap_or_default();
    let unique_id = extract_unique_identifier(&opf_xml).unwrap_or_else(|| meta.title.clone());

    let enc_map = archive
        .read_entry_utf8("META-INF/encryption.xml")
        .map(|xml| parse_encryption_xml(&xml))
        .unwrap_or_default();

    let mut warnings = meta.warnings.clone();
    let mut obfuscated_fonts_decoded = 0usize;

    // Preserve archive-relative paths so chapter <img>, <link>, <svg>, and @font-face URLs resolve!
    for item in &meta.manifest {
        if item.media_type.contains("xhtml") || item.media_type.contains("html") {
            continue;
        }
        let Ok(raw) = archive.read_entry(&item.href) else {
            warnings.push(format!("Missing manifest resource: {}", item.href));
            continue;
        };
        let final_bytes = match enc_map.get(&item.href) {
            Some(EncryptionKind::IdpfFontObfuscation) => {
                obfuscated_fonts_decoded += 1;
                deobfuscate_idpf_font(&raw, &unique_id)
            }
            Some(EncryptionKind::AdobeFontObfuscation) => match deobfuscate_adobe_font(&raw, &unique_id) {
                Ok(b) => {
                    obfuscated_fonts_decoded += 1;
                    b
                }
                Err(e) => {
                    warnings.push(format!("Adobe font de-obfuscation skipped for {}: {e}", item.href));
                    continue;
                }
            },
            Some(EncryptionKind::UnsupportedDrm(alg)) => {
                warnings.push(format!("Rejected DRM-encrypted resource {}: {alg}", item.href));
                continue;
            }
            None => raw,
        };
        // Sanitize CSS files in-place so @import/remote url()/position:fixed cannot leak during render
        let final_bytes = if item.media_type.contains("css")
            || item.href.to_ascii_lowercase().ends_with(".css")
        {
            match String::from_utf8(final_bytes) {
                Ok(css) => epub_core::sanitize_css(&css).into_bytes(),
                Err(e) => e.into_bytes(),
            }
        } else {
            final_bytes
        };
        let dest = staged_dir.join(&item.href);
        if let Some(parent) = dest.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(dest, final_bytes);
    }

    let opf_is_fxl = opf_xml.to_ascii_lowercase().contains("pre-paginated");
    let mut chapters = Vec::new();
    for (idx, sp) in meta.spine.iter().enumerate() {
        if matches!(enc_map.get(&sp.href), Some(EncryptionKind::UnsupportedDrm(_))) {
            warnings.push(format!("Skipped DRM-protected spine item: {}", sp.href));
            continue;
        }
        let Ok(raw_html) = archive.read_entry_utf8(&sp.href) else {
            warnings.push(format!("Missing spine item: {}", sp.href));
            continue;
        };
        let fxl_dims = parse_fxl_viewport(&raw_html);
        let is_fxl = opf_is_fxl || fxl_dims.is_some();
        let (w, h) = fxl_dims.unwrap_or((width_px, height_px));
        let assembled = assemble_chapter_html(
            &raw_html,
            None,
            &PageConfig { width_px: w, height_px: h, is_fxl, dir: meta.dir.clone() },
        );
        // Write as .html alongside its original relative folder to avoid strict XML parse issues
        let stem_href = if sp.href.to_ascii_lowercase().ends_with(".xhtml") {
            format!("{}.html", &sp.href[..sp.href.len() - 6])
        } else if sp.href.to_ascii_lowercase().ends_with(".svg") {
            format!("{}.html", &sp.href[..sp.href.len() - 4])
        } else {
            sp.href.clone()
        };
        let dest = staged_dir.join(&stem_href);
        if let Some(parent) = dest.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let final_doc = if sp.href.to_ascii_lowercase().ends_with(".svg") {
            format!(
                "<!DOCTYPE html><html dir=\"{}\"><head><meta charset=\"utf-8\"/><style>@page{{size:{}px {}px;margin:0}}html,body{{margin:0;padding:0;width:{}px;height:{}px;overflow:hidden;background:#fff}}</style></head><body>{}</body></html>",
                meta.dir, w, h, w, h, raw_html
            )
        } else {
            assembled
        };
        fs::write(&dest, final_doc).expect("write staged chapter");
        let title = extract_title(&raw_html).unwrap_or_else(|| format!("Section {}", idx + 1));
        chapters.push(StagedChapter {
            id: sp.idref.clone(),
            source_href: sp.href.clone(),
            staged_file: format!("staged/{}", stem_href.replace('\\', "/")),
            layout: if is_fxl { "pre-paginated".into() } else { "reflowable".into() },
            dir: meta.dir.clone(),
            width_px: w,
            height_px: h,
            title,
        });
    }

    StagedManifest {
        title: if meta.title.is_empty() { "Untitled EPUB".into() } else { meta.title },
        language: meta.language,
        dir: meta.dir,
        is_epub: true,
        chapters,
        obfuscated_fonts_decoded,
        warnings,
    }
}

fn stage_dir(dir: &Path, staged_dir: &Path, width_px: u32, height_px: u32) -> StagedManifest {
    let mut entries: Vec<PathBuf> = fs::read_dir(dir)
        .expect("read input dir")
        .filter_map(|e| e.ok().map(|x| x.path()))
        .collect();
    entries.sort();

    // Copy sibling CSS/SVG/images/fonts
    for p in &entries {
        if let Some(ext) = p.extension().and_then(|e| e.to_str()).map(|s| s.to_ascii_lowercase()) {
            if matches!(ext.as_str(), "css" | "svg" | "png" | "jpg" | "jpeg" | "webp" | "woff" | "woff2" | "ttf") {
                if let Some(name) = p.file_name() {
                    let _ = fs::copy(p, staged_dir.join(name));
                }
            }
        }
    }

    let mut chapters = Vec::new();
    for p in &entries {
        let Some(ext) = p.extension().and_then(|e| e.to_str()).map(|s| s.to_ascii_lowercase()) else {
            continue;
        };
        if !matches!(ext.as_str(), "xhtml" | "html" | "htm") {
            continue;
        }
        let raw_html = fs::read_to_string(p).expect("read chapter");
        let name = p.file_name().unwrap().to_string_lossy().to_string();
        let fxl_dims = parse_fxl_viewport(&raw_html);
        let is_fxl = fxl_dims.is_some();
        let (w, h) = fxl_dims.unwrap_or((width_px, height_px));
        let dir_attr = if raw_html.contains("dir=\"rtl\"") { "rtl" } else { "ltr" }.to_string();
        let title = extract_title(&raw_html).unwrap_or_else(|| name.clone());
        let assembled = assemble_chapter_html(
            &raw_html,
            None,
            &PageConfig { width_px: w, height_px: h, is_fxl, dir: dir_attr.clone() },
        );
        let out_name = format!("{}.html", p.file_stem().unwrap().to_string_lossy());
        fs::write(staged_dir.join(&out_name), assembled).expect("write staged chapter");
        chapters.push(StagedChapter {
            id: p.file_stem().unwrap().to_string_lossy().to_string(),
            source_href: name,
            staged_file: format!("staged/{out_name}"),
            layout: if is_fxl { "pre-paginated".into() } else { "reflowable".into() },
            dir: dir_attr,
            width_px: w,
            height_px: h,
            title,
        });
    }

    StagedManifest {
        title: "EPUB Multi-Layout POC Corpus".into(),
        language: "en".into(),
        dir: "ltr".into(),
        is_epub: false,
        chapters,
        obfuscated_fonts_decoded: 0,
        warnings: Vec::new(),
    }
}

fn extract_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let s = lower.find("<title>")? + 7;
    let e = lower[s..].find("</title>")?;
    Some(html[s..s + e].trim().to_string())
}
