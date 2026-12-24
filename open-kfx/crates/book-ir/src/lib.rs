use rkyv::{Archive, Deserialize as RkyvDeserialize, Serialize as RkyvSerialize};
use rstar::{RTree, RTreeObject, AABB};
use serde::{Deserialize, Serialize};

pub const BOOK_IR_SCHEMA_VERSION: u32 = 1;

/// Stable source-content locator that survives repagination, font resizing,
/// and switching between Track A (Reflow), Track B (Vector SVG), and Plan D (EAA DOM).
#[derive(Archive, RkyvSerialize, RkyvDeserialize, Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct SourceAnchor {
    pub spine_href: String,
    pub src_id: u32,
    pub u16_start: u32,
    pub u16_end: u32,
    pub quote: String,
    pub prefix: String,
    pub suffix: String,
}

/// Authoritative word record kept strictly server-side inside `private/NNNN.text.json`
/// and `book.ir.rkyv` (never sent verbatim to clients in protected SVG mode).
#[derive(Archive, RkyvSerialize, RkyvDeserialize, Serialize, Deserialize, Debug, Clone)]
pub struct WordRecord {
    pub idx: u32,
    pub line_id: u32,
    pub src_id: u32,
    pub u16_start: u32,
    pub u16_end: u32,
    /// Normalized `[u, v, w, h]` in `[0.0 .. 1.0]` page space.
    pub bbox: [f32; 4],
    pub sp: u8,
    pub lang: String,
    pub dir: String,
    pub text: String,
}

/// Client-safe geometry record — ZERO plaintext word strings!
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ProtectedWordBox {
    pub idx: u32,
    pub line_id: u32,
    pub src_id: u32,
    pub u16_start: u32,
    pub u16_end: u32,
    pub bbox: [f32; 4],
    pub sp: u8,
    pub dir: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ProtectedPageGeometry {
    pub page_index: u32,
    pub width_px: f32,
    pub height_px: f32,
    pub dir: String,
    pub mode: String,
    pub words: Vec<ProtectedWordBox>,
}

#[derive(Archive, RkyvSerialize, RkyvDeserialize, Serialize, Deserialize, Debug, Clone)]
pub struct SemanticBlock {
    pub src_id: u32,
    /// `"h1".."h6" | "p" | "li" | "table" | "figure" | "a"`
    pub role: String,
    pub page_index: u32,
    pub word_start: u32,
    pub word_end: u32,
    pub href: Option<String>,
    pub alt: Option<String>,
}

#[derive(Archive, RkyvSerialize, RkyvDeserialize, Serialize, Deserialize, Debug, Clone)]
pub struct PageIr {
    pub index: u32,
    pub id: String,
    pub spine_href: String,
    pub width_px: f32,
    pub height_px: f32,
    pub dir: String,
    pub svg_file: String,
    pub geom_file: String,
    pub words: Vec<WordRecord>,
    pub semantics: Vec<SemanticBlock>,
}

#[derive(Archive, RkyvSerialize, RkyvDeserialize, Serialize, Deserialize, Debug, Clone)]
pub struct BookIrV1 {
    pub schema_version: u32,
    pub book_id: String,
    pub title: String,
    pub language: String,
    pub dir: String,
    pub total_chars: u64,
    pub copy_limit: u64,
    pub pages: Vec<PageIr>,
}

impl BookIrV1 {
    /// Serializes `BookIrV1` into a compact `rkyv` zero-copy binary archive.
    pub fn to_rkyv_bytes(&self) -> Result<Vec<u8>, String> {
        let aligned = rkyv::to_bytes::<rkyv::rancor::Error>(self)
            .map_err(|e| format!("rkyv serialize error: {e}"))?;
        Ok(aligned.to_vec())
    }

    /// Validates checksum/alignment invariants and accesses the archived `BookIrV1` zero-copy.
    pub fn from_rkyv_bytes(bytes: &[u8]) -> Result<Self, String> {
        let mut aligned = rkyv::util::AlignedVec::<16>::with_capacity(bytes.len());
        aligned.extend_from_slice(bytes);
        rkyv::from_bytes::<Self, rkyv::rancor::Error>(&aligned)
            .map_err(|e| format!("rkyv deserialize error: {e}"))
    }

    /// Strips all plaintext strings so clients receive only bbox coordinates for selection.
    pub fn protected_page_geometry(&self, page_index: usize) -> Option<ProtectedPageGeometry> {
        let p = self.pages.get(page_index)?;
        let words = p
            .words
            .iter()
            .map(|w| ProtectedWordBox {
                idx: w.idx,
                line_id: w.line_id,
                src_id: w.src_id,
                u16_start: w.u16_start,
                u16_end: w.u16_end,
                bbox: w.bbox,
                sp: w.sp,
                dir: w.dir.clone(),
            })
            .collect();
        Some(ProtectedPageGeometry {
            page_index: p.index,
            width_px: p.width_px,
            height_px: p.height_px,
            dir: p.dir.clone(),
            mode: "bbox-only".to_string(),
            words,
        })
    }

    /// Reconstructs authoritative text on the server strictly for the requested word indices.
    pub fn extract_selected_text(&self, page_index: usize, word_indices: &[u32]) -> Result<String, String> {
        let p = self
            .pages
            .get(page_index)
            .ok_or_else(|| format!("page_not_found: {page_index}"))?;
        let mut sorted: Vec<u32> = word_indices.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        let mut out = String::new();
        for (i, wi) in sorted.iter().enumerate() {
            let Some(w) = p.words.get(*wi as usize) else { continue };
            out.push_str(&w.text);
            if let Some(&next_wi) = sorted.get(i + 1) {
                let next_w = p.words.get(next_wi as usize);
                let line_break = next_w.is_some_and(|nw| nw.line_id != w.line_id);
                if next_wi != wi + 1 || w.sp == 1 || (line_break && !w.text.ends_with('-')) {
                    out.push(' ');
                }
            }
        }
        Ok(out)
    }

    /// Server-side literal case-insensitive search returning ONLY page + bbox coordinates.
    pub fn search_literal(&self, query: &str, max_hits: usize) -> Vec<SearchHit> {
        let q = query.trim().to_lowercase();
        if q.chars().count() < 2 {
            return Vec::new();
        }
        let mut hits = Vec::new();
        for p in &self.pages {
            for w in &p.words {
                if w.text.to_lowercase().contains(&q) {
                    hits.push(SearchHit {
                        page_index: p.index,
                        word_idx: w.idx,
                        bbox: w.bbox,
                        src_id: w.src_id,
                    });
                    if hits.len() >= max_hits {
                        return hits;
                    }
                }
            }
        }
        hits
    }

    /// Recovers a relocated anchor across repaginations using `epub_core::mode2::find_best_anchor_index`.
    pub fn recover_anchor(&self, anchor: &SourceAnchor, page_index: usize) -> Option<u32> {
        let p = self.pages.get(page_index)?;
        // Fast exact match on stable source ID + offset
        if let Some(w) = p
            .words
            .iter()
            .find(|w| w.src_id == anchor.src_id && w.u16_start == anchor.u16_start)
        {
            return Some(w.idx);
        }
        // Fuzzy fallback via shared epub-core logic
        let cands: Vec<String> = p.words.iter().map(|w| w.text.clone()).collect();
        let idx = epub_core::mode2::find_best_anchor_index(&anchor.quote, &cands, 0.55);
        if idx >= 0 {
            Some(idx as u32)
        } else {
            None
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct SearchHit {
    pub page_index: u32,
    pub word_idx: u32,
    pub bbox: [f32; 4],
    pub src_id: u32,
}

#[derive(Clone, Copy, Debug)]
struct IndexedWord {
    idx: u32,
    min_x: f32,
    min_y: f32,
    max_x: f32,
    max_y: f32,
}

impl RTreeObject for IndexedWord {
    type Envelope = AABB<[f32; 2]>;
    fn envelope(&self) -> Self::Envelope {
        AABB::from_corners([self.min_x, self.min_y], [self.max_x, self.max_y])
    }
}

/// `O(log n)` R*-tree spatial index over a page's normalized `[0..1]` word boxes.
pub struct SpatialPageIndex {
    tree: RTree<IndexedWord>,
}

impl SpatialPageIndex {
    pub fn from_words(words: &[WordRecord]) -> Self {
        let items = words
            .iter()
            .map(|w| IndexedWord {
                idx: w.idx,
                min_x: w.bbox[0],
                min_y: w.bbox[1],
                max_x: w.bbox[0] + w.bbox[2].max(0.0),
                max_y: w.bbox[1] + w.bbox[3].max(0.0),
            })
            .collect();
        Self {
            tree: RTree::bulk_load(items),
        }
    }

    pub fn hit_test(&self, u: f32, v: f32) -> Option<u32> {
        let env = AABB::from_corners([u, v], [u, v]);
        self.tree
            .locate_in_envelope_intersecting(&env)
            .next()
            .map(|w| w.idx)
    }

    pub fn box_select(&self, min_u: f32, min_v: f32, max_u: f32, max_v: f32) -> Vec<u32> {
        let env = AABB::from_corners([min_u.min(max_u), min_v.min(max_v)], [min_u.max(max_u), min_v.max(max_v)]);
        let mut out: Vec<u32> = self
            .tree
            .locate_in_envelope_intersecting(&env)
            .map(|w| w.idx)
            .collect();
        out.sort_unstable();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_book() -> BookIrV1 {
        let words = vec![
            WordRecord {
                idx: 0, line_id: 0, src_id: 101, u16_start: 0, u16_end: 5,
                bbox: [0.1, 0.1, 0.12, 0.04], sp: 1, lang: "en".into(), dir: "ltr".into(), text: "Hello".into(),
            },
            WordRecord {
                idx: 1, line_id: 0, src_id: 101, u16_start: 6, u16_end: 11,
                bbox: [0.24, 0.1, 0.14, 0.04], sp: 0, lang: "en".into(), dir: "ltr".into(), text: "World".into(),
            },
        ];
        BookIrV1 {
            schema_version: BOOK_IR_SCHEMA_VERSION,
            book_id: "sample".into(),
            title: "Sample".into(),
            language: "en".into(),
            dir: "ltr".into(),
            total_chars: 11,
            copy_limit: 50,
            pages: vec![PageIr {
                index: 0,
                id: "0001".into(),
                spine_href: "ch1.xhtml".into(),
                width_px: 520.0,
                height_px: 680.0,
                dir: "ltr".into(),
                svg_file: "pages/0001.svg".into(),
                geom_file: "pages/0001.geom.json".into(),
                words,
                semantics: vec![SemanticBlock {
                    src_id: 101, role: "p".into(), page_index: 0, word_start: 0, word_end: 2, href: None, alt: None,
                }],
            }],
        }
    }

    #[test]
    fn rkyv_roundtrip_and_zero_plaintext_leak() {
        let book = sample_book();
        let bytes = book.to_rkyv_bytes().unwrap();
        let decoded = BookIrV1::from_rkyv_bytes(&bytes).unwrap();
        assert_eq!(decoded.book_id, "sample");
        assert_eq!(decoded.pages[0].words.len(), 2);

        let geom = decoded.protected_page_geometry(0).unwrap();
        let geom_json = serde_json::to_string(&geom).unwrap();
        assert!(!geom_json.contains("Hello"), "plaintext leaked into geometry JSON");
        assert!(!geom_json.contains("World"), "plaintext leaked into geometry JSON");
        assert_eq!(decoded.extract_selected_text(0, &[0, 1]).unwrap(), "Hello World");
    }

    #[test]
    fn spatial_index_hits_and_box_selects() {
        let book = sample_book();
        let idx = SpatialPageIndex::from_words(&book.pages[0].words);
        assert_eq!(idx.hit_test(0.15, 0.12), Some(0));
        assert_eq!(idx.hit_test(0.30, 0.12), Some(1));
        assert_eq!(idx.hit_test(0.80, 0.80), None);
        assert_eq!(idx.box_select(0.05, 0.05, 0.45, 0.20), vec![0, 1]);
    }

    #[test]
    fn anchor_recovers_exact_then_fuzzy() {
        let book = sample_book();
        let a = SourceAnchor {
            spine_href: "ch1.xhtml".into(), src_id: 101, u16_start: 6, u16_end: 11,
            quote: "World".into(), prefix: "Hello ".into(), suffix: "".into(),
        };
        assert_eq!(book.recover_anchor(&a, 0), Some(1));
        let fuzzy = SourceAnchor { src_id: 999, u16_start: 0, u16_end: 5, quote: "Wrold".into(), ..a };
        assert_eq!(book.recover_anchor(&fuzzy, 0), Some(1));
    }
}
