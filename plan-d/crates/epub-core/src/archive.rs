use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read};

use zip::ZipArchive;

use crate::EpubError;

pub const MAX_ENTRIES: usize = 4096;
pub const MAX_ENTRY_BYTES: u64 = 20 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: u64 = 100 * 1024 * 1024;
pub const MAX_COMPRESSION_RATIO: u64 = 100;

/// Minimum decompressed size before enforcing compression ratio checks.
/// Small repetitive XML/CSS files (< 16 KiB) can legitimately compress >100:1.
const RATIO_CHECK_MIN_BYTES: u64 = 16 * 1024;

#[derive(Debug, Clone, Copy)]
pub struct ArchiveLimits {
    pub max_entries: usize,
    pub max_entry_bytes: u64,
    pub max_total_bytes: u64,
    pub max_compression_ratio: u64,
}

impl Default for ArchiveLimits {
    fn default() -> Self {
        Self {
            max_entries: MAX_ENTRIES,
            max_entry_bytes: MAX_ENTRY_BYTES,
            max_total_bytes: MAX_TOTAL_BYTES,
            max_compression_ratio: MAX_COMPRESSION_RATIO,
        }
    }
}

/// Safe lazy EPUB ZIP reader enforcing entry count, size, total quota,
/// compression-ratio, and Zip Slip checks on both headers and streamed reads.
pub struct EpubArchive {
    archive: ZipArchive<Cursor<Vec<u8>>>,
    entry_indices: HashMap<String, usize>,
    extracted_paths: HashSet<String>,
    total_extracted_bytes: u64,
    limits: ArchiveLimits,
}

impl EpubArchive {
    pub fn open(bytes: Vec<u8>) -> Result<Self, EpubError> {
        Self::open_with_limits(bytes, ArchiveLimits::default())
    }

    pub fn open_with_limits(bytes: Vec<u8>, limits: ArchiveLimits) -> Result<Self, EpubError> {
        let mut archive = ZipArchive::new(Cursor::new(bytes))
            .map_err(|e| EpubError::InvalidArchive(format!("failed to open zip: {e}")))?;

        let count = archive.len();
        if count > limits.max_entries {
            return Err(EpubError::QuotaExceeded(format!(
                "archive contains {count} entries (limit {})",
                limits.max_entries
            )));
        }

        let mut entry_indices = HashMap::with_capacity(count);

        for i in 0..count {
            let file = archive
                .by_index_raw(i)
                .map_err(|e| EpubError::InvalidArchive(format!("corrupt entry #{i}: {e}")))?;

            let raw_name = file.name().to_string();
            let is_dir = file.is_dir() || raw_name.ends_with('/');

            if is_dir {
                let trimmed = raw_name.trim_end_matches('/');
                if !trimmed.is_empty() {
                    validate_entry_path(trimmed)?;
                }
                continue;
            }

            let safe_name = validate_entry_path(&raw_name)?;

            if file.encrypted() {
                return Err(EpubError::EncryptedEntry(safe_name));
            }

            let declared_size = file.size();
            let compressed_size = file.compressed_size();

            if declared_size > limits.max_entry_bytes {
                return Err(EpubError::QuotaExceeded(format!(
                    "entry '{safe_name}' declared size {declared_size} exceeds limit {}",
                    limits.max_entry_bytes
                )));
            }

            if declared_size > RATIO_CHECK_MIN_BYTES {
                let comp = compressed_size.max(1);
                if declared_size > comp.saturating_mul(limits.max_compression_ratio) {
                    return Err(EpubError::QuotaExceeded(format!(
                        "entry '{safe_name}' compression ratio exceeds {}:1",
                        limits.max_compression_ratio
                    )));
                }
            }

            entry_indices.insert(safe_name, i);
        }

        Ok(Self {
            archive,
            entry_indices,
            extracted_paths: HashSet::new(),
            total_extracted_bytes: 0,
            limits,
        })
    }

    /// Return the validated archive entry names.
    pub fn entry_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.entry_indices.keys().cloned().collect();
        names.sort();
        names
    }

    pub fn contains(&self, path: &str) -> bool {
        validate_entry_path(path)
            .ok()
            .is_some_and(|norm| self.entry_indices.contains_key(&norm))
    }

    pub fn total_extracted_bytes(&self) -> u64 {
        self.total_extracted_bytes
    }

    /// Safely decompress an entry using `.take()` so spoofed ZIP headers
    /// can never bypass entry or total extraction quotas.
    pub fn read_entry(&mut self, path: &str) -> Result<Vec<u8>, EpubError> {
        let norm = validate_entry_path(path)?;
        let &index = self
            .entry_indices
            .get(&norm)
            .ok_or_else(|| EpubError::EntryNotFound(norm.clone()))?;

        let already_counted = self.extracted_paths.contains(&norm);
        let remaining_total = if already_counted {
            self.limits.max_entry_bytes
        } else {
            self.limits
                .max_total_bytes
                .saturating_sub(self.total_extracted_bytes)
        };

        let read_cap = self.limits.max_entry_bytes.min(remaining_total);

        let (buf, compressed_size) = {
            let file = self
                .archive
                .by_index(index)
                .map_err(|e| EpubError::InvalidArchive(format!("failed reading '{norm}': {e}")))?;

            if file.encrypted() {
                return Err(EpubError::EncryptedEntry(norm));
            }

            let compressed_size = file.compressed_size();
            let mut limited = file.take(read_cap.saturating_add(1));
            let mut buf = Vec::new();
            limited
                .read_to_end(&mut buf)
                .map_err(|e| EpubError::InvalidArchive(format!("decompress error '{norm}': {e}")))?;
            (buf, compressed_size)
        };

        let actual_size = buf.len() as u64;
        if actual_size > self.limits.max_entry_bytes {
            return Err(EpubError::QuotaExceeded(format!(
                "entry '{norm}' actual size exceeds limit {}",
                self.limits.max_entry_bytes
            )));
        }

        if !already_counted && actual_size > remaining_total {
            return Err(EpubError::QuotaExceeded(format!(
                "total extracted bytes would exceed limit {}",
                self.limits.max_total_bytes
            )));
        }

        if actual_size > RATIO_CHECK_MIN_BYTES {
            let comp = compressed_size.max(1);
            if actual_size > comp.saturating_mul(self.limits.max_compression_ratio) {
                return Err(EpubError::QuotaExceeded(format!(
                    "entry '{norm}' actual compression ratio exceeds {}:1",
                    self.limits.max_compression_ratio
                )));
            }
        }

        if !already_counted {
            self.total_extracted_bytes = self.total_extracted_bytes.saturating_add(actual_size);
            self.extracted_paths.insert(norm);
        }

        Ok(buf)
    }

    pub fn read_entry_utf8(&mut self, path: &str) -> Result<String, EpubError> {
        let bytes = self.read_entry(path)?;
        String::from_utf8(bytes)
            .map_err(|e| EpubError::InvalidArchive(format!("entry '{path}' is not valid UTF-8: {e}")))
    }
}

/// Strictly validate an archive-relative path against Zip Slip and malformed names.
pub fn validate_entry_path(raw: &str) -> Result<String, EpubError> {
    if raw.is_empty() {
        return Err(EpubError::ZipSlip("empty path".to_string()));
    }

    check_forbidden_path_syntax(raw)?;

    // Decode percent-encoding up to 2 passes to catch double-encoded traversal (%252e%252e).
    let mut decoded = raw.to_string();
    for _ in 0..2 {
        let next = percent_decode_lossy(&decoded);
        if next == decoded {
            break;
        }
        check_forbidden_path_syntax(&next)?;
        decoded = next;
    }

    let mut segments = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            return Err(EpubError::ZipSlip(format!(
                "invalid path segment in '{raw}'"
            )));
        }
        if seg == ".." {
            return Err(EpubError::ZipSlip(format!(
                "parent directory traversal in '{raw}'"
            )));
        }
        segments.push(seg);
    }

    if segments.is_empty() {
        return Err(EpubError::ZipSlip(format!("empty normalized path '{raw}'")));
    }

    Ok(segments.join("/"))
}

fn check_forbidden_path_syntax(s: &str) -> Result<(), EpubError> {
    if s.bytes().any(|b| b == 0 || b < 0x20 || b == 0x7f) {
        return Err(EpubError::ZipSlip(format!(
            "control or null byte in path '{s}'"
        )));
    }
    if s.starts_with('/') {
        return Err(EpubError::ZipSlip(format!("leading slash in path '{s}'")));
    }
    if s.contains('\\') {
        return Err(EpubError::ZipSlip(format!("backslash in path '{s}'")));
    }

    let bytes = s.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(EpubError::ZipSlip(format!("drive letter in path '{s}'")));
    }

    // Check segment-level traversal after decoding.
    for seg in s.split('/') {
        if seg == ".." {
            return Err(EpubError::ZipSlip(format!(
                "parent traversal in path '{s}'"
            )));
        }
    }

    Ok(())
}

pub(crate) fn percent_decode_lossy(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(10 + b - b'a'),
        b'A'..=b'F' => Some(10 + b - b'A'),
        _ => None,
    }
}

/// Infer a safe MIME type for an EPUB resource path.
pub fn guess_mime(path: &str) -> &'static str {
    let clean = path.split('#').next().unwrap_or(path);
    let clean = clean.split('?').next().unwrap_or(clean);
    let ext = match clean.rsplit_once('.') {
        Some((_, e)) => e.to_ascii_lowercase(),
        None => return "application/octet-stream",
    };

    match ext.as_str() {
        "xhtml" | "xht" => "application/xhtml+xml",
        "html" | "htm" => "text/html",
        "xml" | "opf" => "application/xml",
        "ncx" => "application/x-dtbncx+xml",
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "svg" | "svgz" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "ogg" | "oga" => "audio/ogg",
        "wav" => "audio/wav",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "json" => "application/json",
        "txt" => "text/plain",
        "smil" => "application/smil+xml",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    fn make_zip(entries: &[(&str, &[u8], CompressionMethod)]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut cursor);
            for (name, data, method) in entries {
                let opts = SimpleFileOptions::default().compression_method(*method);
                writer.start_file(*name, opts).unwrap();
                writer.write_all(data).unwrap();
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn opens_and_reads_valid_entries() {
        let z = make_zip(&[
            ("mimetype", b"application/epub+zip", CompressionMethod::Stored),
            (
                "OEBPS/ch1.xhtml",
                b"<html><body>Hello</body></html>",
                CompressionMethod::Deflated,
            ),
        ]);
        let mut archive = EpubArchive::open(z).unwrap();
        assert!(archive.contains("OEBPS/ch1.xhtml"));
        assert_eq!(
            archive.read_entry_utf8("OEBPS/ch1.xhtml").unwrap(),
            "<html><body>Hello</body></html>"
        );
        // Re-reading same entry should not double-count total quota.
        let first = archive.total_extracted_bytes();
        let _ = archive.read_entry("OEBPS/ch1.xhtml").unwrap();
        assert_eq!(archive.total_extracted_bytes(), first);
    }

    #[test]
    fn rejects_zip_slip_variants() {
        let bad_names = [
            "../evil.xhtml",
            "OEBPS/../../evil.xhtml",
            "%2e%2e/evil.xhtml",
            "%2E%2E/evil.xhtml",
            "%252e%252e/evil.xhtml",
            "/etc/passwd",
            "OEBPS\\evil.xhtml",
            "C:/Windows/System32/cmd.exe",
            "C:evil.xhtml",
            "OEBPS/evil\0.xhtml",
        ];

        for bad in bad_names {
            let z = make_zip(&[(bad, b"boom", CompressionMethod::Stored)]);
            let err = EpubArchive::open(z).err().expect("must reject bad path");
            assert!(
                matches!(err, EpubError::ZipSlip(_)),
                "expected ZipSlip for '{bad}', got {err:?}"
            );
        }
    }

    #[test]
    fn rejects_entry_count_limit() {
        let z = make_zip(&[
            ("a.txt", b"a", CompressionMethod::Stored),
            ("b.txt", b"b", CompressionMethod::Stored),
            ("c.txt", b"c", CompressionMethod::Stored),
        ]);
        let limits = ArchiveLimits {
            max_entries: 2,
            ..ArchiveLimits::default()
        };
        let err = EpubArchive::open_with_limits(z, limits).err().unwrap();
        assert!(matches!(err, EpubError::QuotaExceeded(_)));
    }

    #[test]
    fn rejects_zip_bomb_ratio_and_size_quota() {
        // 512 KiB of zeroes compresses extremely tightly (>> 100:1).
        let bomb = vec![0u8; 512 * 1024];
        let z = make_zip(&[("bomb.xhtml", &bomb, CompressionMethod::Deflated)]);
        let err = EpubArchive::open(z).err().unwrap();
        assert!(matches!(err, EpubError::QuotaExceeded(_)));

        // Stored entry exceeding custom max_entry_bytes.
        let payload = vec![b'x'; 2048];
        let z2 = make_zip(&[("big.xhtml", &payload, CompressionMethod::Stored)]);
        let limits = ArchiveLimits {
            max_entry_bytes: 1024,
            ..ArchiveLimits::default()
        };
        let err2 = EpubArchive::open_with_limits(z2, limits).err().unwrap();
        assert!(matches!(err2, EpubError::QuotaExceeded(_)));

        // Cumulative total quota exceeded across entries.
        let p = vec![b'a'; 700];
        let z3 = make_zip(&[
            ("1.xhtml", &p, CompressionMethod::Stored),
            ("2.xhtml", &p, CompressionMethod::Stored),
        ]);
        let total_limits = ArchiveLimits {
            max_total_bytes: 1000,
            ..ArchiveLimits::default()
        };
        let mut archive = EpubArchive::open_with_limits(z3, total_limits).unwrap();
        assert!(archive.read_entry("1.xhtml").is_ok());
        let err3 = archive.read_entry("2.xhtml").err().unwrap();
        assert!(matches!(err3, EpubError::QuotaExceeded(_)));
    }

    #[test]
    fn guesses_common_epub_mimes() {
        assert_eq!(guess_mime("OEBPS/ch1.xhtml#top"), "application/xhtml+xml");
        assert_eq!(guess_mime("fonts/noto.woff2?v=1"), "font/woff2");
        assert_eq!(guess_mime("styles/main.CSS"), "text/css");
        assert_eq!(guess_mime("toc.ncx"), "application/x-dtbncx+xml");
        assert_eq!(guess_mime("images/cover.svg"), "image/svg+xml");
        assert_eq!(guess_mime("unknown.bin"), "application/octet-stream");
    }
}
