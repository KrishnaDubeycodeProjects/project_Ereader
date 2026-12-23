use epub_core::{
    apply_sm2_review as core_sm2_review, chapter_csp, compute_pages_from_records,
    compute_view_scale as core_compute_view_scale,
    find_best_anchor_index as core_find_best_anchor_index,
    grade_responses_json as core_grade_responses_json, guess_mime,
    hit_test_shape_eraser as core_hit_test_shape_eraser,
    hit_test_stroke_eraser as core_hit_test_stroke_eraser,
    merge_contiguous_rects_json as core_merge_contiguous_rects_json, parse_epub,
    records_from_u32_words, resolve_safe_path_with_fragment, sanitize_css as core_sanitize_css,
    simplify_stroke_rdp as core_simplify_stroke_rdp,
    validate_copy_quota as core_validate_copy_quota, EpubArchive, GEOM_WORDS_PER_RECORD,
};
use wasm_bindgen::prelude::*;

/// Rust/WASM: Computes exact view scale, integer sizer dimensions, and crisp PNG tile tier (`1x`–`4x`).
#[wasm_bindgen]
pub fn mode2_compute_view_scale(
    page_w: f64,
    page_h: f64,
    avail_w: f64,
    user_zoom: f64,
    dpr: f64,
) -> Result<JsValue, JsValue> {
    let res = core_compute_view_scale(page_w, page_h, avail_w, user_zoom, dpr);
    serde_wasm_bindgen::to_value(&res).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Rust/WASM: Strict integer copy-quota validator & subtraction (prevents NaN/overflow poisoning).
#[wasm_bindgen]
pub fn mode2_validate_copy_quota(used: f64, limit: f64, req_chars: f64) -> Result<JsValue, JsValue> {
    let u = if used.is_finite() && used >= 0.0 { used as u64 } else { 0 };
    let l = if limit.is_finite() && limit >= 0.0 { limit as u64 } else { 0 };
    let res = core_validate_copy_quota(u, l, req_chars);
    serde_wasm_bindgen::to_value(&res).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Rust/WASM: Deterministic SM-2 spaced-repetition flashcard review calculation.
#[wasm_bindgen]
pub fn mode2_sm2_review(reps: u32, interval: u32, ease: f64, rating: &str) -> Result<JsValue, JsValue> {
    let res = core_sm2_review(reps, interval, ease, rating).map_err(|e| JsValue::from_str(&e))?;
    serde_wasm_bindgen::to_value(&res).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Rust/WASM: Hit-test a normalized `[u0, v0, ...]` ink stroke against `(px, py)` in page units.
#[wasm_bindgen]
pub fn mode2_hit_test_stroke_eraser(
    px: f64,
    py: f64,
    tol: f64,
    flat_uv: &[f64],
    page_w: f64,
    page_h: f64,
) -> bool {
    core_hit_test_stroke_eraser(px, py, tol, flat_uv, page_w, page_h)
}

/// Rust/WASM: Hit-test a normalized SVG shape (`underline` | `rect` | `ellipse`) against `(px, py)`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn mode2_hit_test_shape_eraser(
    px: f64,
    py: f64,
    tol: f64,
    kind: &str,
    u0: f64,
    v0: f64,
    u1: f64,
    v1: f64,
    page_w: f64,
    page_h: f64,
) -> bool {
    core_hit_test_shape_eraser(px, py, tol, kind, u0, v0, u1, v1, page_w, page_h)
}

/// Rust/WASM: Ramer-Douglas-Peucker simplification over packed `[u, v, p, ...]` ink triples.
#[wasm_bindgen]
pub fn mode2_simplify_stroke_rdp(flat_uvp: &[f64], epsilon: f64) -> Vec<f64> {
    core_simplify_stroke_rdp(flat_uvp, epsilon)
}

/// Rust/WASM: Fuzzy Damerau-Levenshtein anchor recovery across editions & Mode 2 <-> Plan D switches.
#[wasm_bindgen]
pub fn mode2_find_best_anchor(target: &str, candidates_json: &str, min_score: f64) -> i32 {
    let Ok(cands) = serde_json::from_str::<Vec<String>>(candidates_json) else {
        return -1;
    };
    core_find_best_anchor_index(target, &cands, min_score)
}

/// Rust/WASM: Evaluates declarative workbook answer-key rules (returns JSON string, never leaks `expected`).
#[wasm_bindgen]
pub fn mode2_grade_responses(values_json: &str, answer_key_json: &str) -> Result<String, JsValue> {
    let summary = core_grade_responses_json(values_json, answer_key_json).map_err(|e| JsValue::from_str(&e))?;
    serde_json::to_string(&summary).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// Rust/WASM: Merges contiguous same-line normalized `[x, y, w, h]` highlight rects (returns JSON string).
#[wasm_bindgen]
pub fn mode2_merge_contiguous_rects(rects_json: &str) -> Result<String, JsValue> {
    let merged = core_merge_contiguous_rects_json(rects_json).map_err(|e| JsValue::from_str(&e))?;
    serde_json::to_string(&merged).map_err(|e| JsValue::from_str(&e.to_string()))
}

const MAX_GEOM_RECTS: usize = 500_000;

#[wasm_bindgen]
pub struct EpubDomCore {
    archive: Option<EpubArchive>,
    geom_buffer: Vec<u32>,
}

impl Default for EpubDomCore {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl EpubDomCore {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            archive: None,
            geom_buffer: Vec::new(),
        }
    }

    /// Open and parse an EPUB archive from raw ZIP bytes.
    /// Returns `{ title, language, dir, opfPath, spine, manifest, toc, warnings }`.
    pub fn open_epub(&mut self, bytes: &[u8]) -> Result<JsValue, JsValue> {
        let mut archive = EpubArchive::open(bytes.to_vec())
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let metadata = parse_epub(&mut archive)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.archive = Some(archive);
        serde_wasm_bindgen::to_value(&metadata)
            .map_err(|e| JsValue::from_str(&format!("serialization failed: {e}")))
    }

    /// Read raw bytes for an archive entry path (safely quota- and path-checked).
    pub fn get_entry_bytes(&mut self, path: &str) -> Result<Vec<u8>, JsValue> {
        let archive = self
            .archive
            .as_mut()
            .ok_or_else(|| JsValue::from_str("no EPUB archive is currently open"))?;
        archive
            .read_entry(path)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Guess the MIME type for a resource path.
    pub fn get_entry_mime(&self, path: &str) -> String {
        guess_mime(path).to_string()
    }

    /// Close the currently open EPUB archive and release its buffers.
    pub fn close_epub(&mut self) {
        self.archive = None;
    }

    /// Resolve a relative EPUB resource path safely against `base`.
    pub fn resolve_path(&self, base: &str, rel: &str) -> Result<String, JsValue> {
        resolve_safe_path_with_fragment(base, rel)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Sanitize chapter CSS (strips `@import`, remote `url()`/`image-set()`,
    /// `expression()`, `behavior:`, and `position: fixed`).
    pub fn sanitize_css(&self, css: &str) -> String {
        core_sanitize_css(css)
    }

    /// Return the strict Content-Security-Policy string for sandboxed chapter iframes.
    pub fn get_chapter_csp(&self) -> String {
        chapter_csp().to_string()
    }

    /// Allocate or resize the shared 32-byte-per-rect geometry buffer (`rect_count * 8` u32 words).
    /// Returns a pointer into WASM linear memory, or null if `rect_count` exceeds the safety cap.
    pub fn alloc_geom_buffer(&mut self, rect_count: usize) -> *mut u32 {
        if rect_count > MAX_GEOM_RECTS {
            return core::ptr::null_mut();
        }
        let Some(words) = rect_count.checked_mul(GEOM_WORDS_PER_RECORD) else {
            return core::ptr::null_mut();
        };
        self.geom_buffer.resize(words, 0);
        self.geom_buffer.as_mut_ptr()
    }

    /// Validate and compute pagination from the geometry buffer populated by JS.
    /// Returns `{ pageCount, totalWidth, pages: [{ pageIndex, startX, endX, rectCount, hasContent }], warnings }`.
    pub fn compute_pages_from_buffer(
        &self,
        rect_count: usize,
        page_width: f32,
        page_height: f32,
        is_rtl: bool,
    ) -> Result<JsValue, JsValue> {
        if rect_count > MAX_GEOM_RECTS {
            return Err(JsValue::from_str(&format!(
                "rect_count {rect_count} exceeds safety limit {MAX_GEOM_RECTS}"
            )));
        }
        let records = records_from_u32_words(&self.geom_buffer, rect_count)
            .map_err(JsValue::from_str)?;
        let report = compute_pages_from_records(&records, page_width, page_height, is_rtl);
        serde_wasm_bindgen::to_value(&report)
            .map_err(|e| JsValue::from_str(&format!("serialization failed: {e}")))
    }
}
