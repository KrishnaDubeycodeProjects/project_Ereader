use epub_core::{
    chapter_csp, compute_pages_from_records, guess_mime, parse_epub, records_from_u32_words,
    resolve_safe_path_with_fragment, sanitize_css as core_sanitize_css, EpubArchive,
    GEOM_WORDS_PER_RECORD,
};
use wasm_bindgen::prelude::*;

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
