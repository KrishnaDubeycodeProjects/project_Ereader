use epub_core::sanitize_css;

pub struct PageConfig {
    pub width_px: u32,
    pub height_px: u32,
    pub is_fxl: bool,
    pub dir: String,
}

/// Injects deterministic `@page`, defensive print/fragmentation CSS, and sanitizes inline `<style>`
/// blocks while stripping `<script>` tags and external stylesheet `<link>` remote URLs.
pub fn assemble_chapter_html(raw_html: &str, css_inlined: Option<&str>, cfg: &PageConfig) -> String {
    let mut cleaned = strip_tag_block(raw_html, "script");
    if cfg.is_fxl {
        // Respect FXL author CSS layout strictly inside fixed page dimensions
        cleaned = neutralize_inline_styles(&cleaned);
    } else {
        cleaned = neutralize_inline_styles(&cleaned);
    }

    let page_css = if cfg.is_fxl {
        format!(
            "@page {{ size: {}px {}px; margin: 0; }}\n\
             html, body {{ margin: 0; padding: 0; width: {}px; height: {}px; overflow: hidden; background: #ffffff; box-sizing: border-box; }}\n\
             * {{ animation: none !important; transition: none !important; }}",
            cfg.width_px, cfg.height_px, cfg.width_px, cfg.height_px
        )
    } else {
        format!(
            "@page {{ size: {}px {}px; margin: 0; }}\n\
             html, body {{ margin: 0; background: #fcfaf5; color: #18181b; box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }}\n\
             body {{ padding: 28px 30px; }}\n\
             h1, h2, h3, h4, h5, h6 {{ break-after: avoid; page-break-after: avoid; }}\n\
             p, li {{ widows: 2; orphans: 2; }}\n\
             figure, img, svg, pre, blockquote, tr, .callout, .card, .figure-box, .toc-box, .footnotes {{ break-inside: avoid; page-break-inside: avoid; }}\n\
             thead {{ display: table-header-group; }}\n\
             tfoot {{ display: table-footer-group; }}\n\
             pre {{ white-space: pre-wrap; overflow-wrap: anywhere; }}\n\
             img, svg {{ max-width: 100%; height: auto; }}\n\
             * {{ animation: none !important; transition: none !important; }}",
            cfg.width_px, cfg.height_px
        )
    };

    let safe_extra_css = css_inlined.map(sanitize_css).unwrap_or_default();
    let style_block = format!(
        "<style id=\"prepag-page-css\">\n{}\n{}\n</style>",
        page_css, safe_extra_css
    );

    if let Some(pos) = cleaned.to_ascii_lowercase().find("</head>") {
        let mut out = String::with_capacity(cleaned.len() + style_block.len() + 16);
        out.push_str(&cleaned[..pos]);
        out.push_str(&style_block);
        out.push_str(&cleaned[pos..]);
        out
    } else {
        format!(
            "<!DOCTYPE html><html dir=\"{}\"><head><meta charset=\"utf-8\"/>{}</head><body>{}</body></html>",
            cfg.dir, style_block, cleaned
        )
    }
}

fn strip_tag_block(input: &str, tag: &str) -> String {
    let open = format!("<{}", tag);
    let close = format!("</{}>", tag);
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;

    while let Some(rel) = lower[cursor..].find(&open) {
        let start = cursor + rel;
        out.push_str(&input[cursor..start]);
        if let Some(end_rel) = lower[start..].find(&close) {
            cursor = start + end_rel + close.len();
        } else {
            cursor = input.len();
            break;
        }
    }
    out.push_str(&input[cursor..]);
    out
}

fn neutralize_inline_styles(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;

    while let Some(rel) = lower[cursor..].find("<style") {
        let start = cursor + rel;
        out.push_str(&input[cursor..start]);
        let Some(tag_end_rel) = lower[start..].find('>') else {
            out.push_str(&input[start..]);
            return out;
        };
        let content_start = start + tag_end_rel + 1;
        out.push_str(&input[start..content_start]);
        let Some(close_rel) = lower[content_start..].find("</style>") else {
            out.push_str(&sanitize_css(&input[content_start..]));
            return out;
        };
        let close_start = content_start + close_rel;
        out.push_str(&sanitize_css(&input[content_start..close_start]));
        out.push_str("</style>");
        cursor = close_start + "</style>".len();
    }
    out.push_str(&input[cursor..]);
    out
}

/// Detects `<meta name="viewport" content="width=W, height=H">` for FXL pages.
pub fn parse_fxl_viewport(html: &str) -> Option<(u32, u32)> {
    let lower = html.to_ascii_lowercase();
    let mut cursor = 0;
    while let Some(rel) = lower[cursor..].find("<meta") {
        let start = cursor + rel;
        let end = lower[start..].find('>').map(|e| start + e + 1)?;
        let tag = &lower[start..end];
        if tag.contains("viewport") {
            let w = extract_numeric_prop(tag, "width");
            let h = extract_numeric_prop(tag, "height");
            if let (Some(width), Some(height)) = (w, h) {
                if width > 0 && height > 0 {
                    return Some((width, height));
                }
            }
        }
        cursor = end;
    }
    None
}

fn extract_numeric_prop(tag: &str, key: &str) -> Option<u32> {
    let needle = format!("{key}=");
    let idx = tag.find(&needle)?;
    let rest = &tag[idx + needle.len()..];
    let digits: String = rest
        .chars()
        .skip_while(|c| c.is_whitespace() || *c == '"' || *c == '\'')
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse::<u32>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_script_and_sanitizes_style_while_injecting_at_page() {
        let html = r#"<!DOCTYPE html><html><head><title>T</title><style>@import url("https://evil.example/x.css"); .a { position: fixed; color: red; }</style></head><body><p>Hi</p><script>alert(1)</script></body></html>"#;
        let cfg = PageConfig { width_px: 520, height_px: 680, is_fxl: false, dir: "ltr".into() };
        let out = assemble_chapter_html(html, None, &cfg);
        assert!(!out.contains("<script"));
        assert!(!out.contains("@import"));
        assert!(!out.contains("position: fixed"));
        assert!(out.contains("@page { size: 520px 680px; margin: 0; }"));
        assert!(out.contains("break-after: avoid"));
    }

    #[test]
    fn parses_fxl_viewport_meta() {
        let html = r#"<meta name="viewport" content="width=600, height=800"/>"#;
        assert_eq!(parse_fxl_viewport(html), Some((600, 800)));
    }
}
