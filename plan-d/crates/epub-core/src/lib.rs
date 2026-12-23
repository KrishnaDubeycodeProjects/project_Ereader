pub mod archive;
pub mod geom;
pub mod mode2;
pub mod opf;
pub mod security;

use core::fmt;

pub use archive::{
    guess_mime, ArchiveLimits, EpubArchive, MAX_COMPRESSION_RATIO, MAX_ENTRIES, MAX_ENTRY_BYTES,
    MAX_TOTAL_BYTES,
};
pub use geom::{
    compute_pages_from_records, records_from_u32_words, GeomRecord, PageMetrics, PaginationReport,
    FLAG_ATOMIC, FLAG_HEADING, FLAG_OVERFLOW, GEOM_WORDS_PER_RECORD,
};
pub use mode2::{
    apply_sm2_review, compute_view_scale, dist_point_to_seg, find_best_anchor_index,
    grade_responses_json, hit_test_shape_eraser, hit_test_stroke_eraser,
    merge_contiguous_rects_json, simplify_stroke_rdp, validate_copy_quota, FieldGradeResult,
    GradeSummary, QuotaDecision, Sm2State, ViewScaleResult, IOS_MAX_CANVAS_PIXELS,
};
pub use opf::{
    parse_epub, parse_epub3_nav, parse_ncx, parse_opf, EpubManifestItem, EpubMetadata,
    EpubSpineItem, EpubTocItem,
};
pub use security::{chapter_csp, resolve_safe_path, resolve_safe_path_with_fragment, sanitize_css};

/// Error type returned by all `epub-core` operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EpubError {
    InvalidArchive(String),
    ZipSlip(String),
    QuotaExceeded(String),
    EntryNotFound(String),
    EncryptedEntry(String),
    XmlError(String),
    UnsafePath(String),
    InvalidInput(String),
}

impl fmt::Display for EpubError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EpubError::InvalidArchive(msg) => write!(f, "invalid archive: {msg}"),
            EpubError::ZipSlip(msg) => write!(f, "zip slip blocked: {msg}"),
            EpubError::QuotaExceeded(msg) => write!(f, "quota exceeded: {msg}"),
            EpubError::EntryNotFound(msg) => write!(f, "entry not found: {msg}"),
            EpubError::EncryptedEntry(msg) => write!(f, "encrypted entry unsupported: {msg}"),
            EpubError::XmlError(msg) => write!(f, "xml error: {msg}"),
            EpubError::UnsafePath(msg) => write!(f, "unsafe path blocked: {msg}"),
            EpubError::InvalidInput(msg) => write!(f, "invalid input: {msg}"),
        }
    }
}

impl std::error::Error for EpubError {}

/// Normalize a label using Unicode grapheme boundaries (prevents splitting Devanagari/emoji).
pub fn truncate_graphemes(s: &str, max_graphemes: usize) -> String {
    use unicode_segmentation::UnicodeSegmentation;
    let mut out = String::new();
    for (idx, g) in s.graphemes(true).enumerate() {
        if idx >= max_graphemes {
            break;
        }
        out.push_str(g);
    }
    out
}

/// Normalized similarity score in `[0.0, 1.0]` for fuzzy anchor / TOC recovery.
pub fn text_similarity(a: &str, b: &str) -> f64 {
    strsim::normalized_damerau_levenshtein(a, b)
}
