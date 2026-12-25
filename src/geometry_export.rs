use blitz_dom::{BaseDocument, NodeId};
use parley::PositionedLayoutItem;
use serde::Serialize;

use crate::pagination::PageSlice;

/// Exact `text.json` v2 compatible schema emitted directly from Blitz + Parley.
/// Plugs straight into `OverlayHost` / `exact-backend.js` with zero translation drift.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExportedPageGeometry {
    pub version: u8,
    pub size: [f64; 2],
    pub dir: String,
    pub words: Vec<ExportedWord>,
    pub lines: Vec<ExportedLine>,
    pub figures: Vec<ExportedFigure>,
}

#[derive(Serialize, Debug, Clone)]
pub struct ExportedWord {
    pub t: String,
    pub u16: [usize; 2],
    pub r: [f64; 4],
    pub lang: String,
    pub sp: u8,
    pub wm: String,
    #[serde(rename = "srcId")]
    pub src_id: u64,
    pub clusters: Vec<[f64; 3]>,
}

#[derive(Serialize, Debug, Clone)]
pub struct ExportedLine {
    pub id: usize,
    pub dir: String,
    pub words: [usize; 2],
}

#[derive(Serialize, Debug, Clone)]
pub struct ExportedFigure {
    pub r: [f64; 4],
    pub alt: String,
}

#[derive(Clone, Debug)]
struct RawCluster {
    byte_start: usize,
    byte_end: usize,
    x: f64,
    w: f64,
    src_id: u64,
}

/// Exports exact Parley word & grapheme-cluster geometry clipped to `page`.
pub fn export_page_geometry(
    doc: &BaseDocument,
    page: PageSlice,
    page_w: f64,
    page_h: f64,
) -> ExportedPageGeometry {
    let mut words: Vec<ExportedWord> = Vec::new();
    let mut lines: Vec<ExportedLine> = Vec::new();
    let mut figures: Vec<ExportedFigure> = Vec::new();

    if let Some(root) = doc.try_root_element() {
        walk_node(doc, root.id, page, page_w, page_h, &mut words, &mut lines, &mut figures);
    }

    ExportedPageGeometry {
        version: 2,
        size: [page_w, page_h],
        dir: "ltr".to_string(),
        words,
        lines,
        figures,
    }
}

#[allow(clippy::too_many_arguments)]
fn walk_node(
    doc: &BaseDocument,
    node_id: NodeId,
    page: PageSlice,
    page_w: f64,
    page_h: f64,
    words: &mut Vec<ExportedWord>,
    lines: &mut Vec<ExportedLine>,
    figures: &mut Vec<ExportedFigure>,
) {
    let Some(node) = doc.get_node(node_id) else {
        return;
    };
    if node.try_layout_data().is_none() {
        return;
    }

    let pos = node.absolute_position(0.0, 0.0);
    let doc_y = pos.y as f64;
    let layout = node.final_layout();

    if let Some(el) = node.element_data() {
        let tag: &str = el.name.local.as_ref();
        if tag == "img" {
            let alt = node
                .attr(markup5ever::local_name!("alt"))
                .unwrap_or("")
                .trim()
                .to_string();
            let top = doc_y;
            let h = layout.size.height as f64;
            let w = layout.size.width as f64;
            if h > 1.0 && top + h > page.start_y && top < page.end_y {
                figures.push(ExportedFigure {
                    r: [
                        round2(pos.x as f64),
                        round2((top - page.start_y).max(0.0)),
                        round2(w.min(page_w)),
                        round2(h.min(page_h)),
                    ],
                    alt,
                });
            }
        }

        if let Some(ref inline_layout) = el.inline_layout_data {
            let unrounded = node.unrounded_layout();
            let content_left = pos.x as f64 + unrounded.padding.left as f64 + unrounded.border.left as f64;
            let content_top = doc_y
                + unrounded.padding.top as f64
                + unrounded.border.top as f64
                + inline_layout.block_offset as f64;
            let scale = inline_layout.layout.scale() as f64;
            let inv_scale = if scale > 0.0 { 1.0 / scale } else { 1.0 };
            let text = &inline_layout.text;

            for line in inline_layout.layout.lines() {
                let metrics = line.metrics();
                let line_top = content_top + (metrics.block_min_coord as f64 * inv_scale);
                let line_bottom = content_top + (metrics.block_max_coord as f64 * inv_scale);
                // Clip strictly to the active page slice
                if line_bottom <= page.start_y + 0.5 || line_top >= page.end_y - 0.5 {
                    continue;
                }
                let local_y = round2((line_top - page.start_y).max(0.0));
                let local_h = round2((line_bottom - line_top).max(2.0));

                let mut raw_clusters: Vec<RawCluster> = Vec::new();
                for item in line.items() {
                    if let PositionedLayoutItem::GlyphRun(gr) = item {
                        let run = gr.run();
                        let mut cursor_x = content_left + (gr.offset() as f64 * inv_scale);
                        for cluster in run.clusters() {
                            let adv = (cluster.advance() as f64) * inv_scale;
                            let rng = cluster.text_range();
                            let src_id = gr.style().brush.id.as_u64();
                            raw_clusters.push(RawCluster {
                                byte_start: rng.start,
                                byte_end: rng.end,
                                x: cursor_x,
                                w: adv,
                                src_id,
                            });
                            cursor_x += adv;
                        }
                    }
                }

                if raw_clusters.is_empty() {
                    continue;
                }

                let line_word_start = words.len();
                let mut cur_word_text = String::new();
                let mut cur_word_clusters: Vec<(usize, f64, f64)> = Vec::new();
                let mut cur_src_id: u64 = raw_clusters[0].src_id;
                let mut cur_u16_start = 0usize;
                let mut word_x0 = f64::INFINITY;
                let mut word_x1 = f64::NEG_INFINITY;

                let flush_word = |words: &mut Vec<ExportedWord>,
                                      cur_text: &mut String,
                                      cur_cls: &mut Vec<(usize, f64, f64)>,
                                      src_id: u64,
                                      u16_s: usize,
                                      x0: &mut f64,
                                      x1: &mut f64,
                                      sp: u8| {
                    if cur_text.is_empty() || !x0.is_finite() {
                        cur_text.clear();
                        cur_cls.clear();
                        *x0 = f64::INFINITY;
                        *x1 = f64::NEG_INFINITY;
                        return;
                    }
                    let u16_len = cur_text.encode_utf16().count();
                    let cls_out: Vec<[f64; 3]> = cur_cls
                        .iter()
                        .map(|(off, cx, cw)| [*off as f64, round2(*cx), round2((*cw).max(0.5))])
                        .collect();
                    words.push(ExportedWord {
                        t: cur_text.clone(),
                        u16: [u16_s, u16_s + u16_len],
                        r: [round2(*x0), local_y, round2((*x1 - *x0).max(1.0)), local_h],
                        lang: String::new(),
                        sp,
                        wm: "horizontal-tb".to_string(),
                        src_id,
                        clusters: cls_out,
                    });
                    cur_text.clear();
                    cur_cls.clear();
                    *x0 = f64::INFINITY;
                    *x1 = f64::NEG_INFINITY;
                };

                for rc in raw_clusters {
                    let slice = text.get(rc.byte_start..rc.byte_end).unwrap_or("");
                    if slice.is_empty() || slice == "\u{fffc}" {
                        continue;
                    }
                    let is_ws = slice.chars().all(|c| c.is_whitespace());
                    if is_ws {
                        if !cur_word_text.is_empty() {
                            flush_word(
                                words,
                                &mut cur_word_text,
                                &mut cur_word_clusters,
                                cur_src_id,
                                cur_u16_start,
                                &mut word_x0,
                                &mut word_x1,
                                1,
                            );
                        }
                        continue;
                    }
                    if cur_word_text.is_empty() {
                        cur_src_id = rc.src_id;
                        cur_u16_start = text[..rc.byte_start.min(text.len())].encode_utf16().count();
                    }
                    let local_u16_off = cur_word_text.encode_utf16().count();
                    cur_word_text.push_str(slice);
                    cur_word_clusters.push((local_u16_off, rc.x, rc.w));
                    word_x0 = word_x0.min(rc.x);
                    word_x1 = word_x1.max(rc.x + rc.w);
                }
                if !cur_word_text.is_empty() {
                    flush_word(
                        words,
                        &mut cur_word_text,
                        &mut cur_word_clusters,
                        cur_src_id,
                        cur_u16_start,
                        &mut word_x0,
                        &mut word_x1,
                        0,
                    );
                }
                let line_word_end = words.len();
                if line_word_end > line_word_start {
                    lines.push(ExportedLine {
                        id: lines.len(),
                        dir: "ltr".to_string(),
                        words: [line_word_start, line_word_end],
                    });
                }
            }
        }
    }

    let layout_children = node.layout_children.borrow();
    if let Some(ref lc) = *layout_children {
        for &child_id in lc.iter() {
            walk_node(doc, child_id, page, page_w, page_h, words, lines, figures);
        }
    } else {
        for &child_id in &node.children {
            walk_node(doc, child_id, page, page_w, page_h, words, lines, figures);
        }
    }
}

#[inline]
fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}
