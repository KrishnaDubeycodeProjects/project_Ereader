use serde::Serialize;

pub const GEOM_WORDS_PER_RECORD: usize = 8;
pub const MAX_PAGES: usize = 10_000;
const EPS: f32 = 0.5;

pub const FLAG_HEADING: u32 = 1 << 0;
pub const FLAG_ATOMIC: u32 = 1 << 1;
pub const FLAG_OVERFLOW: u32 = 1 << 2;

/// Fixed 32-byte binary geometry record shared across the JS ↔ WASM boundary.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GeomRecord {
    pub node_id: u32,
    pub text_start_u16: u32,
    pub text_end_u16: u32,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub flags: u32,
}

const _: () = assert!(core::mem::size_of::<GeomRecord>() == 32);
const _: () = assert!(core::mem::align_of::<GeomRecord>() == 4);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PageMetrics {
    pub page_index: usize,
    pub start_x: f32,
    pub end_x: f32,
    pub rect_count: usize,
    pub has_content: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PaginationReport {
    pub page_count: usize,
    pub total_width: f32,
    pub pages: Vec<PageMetrics>,
    pub warnings: Vec<String>,
}

/// Decode packed `u32` words (8 words per record) into typed `GeomRecord` values safely.
pub fn records_from_u32_words(words: &[u32], rect_count: usize) -> Result<Vec<GeomRecord>, &'static str> {
    let needed = rect_count
        .checked_mul(GEOM_WORDS_PER_RECORD)
        .ok_or("geometry buffer size overflow")?;
    if needed > words.len() {
        return Err("geometry buffer shorter than requested rect_count");
    }

    let mut out = Vec::with_capacity(rect_count);
    for chunk in words[..needed].chunks_exact(GEOM_WORDS_PER_RECORD) {
        out.push(GeomRecord {
            node_id: chunk[0],
            text_start_u16: chunk[1],
            text_end_u16: chunk[2],
            x: f32::from_bits(chunk[3]),
            y: f32::from_bits(chunk[4]),
            w: f32::from_bits(chunk[5]),
            h: f32::from_bits(chunk[6]),
            flags: chunk[7],
        });
    }
    Ok(out)
}

/// Validate page geometry from column layout rects, detect and clamp empty trailing
/// phantom columns, and emit diagnostic warnings for orphaned/straddling/invalid rects.
pub fn compute_pages_from_records(
    records: &[GeomRecord],
    page_width: f32,
    page_height: f32,
    is_rtl: bool,
) -> PaginationReport {
    let mut warnings = Vec::new();

    if !page_width.is_finite() || page_width <= 0.0 || !page_height.is_finite() || page_height <= 0.0
    {
        let safe_w = if page_width.is_finite() && page_width > 0.0 {
            page_width
        } else {
            0.0
        };
        warnings.push("Invalid page dimensions; clamped to 1 page.".to_string());
        return PaginationReport {
            page_count: 1,
            total_width: safe_w,
            pages: vec![PageMetrics {
                page_index: 0,
                start_x: 0.0,
                end_x: safe_w,
                rect_count: 0,
                has_content: false,
            }],
            warnings,
        };
    }

    let mut valid: Vec<&GeomRecord> = Vec::with_capacity(records.len());
    let mut skipped_non_finite = 0usize;
    let mut skipped_empty = 0usize;

    for r in records {
        if !(r.x.is_finite() && r.y.is_finite() && r.w.is_finite() && r.h.is_finite()) {
            skipped_non_finite += 1;
            continue;
        }
        if r.w <= 0.0 || r.h <= 0.0 {
            skipped_empty += 1;
            continue;
        }
        valid.push(r);
    }

    if skipped_non_finite > 0 {
        warnings.push(format!("Ignored {skipped_non_finite} NaN/infinite rect(s)."));
    }
    if skipped_empty > 0 {
        warnings.push(format!("Ignored {skipped_empty} zero-size rect(s)."));
    }

    if valid.is_empty() {
        warnings.push("No visible content rects found.".to_string());
        return PaginationReport {
            page_count: 1,
            total_width: page_width,
            pages: vec![PageMetrics {
                page_index: 0,
                start_x: 0.0,
                end_x: page_width,
                rect_count: 0,
                has_content: false,
            }],
            warnings,
        };
    }

    let rtl_negative = is_rtl && valid.iter().any(|r| r.x < -EPS);
    if !is_rtl && valid.iter().any(|r| r.x < -EPS) {
        warnings.push("Detected negative X rect(s) in LTR layout.".to_string());
    }

    let span = |r: &GeomRecord| -> (f32, f32) {
        if rtl_negative {
            let start = (-(r.x + r.w)).max(0.0);
            let end = (-r.x).max(start);
            (start, end)
        } else {
            let start = r.x.max(0.0);
            let end = (r.x + r.w).max(start);
            (start, end)
        }
    };

    let mut max_end = 0.0f32;
    for r in &valid {
        let (_, end) = span(r);
        if end > max_end {
            max_end = end;
        }
    }

    let raw_last_idx = ((max_end - EPS).max(0.0) / page_width).floor() as usize;
    let clamped_cap = if raw_last_idx >= MAX_PAGES {
        warnings.push(format!("Page count exceeded cap ({MAX_PAGES}); clamped."));
        MAX_PAGES - 1
    } else {
        raw_last_idx
    };

    let mut pages: Vec<PageMetrics> = (0..=clamped_cap)
        .map(|i| {
            let (start_x, end_x) = if rtl_negative {
                (-((i + 1) as f32 * page_width), -(i as f32 * page_width))
            } else {
                (i as f32 * page_width, (i + 1) as f32 * page_width)
            };
            PageMetrics {
                page_index: i,
                start_x,
                end_x,
                rect_count: 0,
                has_content: false,
            }
        })
        .collect();

    let mut straddling_count = 0usize;
    let mut overflow_y_count = 0usize;
    let mut page_has_only_heading = vec![true; pages.len()];
    let mut page_has_heading = vec![false; pages.len()];

    for r in &valid {
        let (start, end) = span(r);
        let first_col = (((start + EPS) / page_width).floor() as usize).min(clamped_cap);
        let last_col = (((end - EPS).max(start) / page_width).floor() as usize).min(clamped_cap);

        if last_col > first_col {
            straddling_count += 1;
        }
        if r.y < -2.0 || r.y + r.h > page_height + 2.0 || (r.flags & FLAG_OVERFLOW) != 0 {
            overflow_y_count += 1;
        }

        let is_heading = (r.flags & FLAG_HEADING) != 0;
        for col in first_col..=last_col {
            pages[col].rect_count += 1;
            pages[col].has_content = true;
            if is_heading {
                page_has_heading[col] = true;
            } else {
                page_has_only_heading[col] = false;
            }
        }
    }

    // Detect and clamp empty trailing phantom columns.
    let mut clamped_phantom = 0usize;
    while pages.len() > 1 && !pages.last().is_some_and(|p| p.has_content) {
        pages.pop();
        clamped_phantom += 1;
    }
    if clamped_phantom > 0 {
        warnings.push(format!(
            "Clamped {clamped_phantom} empty trailing phantom column(s)."
        ));
    }

    let empty_interior = pages.iter().filter(|p| !p.has_content).count();
    if empty_interior > 0 {
        warnings.push(format!("Detected {empty_interior} empty interior page(s)."));
    }

    if straddling_count > 0 {
        warnings.push(format!(
            "{straddling_count} rect(s) straddle a column boundary."
        ));
    }

    if overflow_y_count > 0 {
        warnings.push(format!(
            "{overflow_y_count} rect(s) exceed vertical page bounds."
        ));
    }

    // Flag orphaned headings (a page with only heading rect(s) and another page following it).
    for i in 0..pages.len().saturating_sub(1) {
        if pages[i].has_content && page_has_heading[i] && page_has_only_heading[i] {
            warnings.push(format!("Page {i} contains an orphaned heading."));
        }
    }

    let page_count = pages.len();
    let total_width = page_count as f32 * page_width;

    PaginationReport {
        page_count,
        total_width,
        pages,
        warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f32, y: f32, w: f32, h: f32, flags: u32) -> GeomRecord {
        GeomRecord {
            node_id: 1,
            text_start_u16: 0,
            text_end_u16: 10,
            x,
            y,
            w,
            h,
            flags,
        }
    }

    #[test]
    fn geom_record_is_exactly_32_bytes() {
        assert_eq!(core::mem::size_of::<GeomRecord>(), 32);
        assert_eq!(core::mem::align_of::<GeomRecord>(), 4);
    }

    #[test]
    fn computes_pages_and_clamps_phantom_trailing_column() {
        let records = vec![
            rect(10.0, 20.0, 200.0, 18.0, 0),
            rect(10.0, 44.0, 220.0, 18.0, 0),
            // Empty page 1 (520..1040)
            // Page 2 (1040..1560) has content
            rect(1060.0, 20.0, 180.0, 18.0, 0),
            // Subpixel rounding past page 2 (1560.2) should NOT create phantom page 3.
            rect(1550.0, 44.0, 10.2, 18.0, 0),
        ];

        let report = compute_pages_from_records(&records, 520.0, 680.0, false);
        assert_eq!(report.page_count, 3);
        assert_eq!(report.total_width, 1560.0);
        assert!(report.pages[0].has_content);
        assert_eq!(report.pages[0].rect_count, 2);
        assert!(!report.pages[1].has_content);
        assert!(report.pages[2].has_content);
        assert!(report.warnings.iter().any(|w| w.contains("empty interior")));
    }

    #[test]
    fn clamps_empty_trailing_page_when_straddling_gap_is_ignored() {
        // Explicit word-decoded test matching JS -> WASM ABI.
        let r0 = rect(0.0, 10.0, 100.0, 20.0, FLAG_HEADING);
        let r1 = rect(500.0, 10.0, 30.0, 20.0, 0); // straddles 520 boundary
        let r2 = rect(10.0, 700.0, 100.0, 20.0, 0); // vertical overflow on page 0

        let mut words = Vec::new();
        for r in [r0, r1, r2] {
            words.extend_from_slice(&[
                r.node_id,
                r.text_start_u16,
                r.text_end_u16,
                r.x.to_bits(),
                r.y.to_bits(),
                r.w.to_bits(),
                r.h.to_bits(),
                r.flags,
            ]);
        }

        let decoded = records_from_u32_words(&words, 3).unwrap();
        let report = compute_pages_from_records(&decoded, 520.0, 680.0, false);
        assert_eq!(report.page_count, 2);
        assert!(report.warnings.iter().any(|w| w.contains("straddle")));
        assert!(report.warnings.iter().any(|w| w.contains("vertical")));
    }

    #[test]
    fn handles_nan_zero_size_and_empty_inputs_safely() {
        let records = vec![
            rect(f32::NAN, 0.0, 50.0, 20.0, 0),
            rect(10.0, 10.0, 0.0, 20.0, 0),
            rect(10.0, 10.0, 50.0, 0.0, 0),
            rect(f32::INFINITY, 10.0, 50.0, 20.0, 0),
        ];

        let report = compute_pages_from_records(&records, 520.0, 680.0, false);
        assert_eq!(report.page_count, 1);
        assert!(!report.pages[0].has_content);
        assert!(report.warnings.iter().any(|w| w.contains("NaN/infinite")));
        assert!(report.warnings.iter().any(|w| w.contains("zero-size")));
        assert!(report.warnings.iter().any(|w| w.contains("No visible")));
    }

    #[test]
    fn handles_rtl_negative_coordinates() {
        let records = vec![
            rect(-400.0, 10.0, 300.0, 20.0, 0), // page 0 [-520, 0]
            rect(-900.0, 10.0, 200.0, 20.0, 0), // page 1 [-1040, -520]
        ];

        let report = compute_pages_from_records(&records, 520.0, 680.0, true);
        assert_eq!(report.page_count, 2);
        assert_eq!(report.pages[0].start_x, -520.0);
        assert_eq!(report.pages[0].end_x, 0.0);
        assert_eq!(report.pages[1].start_x, -1040.0);
        assert_eq!(report.pages[1].end_x, -520.0);
    }

    #[test]
    fn flags_orphaned_heading_page() {
        let records = vec![
            rect(10.0, 20.0, 200.0, 24.0, FLAG_HEADING),
            rect(530.0, 20.0, 200.0, 18.0, 0),
        ];
        let report = compute_pages_from_records(&records, 520.0, 680.0, false);
        assert_eq!(report.page_count, 2);
        assert!(report.warnings.iter().any(|w| w.contains("orphaned heading")));
    }
}
