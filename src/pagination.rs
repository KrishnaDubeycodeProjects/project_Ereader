use blitz_dom::node::SpecialElementData;
use blitz_dom::{BaseDocument, NodeId};
use serde::Serialize;

/// A single deterministic page slice in CSS pixels.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct PageSlice {
    pub page_index: usize,
    pub start_y: f64,
    pub end_y: f64,
}

impl PageSlice {
    pub fn visible_height(&self) -> f64 {
        (self.end_y - self.start_y).max(0.0)
    }
}

/// Atomic vertical span `(top, bottom)` in document CSS coordinates that should
/// not be split across a page boundary whenever possible.
#[derive(Debug, Clone, Copy)]
struct AtomicSpan {
    top: f64,
    bottom: f64,
}

/// Computes deterministic, line-aware page boundaries for the laid-out document.
///
/// Any text line or compact replaced element (image, SVG, HR) that would be
/// sliced in half at `cursor_y + page_height` pushes the page break cleanly
/// upward to its top edge, ensuring no half-cut glyphs appear at page borders.
pub fn compute_pages(doc: &BaseDocument, page_height: f64) -> (f64, Vec<PageSlice>) {
    let page_h = page_height.max(1.0);
    let scale = doc.viewport().scale_f64().max(0.0001);
    let mut spans: Vec<AtomicSpan> = Vec::new();
    let mut max_bottom: f64 = 0.0;

    if let Some(root) = doc.try_root_element() {
        collect_spans(doc, root.id, page_h, &mut spans, &mut max_bottom);
        let root_h = root.final_layout().size.height as f64;
        // `scrollable_overflow` in blitz-dom is stored in device pixels, so divide by viewport scale
        let overflow_h = root.scrollable_overflow().y1 / scale;
        max_bottom = max_bottom.max(root_h).max(overflow_h);
    }

    if let Some(body) = doc.find_body_node() {
        let pos = body.absolute_position(0.0, 0.0);
        let body_bottom = pos.y as f64 + body.final_layout().size.height as f64;
        let overflow_bottom = pos.y as f64 + (body.scrollable_overflow().y1 / scale);
        max_bottom = max_bottom.max(body_bottom).max(overflow_bottom);
    }

    let total_height = max_bottom.max(page_h);

    let mut pages = Vec::new();
    let mut cursor_y: f64 = 0.0;
    let mut page_index: usize = 0;

    while cursor_y + 0.5 < total_height {
        let raw_end = (cursor_y + page_h).min(total_height);

        if raw_end >= total_height - 0.5 {
            pages.push(PageSlice {
                page_index,
                start_y: cursor_y,
                end_y: total_height,
            });
            break;
        }

        // Find the topmost atomic span that straddles `raw_end`
        let mut snap_end = raw_end;
        for span in &spans {
            let span_h = span.bottom - span.top;
            // Only snap around spans smaller than 85% of a page so oversized blocks still paginate
            if span_h > 0.0
                && span_h < page_h * 0.85
                && span.top < raw_end - 0.5
                && span.bottom > raw_end + 0.5
                && span.top > cursor_y + 1.0
            {
                if span.top < snap_end {
                    snap_end = span.top;
                }
            }
        }

        // Guarantee strictly forward progress even in pathological layouts
        let end_y = if snap_end > cursor_y + 1.0 {
            snap_end
        } else {
            raw_end
        };

        pages.push(PageSlice {
            page_index,
            start_y: cursor_y,
            end_y,
        });

        cursor_y = end_y;
        page_index += 1;

        // Safety cap against degenerate zero-progress loops
        if page_index > 10_000 {
            break;
        }
    }

    if pages.is_empty() {
        pages.push(PageSlice {
            page_index: 0,
            start_y: 0.0,
            end_y: total_height.min(page_h),
        });
    }

    (total_height, pages)
}

fn collect_spans(
    doc: &BaseDocument,
    node_id: NodeId,
    page_h: f64,
    spans: &mut Vec<AtomicSpan>,
    max_bottom: &mut f64,
) {
    let Some(node) = doc.get_node(node_id) else {
        return;
    };

    // Text and comment nodes do not have layout_data (calling absolute_position/final_layout panics on them)
    if node.try_layout_data().is_none() {
        return;
    }

    // Document-relative origin (note: absolute_position subtracts scroll_offset, so add viewport scroll back if needed;
    // since we normalize or compute with viewport_scroll = (0,0) when paginating, it's exact document coordinates)
    let pos = node.absolute_position(0.0, 0.0);
    let layout = node.final_layout();
    let node_top = pos.y as f64;
    let node_bottom = node_top + layout.size.height as f64;

    if layout.size.height > 0.0 {
        *max_bottom = max_bottom.max(node_bottom);
    }

    if let Some(el) = node.element_data() {
        // Collect individual Parley line boxes for inline roots
        if let Some(ref inline_layout) = el.inline_layout_data {
            let unrounded = node.unrounded_layout();
            let content_top = pos.y as f64
                + unrounded.padding.top as f64
                + unrounded.border.top as f64
                + inline_layout.block_offset as f64;
            let scale = inline_layout.layout.scale() as f64;
            let inv_scale = if scale > 0.0 { 1.0 / scale } else { 1.0 };

            for line in inline_layout.layout.lines() {
                let metrics = line.metrics();
                let line_top = content_top + (metrics.block_min_coord as f64 * inv_scale);
                let line_bottom = content_top + (metrics.block_max_coord as f64 * inv_scale);
                if line_bottom > line_top {
                    spans.push(AtomicSpan {
                        top: line_top,
                        bottom: line_bottom,
                    });
                    *max_bottom = max_bottom.max(line_bottom);
                }
            }
        }

        // Keep compact atomic replaced blocks and styled callout/quote/card boxes intact
        let tag: &str = el.name.local.as_ref();
        let class_attr = el
            .attrs
            .iter()
            .find(|a| {
                let name: &str = a.name.local.as_ref();
                name == "class"
            })
            .map(|a| a.value.as_ref())
            .unwrap_or("");
        let style_attr = el
            .attrs
            .iter()
            .find(|a| {
                let name: &str = a.name.local.as_ref();
                name == "style"
            })
            .map(|a| a.value.as_ref())
            .unwrap_or("");
        let style_low = style_attr.to_ascii_lowercase();
        let has_break_avoid = style_low.contains("break-inside:avoid")
            || style_low.contains("break-inside: avoid")
            || style_low.contains("page-break-inside:avoid")
            || style_low.contains("page-break-inside: avoid");
        let is_compact_container = has_break_avoid
            || matches!(tag, "blockquote" | "pre" | "figure" | "h1" | "h2" | "h3")
            || class_attr.split_whitespace().any(|c| {
                matches!(
                    c,
                    "callout" | "card" | "figure-box" | "toc-box" | "footnotes" | "chapter-nav"
                )
            });
        let is_atomic_block = matches!(
            el.special_data,
            SpecialElementData::Image(_) | SpecialElementData::Canvas(_)
        ) || matches!(tag, "img" | "svg" | "hr" | "tr");

        let max_snap_h = if is_compact_container {
            page_h * 0.45
        } else {
            page_h * 0.85
        };

        if (is_atomic_block || is_compact_container)
            && layout.size.height > 0.0
            && (layout.size.height as f64) < max_snap_h
        {
            spans.push(AtomicSpan {
                top: node_top,
                bottom: node_bottom,
            });
        }
    }

    let layout_children = node.layout_children.borrow();
    if let Some(ref lc) = *layout_children {
        for &child_id in lc.iter() {
            collect_spans(doc, child_id, page_h, spans, max_bottom);
        }
    } else {
        for &child_id in &node.children {
            collect_spans(doc, child_id, page_h, spans, max_bottom);
        }
    }
}
