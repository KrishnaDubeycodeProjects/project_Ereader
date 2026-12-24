use hayro_svg::hayro_interpret::InterpreterSettings;
use hayro_svg::hayro_syntax::Pdf;
use hayro_svg::{RenderCache, SvgRenderSettings, convert};
use hmac::{Hmac, Mac};
use regex::Regex;
use sha2::Sha256;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

type HmacSha256 = Hmac<Sha256>;

/// Converts a single canonical PDF page into a pure-Rust `hayro-svg` Vector SVG
/// (`<defs>` glyph path outlines + `<use>` stamped transforms, `<text>=0`).
pub fn render_pdf_page_to_svg(pdf_bytes: Vec<u8>) -> Result<String, String> {
    let pdf = Pdf::new(Arc::new(pdf_bytes)).map_err(|e| format!("PDF parse failed: {e:?}"))?;
    let page = pdf
        .pages()
        .first()
        .ok_or_else(|| "PDF has zero pages".to_string())?;
    let cache = RenderCache::new();
    let interp = InterpreterSettings::default();
    let settings = SvgRenderSettings {
        bg_color: [255, 255, 255, 255],
    };
    Ok(convert(page, &cache, &interp, &settings))
}

fn id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"\bid="([^"]+)""#).unwrap())
}

fn ref_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r##"(xlink:href="#|href="#|url\(#)([^")]+)"##).unwrap())
}

fn derive_glyph_id(secret: &[u8], session_id: &str, page_index: u32, old_id: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(session_id.as_bytes());
    mac.update(b"|");
    mac.update(page_index.to_string().as_bytes());
    mac.update(b"|");
    mac.update(old_id.as_bytes());
    let digest = mac.finalize().into_bytes();
    format!("k{}", hex::encode(&digest[..6]))
}

/// Deterministically shuffles every `<defs>` / clip / mask `id` and reference in an SVG
/// uniquely per `(session_id, page_index)` — Kindle Cloud Reader style anti-static-scraping.
/// Guarantees referential integrity across `id="..."`, `href="#..."`, `xlink:href="#..."`,
/// and `url(#...)` with zero ID collisions.
pub fn shuffle_svg_ids_for_session(svg: &str, secret: &[u8], session_id: &str, page_index: u32) -> String {
    let mut map: HashMap<String, String> = HashMap::new();
    for cap in id_regex().captures_iter(svg) {
        let old = cap[1].to_string();
        map.entry(old.clone())
            .or_insert_with(|| derive_glyph_id(secret, session_id, page_index, &old));
    }
    if map.is_empty() {
        return svg.to_string();
    }

    let step1 = id_regex().replace_all(svg, |caps: &regex::Captures| {
        let old = &caps[1];
        match map.get(old) {
            Some(new_id) => format!(r#"id="{new_id}""#),
            None => caps[0].to_string(),
        }
    });

    ref_regex()
        .replace_all(&step1, |caps: &regex::Captures| {
            let prefix = &caps[1];
            let old = &caps[2];
            match map.get(old) {
                Some(new_id) => format!("{prefix}{new_id}"),
                None => caps[0].to_string(),
            }
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shuffle_rewrites_ids_and_refs_uniquely_per_session() {
        let svg = r##"<svg><defs><path id="g0" d="M0 0"/><clipPath id="c1"/></defs><use xlink:href="#g0"/><use href="#g0"/><g clip-path="url(#c1)"/></svg>"##;
        let a = shuffle_svg_ids_for_session(svg, b"secret", "sess-A", 0);
        let b = shuffle_svg_ids_for_session(svg, b"secret", "sess-B", 0);
        assert_ne!(a, b);
        assert!(!a.contains(r#"id="g0""#));
        assert!(!a.contains("#g0"));
        assert!(!a.contains("url(#c1)"));

        // Verify referential integrity: every #ref matches a declared id in the same SVG
        let ids: Vec<String> = id_regex().captures_iter(&a).map(|c| c[1].to_string()).collect();
        for cap in ref_regex().captures_iter(&a) {
            assert!(ids.contains(&cap[2].to_string()), "dangling ref #{}", &cap[2]);
        }
    }
}
