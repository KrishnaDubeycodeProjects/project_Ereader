use crate::archive::percent_decode_lossy;
use crate::EpubError;

pub const CHAPTER_CSP: &str = "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; frame-src 'none'; style-src 'unsafe-inline' blob:; img-src blob: data:; font-src blob: data:; media-src blob: data:;";

/// Return the strict Content-Security-Policy applied to sandboxed chapter iframes.
pub fn chapter_csp() -> &'static str {
    CHAPTER_CSP
}

/// Resolve a relative EPUB resource path against `base`, rejecting traversal,
/// absolute/drive paths, backslashes, null bytes, encoded traversal, and unsafe URL schemes.
pub fn resolve_safe_path(base: &str, rel: &str) -> Result<String, EpubError> {
    let (path, _frag) = split_safe_path_and_fragment(base, rel)?;
    Ok(path)
}

/// Like `resolve_safe_path`, but preserves a trailing `#fragment` (if any) on the returned href.
pub fn resolve_safe_path_with_fragment(base: &str, rel: &str) -> Result<String, EpubError> {
    let (path, frag) = split_safe_path_and_fragment(base, rel)?;
    match frag {
        Some(f) if !f.is_empty() => Ok(format!("{path}#{f}")),
        _ => Ok(path),
    }
}

fn split_safe_path_and_fragment(base: &str, rel: &str) -> Result<(String, Option<String>), EpubError> {
    let rel_trimmed = rel.trim();
    if rel_trimmed.is_empty() {
        return Err(EpubError::UnsafePath("empty relative path".to_string()));
    }

    reject_bad_chars(rel_trimmed)?;
    reject_bad_chars(base)?;

    // Reject dangerous or external schemes before stripping query/fragment.
    let compact = strip_ascii_ws_and_ctrl(rel_trimmed);
    let compact_lower = compact.to_ascii_lowercase();
    if has_uri_scheme(&compact_lower) {
        return Err(EpubError::UnsafePath(format!(
            "scheme blocked in '{rel_trimmed}'"
        )));
    }
    if compact_lower.starts_with("//") {
        return Err(EpubError::UnsafePath(format!(
            "protocol-relative url blocked in '{rel_trimmed}'"
        )));
    }

    // Check percent-decoded variants (up to 2 passes) for schemes, traversal, backslashes, nulls.
    let mut decoded = rel_trimmed.to_string();
    for _ in 0..2 {
        let next = percent_decode_lossy(&decoded);
        if next == decoded {
            break;
        }
        reject_bad_chars(&next)?;
        let next_compact = strip_ascii_ws_and_ctrl(&next).to_ascii_lowercase();
        if has_uri_scheme(&next_compact) || next_compact.starts_with("//") {
            return Err(EpubError::UnsafePath(format!(
                "encoded scheme blocked in '{rel_trimmed}'"
            )));
        }
        if next.contains("..") {
            return Err(EpubError::UnsafePath(format!(
                "encoded traversal blocked in '{rel_trimmed}'"
            )));
        }
        if next.starts_with('/') {
            return Err(EpubError::UnsafePath(format!(
                "encoded absolute path blocked in '{rel_trimmed}'"
            )));
        }
        decoded = next;
    }

    // Split off #fragment and ?query.
    let (without_frag, frag) = match rel_trimmed.split_once('#') {
        Some((p, f)) => (p, Some(f.to_string())),
        None => (rel_trimmed, None),
    };
    let rel_path = without_frag.split('?').next().unwrap_or(without_frag);

    // Pure fragment link like "#sec-1" resolves to base file + fragment.
    if rel_path.is_empty() {
        let clean_base = canonicalize_joined("", base.trim())?;
        return Ok((clean_base, frag));
    }

    if rel_path.starts_with('/') {
        return Err(EpubError::UnsafePath(format!(
            "absolute path blocked in '{rel_trimmed}'"
        )));
    }

    let bytes = rel_path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(EpubError::UnsafePath(format!(
            "drive letter blocked in '{rel_trimmed}'"
        )));
    }

    let base_dir = match base.trim().rsplit_once('/') {
        Some((dir, _)) => dir,
        None => "",
    };

    let resolved = canonicalize_joined(base_dir, rel_path)?;
    Ok((resolved, frag))
}

fn reject_bad_chars(s: &str) -> Result<(), EpubError> {
    if s.bytes().any(|b| b == 0 || b < 0x20 || b == 0x7f) {
        return Err(EpubError::UnsafePath(format!(
            "control or null byte in '{s}'"
        )));
    }
    if s.contains('\\') {
        return Err(EpubError::UnsafePath(format!("backslash in '{s}'")));
    }
    let bytes = s.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(EpubError::UnsafePath(format!("drive letter in '{s}'")));
    }
    Ok(())
}

fn strip_ascii_ws_and_ctrl(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_ascii_whitespace() && !c.is_ascii_control())
        .collect()
}

/// Returns true if `s` starts with any RFC 3986 URI scheme (`scheme:`).
/// Explicitly rejects `javascript:`, `vbscript:`, `http:`, `https:`, `file:`, `ftp:`, `data:`, etc.
fn has_uri_scheme(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    for (i, &b) in bytes.iter().enumerate().skip(1) {
        if b == b':' {
            return true;
        }
        if b == b'/' || b == b'?' || b == b'#' {
            return false;
        }
        if !(b.is_ascii_alphanumeric() || b == b'+' || b == b'-' || b == b'.') {
            return false;
        }
        if i > 32 {
            return false;
        }
    }
    false
}

fn canonicalize_joined(base_dir: &str, rel_path: &str) -> Result<String, EpubError> {
    let mut stack: Vec<&str> = Vec::new();

    for seg in base_dir.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if stack.pop().is_none() {
                return Err(EpubError::UnsafePath(format!(
                    "base traversal escapes root: '{base_dir}'"
                )));
            }
        } else {
            stack.push(seg);
        }
    }

    for seg in rel_path.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if stack.pop().is_none() {
                return Err(EpubError::UnsafePath(format!(
                    "path traversal escapes EPUB root: '{rel_path}'"
                )));
            }
        } else {
            stack.push(seg);
        }
    }

    if stack.is_empty() {
        return Err(EpubError::UnsafePath("resolved path is empty".to_string()));
    }

    Ok(stack.join("/"))
}

/// Sanitize chapter CSS for untrusted EPUB rendering:
/// - strips comments safely
/// - strips `@import` rules
/// - strips `behavior:`, `-moz-binding:`, `position: fixed`, and `expression(...)`
/// - strips declarations containing remote/dangerous `url(...)` or `image-set(...)`
pub fn sanitize_css(css: &str) -> String {
    let stripped = strip_css_comments(css);
    sanitize_css_block(&stripped)
}

fn strip_css_comments(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let mut quote: Option<u8> = None;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            out.push(b as char);
            if b == b'\\' && i + 1 < bytes.len() {
                i += 1;
                out.push(bytes[i] as char);
            } else if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }

        if b == b'"' || b == b'\'' {
            quote = Some(b);
            out.push(b as char);
            i += 1;
            continue;
        }

        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            if i + 1 < bytes.len() {
                i += 2;
            } else {
                break;
            }
            out.push(' ');
            continue;
        }

        // Preserve UTF-8 multi-byte characters accurately.
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn sanitize_css_block(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        // Skip leading whitespace.
        let ws_start = i;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let has_ws = i > ws_start;

        // Read statement up to `;` or `{` (respecting quotes and parens).
        let start = i;
        let mut quote: Option<u8> = None;
        let mut paren_depth: usize = 0;
        let mut delim: Option<u8> = None;

        while i < bytes.len() {
            let b = bytes[i];
            if let Some(q) = quote {
                if b == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if b == q {
                    quote = None;
                }
                i += 1;
                continue;
            }
            match b {
                b'"' | b'\'' => quote = Some(b),
                b'\\' if i + 1 < bytes.len() => {
                    i += 2;
                    continue;
                }
                b'(' => paren_depth += 1,
                b')' => paren_depth = paren_depth.saturating_sub(1),
                b';' | b'{' if paren_depth == 0 => {
                    delim = Some(b);
                    break;
                }
                _ => {}
            }
            i += 1;
        }

        let header = input[start..i].trim();

        match delim {
            Some(b'{') => {
                // Find matching closing `}`.
                let body_start = i + 1;
                let body_end = find_matching_brace(input, i);
                let body = &input[body_start..body_end];
                i = (body_end + 1).min(bytes.len());

                // Drop @import { ... } if malformed.
                if is_at_import(header) {
                    continue;
                }

                let inner = sanitize_css_block(body);
                if has_ws && !out.is_empty() && !out.ends_with('\n') && !out.ends_with(' ') {
                    out.push(' ');
                }
                // Check declarations inside @font-face / rules vs nested @media / @supports.
                out.push_str(header);
                out.push_str(" { ");
                out.push_str(inner.trim());
                out.push_str(" }");
            }
            Some(b';') => {
                i += 1;
                if header.is_empty() {
                    continue;
                }
                if is_at_import(header) {
                    continue;
                }
                if is_safe_statement(header) {
                    if !out.is_empty() && !out.ends_with(' ') {
                        out.push(' ');
                    }
                    out.push_str(header);
                    out.push(';');
                }
            }
            None => {
                if !header.is_empty() && !is_at_import(header) && is_safe_statement(header) {
                    if !out.is_empty() && !out.ends_with(' ') {
                        out.push(' ');
                    }
                    out.push_str(header);
                }
                break;
            }
            _ => unreachable!(),
        }
    }

    out.trim().to_string()
}

fn find_matching_brace(input: &str, open_idx: usize) -> usize {
    let bytes = input.as_bytes();
    let mut depth = 0usize;
    let mut i = open_idx;
    let mut quote: Option<u8> = None;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' | b'\'' => quote = Some(b),
            b'\\' if i + 1 < bytes.len() => {
                i += 2;
                continue;
            }
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return i;
                }
            }
            _ => {}
        }
        i += 1;
    }

    bytes.len()
}

fn is_at_import(stmt: &str) -> bool {
    let trimmed = stmt.trim_start();
    if !trimmed.starts_with('@') {
        return false;
    }
    let decoded = decode_css_escapes(&trimmed[1..]);
    let name: String = decoded
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    name.eq_ignore_ascii_case("import")
}

fn is_safe_statement(stmt: &str) -> bool {
    // At-rules other than @import (e.g. @charset, @namespace): allow unless they contain unsafe URLs.
    let trimmed = stmt.trim();
    if trimmed.starts_with('@') {
        if has_unsafe_css_functions(trimmed) {
            return false;
        }
        return true;
    }

    let Some((raw_prop, raw_val)) = trimmed.split_once(':') else {
        return true;
    };

    let prop = decode_css_escapes(raw_prop).trim().to_ascii_lowercase();
    let val_decoded = decode_css_escapes(raw_val);
    let val_lower = val_decoded.trim().to_ascii_lowercase();

    if prop == "behavior" || prop == "-moz-binding" {
        return false;
    }

    if prop == "position" {
        // Strip !important before inspecting first value token.
        let first_token = val_lower
            .split('!')
            .next()
            .unwrap_or("")
            .trim()
            .split_whitespace()
            .next()
            .unwrap_or("");
        if first_token == "fixed" || first_token == "-webkit-fixed" {
            return false;
        }
    }

    if has_unsafe_css_functions(&val_decoded) {
        return false;
    }

    true
}

fn has_unsafe_css_functions(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i].is_ascii_alphabetic() || bytes[i] == b'-' {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-' || bytes[i] == b'_')
            {
                i += 1;
            }
            let fn_name = &lower[start..i];
            let mut j = i;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'(' {
                let end = find_matching_paren(value, j);
                let inner = &value[j + 1..end];

                match fn_name {
                    "expression" | "-moz-expression" => return true,
                    "url" => {
                        if !is_safe_css_url(inner) {
                            return true;
                        }
                    }
                    "image-set" | "-webkit-image-set" => {
                        if !is_safe_image_set(inner) {
                            return true;
                        }
                    }
                    _ => {
                        if has_unsafe_css_functions(inner) {
                            return true;
                        }
                    }
                }
                i = (end + 1).min(bytes.len());
                continue;
            }
        }
        i += 1;
    }

    false
}

fn find_matching_paren(input: &str, open_idx: usize) -> usize {
    let bytes = input.as_bytes();
    let mut depth = 0usize;
    let mut i = open_idx;
    let mut quote: Option<u8> = None;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' | b'\'' => quote = Some(b),
            b'(' => depth += 1,
            b')' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return i;
                }
            }
            _ => {}
        }
        i += 1;
    }

    bytes.len()
}

fn is_safe_css_url(raw_inner: &str) -> bool {
    let trimmed = raw_inner.trim();
    let unquoted = if (trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2)
        || (trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2)
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };

    let clean = strip_ascii_ws_and_ctrl(unquoted);
    if clean.is_empty() {
        return true;
    }
    if clean.starts_with('#') {
        return true;
    }

    let lower = clean.to_ascii_lowercase();
    if lower.starts_with("blob:") {
        return true;
    }
    if lower.starts_with("data:") {
        return lower.starts_with("data:image/png")
            || lower.starts_with("data:image/jpeg")
            || lower.starts_with("data:image/jpg")
            || lower.starts_with("data:image/gif")
            || lower.starts_with("data:image/webp")
            || lower.starts_with("data:image/avif")
            || lower.starts_with("data:font/")
            || lower.starts_with("data:application/font-woff")
            || lower.starts_with("data:application/x-font-");
    }

    if lower.starts_with("//") || has_uri_scheme(&lower) {
        return false;
    }

    // Local relative URL: block traversal / backslash.
    if clean.contains('\\') || clean.starts_with('/') {
        return false;
    }
    let decoded = percent_decode_lossy(&clean);
    if decoded.contains("..") || decoded.contains('\\') {
        return false;
    }

    true
}

fn is_safe_image_set(inner: &str) -> bool {
    // Reject any quoted raw URL string or nested unsafe url(...) inside image-set().
    if has_unsafe_css_functions(inner) {
        return false;
    }

    let bytes = inner.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            let start = i + 1;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    break;
                }
                i += 1;
            }
            let quoted = &inner[start..i.min(bytes.len())];
            if !is_safe_css_url(quoted) {
                return false;
            }
        }
        i += 1;
    }

    true
}

/// Decode basic CSS backslash escapes (e.g., `\69 mport` -> `import`) for security comparisons.
fn decode_css_escapes(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 1;
            if bytes[i].is_ascii_hexdigit() {
                let hex_start = i;
                while i < bytes.len() && i - hex_start < 6 && bytes[i].is_ascii_hexdigit() {
                    i += 1;
                }
                if let Ok(code) = u32::from_str_radix(&input[hex_start..i], 16) {
                    if let Some(ch) = char::from_u32(code) {
                        out.push(ch);
                    }
                }
                if i < bytes.len() && bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                continue;
            }
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_safe_relative_paths() {
        assert_eq!(
            resolve_safe_path("OEBPS/text/ch1.xhtml", "../styles/main.css").unwrap(),
            "OEBPS/styles/main.css"
        );
        assert_eq!(
            resolve_safe_path("OEBPS/ch1.xhtml", "images/a.png").unwrap(),
            "OEBPS/images/a.png"
        );
        assert_eq!(
            resolve_safe_path_with_fragment("OEBPS/toc.ncx", "ch1.xhtml#sec-2").unwrap(),
            "OEBPS/ch1.xhtml#sec-2"
        );
        assert_eq!(
            resolve_safe_path_with_fragment("OEBPS/ch1.xhtml", "#top").unwrap(),
            "OEBPS/ch1.xhtml#top"
        );
    }

    #[test]
    fn blocks_traversal_and_unsafe_schemes() {
        let bad = [
            ("OEBPS/ch1.xhtml", "../../etc/passwd"),
            ("OEBPS/ch1.xhtml", "%2e%2e/%2e%2e/secret"),
            ("OEBPS/ch1.xhtml", "/abs/path.css"),
            ("OEBPS/ch1.xhtml", "C:/evil.css"),
            ("OEBPS/ch1.xhtml", "..\\evil.css"),
            ("OEBPS/ch1.xhtml", "javascript:alert(1)"),
            ("OEBPS/ch1.xhtml", "java\tscript:alert(1)"),
            ("OEBPS/ch1.xhtml", "vbscript:msgbox(1)"),
            ("OEBPS/ch1.xhtml", "http://example.com/a.css"),
            ("OEBPS/ch1.xhtml", "https://example.com/a.png"),
            ("OEBPS/ch1.xhtml", "file:///etc/passwd"),
            ("OEBPS/ch1.xhtml", "//example.com/tracker.png"),
        ];

        for (base, rel) in bad {
            assert!(
                resolve_safe_path(base, rel).is_err(),
                "expected error for base='{base}' rel='{rel}'"
            );
        }
    }

    #[test]
    fn sanitizes_dangerous_css_constructs() {
        let raw = r#"
            @import url("https://example.invalid/evil.css");
            @import "other.css";
            @\69 mport "obfuscated.css";
            body {
                color: #111;
                position: fixed !important;
                background-image: url("https://example.invalid/track.png");
                background: image-set(url("https://example.invalid/hd.png") 2x);
                behavior: url(evil.htc);
                width: expression(alert(1));
                font-size: 1rem;
            }
            @media screen {
                .ok { position: relative; background: url("images/local.png"); }
                .bad { background: url(javascript:alert(1)); p\6f sition: fixed; }
                .blob { background: url("blob:https://app.local/abc-123"); }
                .imgdata { background: url("data:image/png;base64,iVBORw0KGgo="); }
                .badset { background-image: image-set("https://example.invalid/a.webp" 1x); }
            }
        "#;

        let clean = sanitize_css(raw);
        assert!(!clean.to_ascii_lowercase().contains("@import"), "got: {clean}");
        assert!(!clean.contains("example.invalid"), "got: {clean}");
        assert!(!clean.to_ascii_lowercase().contains("fixed"), "got: {clean}");
        assert!(!clean.to_ascii_lowercase().contains("behavior"), "got: {clean}");
        assert!(!clean.to_ascii_lowercase().contains("expression"), "got: {clean}");
        assert!(!clean.to_ascii_lowercase().contains("javascript:"), "got: {clean}");
        assert!(!clean.contains("obfuscated.css"), "got: {clean}");
        assert!(clean.contains("color: #111;"), "got: {clean}");
        assert!(clean.contains("font-size: 1rem;"), "got: {clean}");
        assert!(clean.contains("position: relative;"), "got: {clean}");
        assert!(clean.contains("images/local.png"), "got: {clean}");
        assert!(clean.contains("blob:https://app.local/abc-123"), "got: {clean}");
        assert!(clean.contains("data:image/png;base64,iVBORw0KGgo="), "got: {clean}");
    }

    #[test]
    fn csp_matches_required_policy() {
        assert_eq!(
            chapter_csp(),
            "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; frame-src 'none'; style-src 'unsafe-inline' blob:; img-src blob: data:; font-src blob: data:; media-src blob: data:;"
        );
    }
}
