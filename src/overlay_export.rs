use blitz_dom::{BaseDocument, NodeId};
use parley::PositionedLayoutItem;
use serde::Serialize;

use crate::find_ancestor_href;
use crate::pagination::PageSlice;

/// Overlay metadata for a single Blitz page: tight per-line links, interactive form rects,
/// and structured screen-reader semantics (heading / list / table / figure / paragraph).
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PageOverlayMeta {
    pub links: Vec<OverlayLink>,
    pub forms: Vec<OverlayFormField>,
    pub semantics: Vec<SemanticNode>,
}

#[derive(Serialize, Debug, Clone)]
pub struct OverlayLink {
    pub href: String,
    pub rects: Vec<[f64; 4]>,
    pub text: String,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OverlayFormField {
    pub id: String,
    pub kind: String,
    pub rect: [f64; 4],
    pub value: String,
    pub placeholder: String,
    pub checked: bool,
    pub options: Vec<String>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SemanticNode {
    pub role: String,
    pub level: u8,
    pub text: String,
    pub rect: [f64; 4],
}

pub fn export_page_overlay_meta(
    doc: &BaseDocument,
    page: PageSlice,
    page_w: f64,
    page_h: f64,
) -> PageOverlayMeta {
    let mut links: Vec<OverlayLink> = Vec::new();
    let mut forms: Vec<OverlayFormField> = Vec::new();
    let mut semantics: Vec<SemanticNode> = Vec::new();

    if let Some(root) = doc.try_root_element() {
        walk_overlay(
            doc,
            root.id,
            page,
            page_w,
            page_h,
            &mut links,
            &mut forms,
            &mut semantics,
        );
    }

    PageOverlayMeta {
        links,
        forms,
        semantics,
    }
}

#[allow(clippy::too_many_arguments)]
fn walk_overlay(
    doc: &BaseDocument,
    node_id: NodeId,
    page: PageSlice,
    page_w: f64,
    page_h: f64,
    links: &mut Vec<OverlayLink>,
    forms: &mut Vec<OverlayFormField>,
    semantics: &mut Vec<SemanticNode>,
) {
    let Some(node) = doc.get_node(node_id) else {
        return;
    };
    if node.try_layout_data().is_none() {
        return;
    }

    let pos = node.absolute_position(0.0, 0.0);
    let layout = node.final_layout();
    let top = pos.y as f64;
    let h = layout.size.height as f64;
    let w = layout.size.width as f64;
    let on_page = h > 0.5 && top + h > page.start_y + 0.5 && top < page.end_y - 0.5;

    if let Some(el) = node.element_data() {
        let tag: &str = el.name.local.as_ref();

        // 1. Structured Semantics for screen readers (much richer than flat <p> text!)
        if on_page {
            let role_level = match tag {
                "h1" => Some(("heading", 1)),
                "h2" => Some(("heading", 2)),
                "h3" => Some(("heading", 3)),
                "h4" => Some(("heading", 4)),
                "h5" => Some(("heading", 5)),
                "h6" => Some(("heading", 6)),
                "p" => Some(("paragraph", 0)),
                "li" => Some(("listitem", 0)),
                "blockquote" => Some(("blockquote", 0)),
                "table" => Some(("table", 0)),
                "figure" => Some(("figure", 0)),
                _ => None,
            };
            if let Some((role, level)) = role_level {
                let text = collect_plain_text(doc, node_id);
                if !text.is_empty() {
                    semantics.push(SemanticNode {
                        role: role.to_string(),
                        level,
                        text,
                        rect: clip_rect(pos.x as f64, top, w, h, page, page_w, page_h),
                    });
                }
            }
        }

        // 2. Interactive form controls exported for `.exact-form-layer`
        if on_page && matches!(tag, "input" | "textarea" | "select" | "button") {
            let id = node
                .attr(markup5ever::local_name!("id"))
                .or_else(|| node.attr(markup5ever::local_name!("name")))
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("blitz-f-{}", node_id.as_u64()));
            let kind = if tag == "input" {
                node.attr(markup5ever::local_name!("type"))
                    .unwrap_or("text")
                    .to_lowercase()
            } else {
                tag.to_string()
            };
            let mut value = node
                .attr(markup5ever::local_name!("value"))
                .unwrap_or("")
                .to_string();
            if tag == "button" && value.is_empty() {
                value = collect_plain_text(doc, node_id);
            }
            let placeholder = node
                .attr(markup5ever::local_name!("placeholder"))
                .unwrap_or("")
                .to_string();
            let checked = node.attr(markup5ever::local_name!("checked")).is_some();
            let mut options = Vec::new();
            if tag == "select" {
                for &cid in &node.children {
                    if let Some(cn) = doc.get_node(cid) {
                        if let Some(cel) = cn.element_data() {
                            if cel.name.local == markup5ever::local_name!("option") {
                                let txt = collect_plain_text(doc, cid);
                                if !txt.is_empty() {
                                    options.push(txt);
                                }
                            }
                        }
                    }
                }
            }
            forms.push(OverlayFormField {
                id,
                kind,
                rect: clip_rect(pos.x as f64, top, w, h, page, page_w, page_h),
                value,
                placeholder,
                checked,
                options,
            });
        }

        // 3. Tight per-line hyperlink boxes extracted directly from Parley glyph runs!
        if let Some(ref inline_layout) = el.inline_layout_data {
            let unrounded = node.unrounded_layout();
            let content_left =
                pos.x as f64 + unrounded.padding.left as f64 + unrounded.border.left as f64;
            let content_top = top
                + unrounded.padding.top as f64
                + unrounded.border.top as f64
                + inline_layout.block_offset as f64;
            let scale = inline_layout.layout.scale() as f64;
            let inv_scale = if scale > 0.0 { 1.0 / scale } else { 1.0 };

            for line in inline_layout.layout.lines() {
                let metrics = line.metrics();
                let line_top = content_top + (metrics.block_min_coord as f64 * inv_scale);
                let line_bottom = content_top + (metrics.block_max_coord as f64 * inv_scale);
                if line_bottom <= page.start_y + 0.5 || line_top >= page.end_y - 0.5 {
                    continue;
                }
                let local_y = round2((line_top - page.start_y).max(0.0));
                let local_h = round2((line_bottom - line_top).max(2.0));

                let mut active_href: Option<String> = None;
                let mut seg_x0 = 0.0f64;
                let mut seg_x1 = 0.0f64;
                let mut seg_text = String::new();

                for item in line.items() {
                    if let PositionedLayoutItem::GlyphRun(gr) = item {
                        let href = find_ancestor_href(doc, gr.style().brush.id);
                        let rx0 = content_left + (gr.offset() as f64 * inv_scale);
                        let rx1 = rx0 + (gr.advance() as f64 * inv_scale);
                        let run_rng = gr.run().text_range();
                        let run_txt = inline_layout
                            .text
                            .get(run_rng.start..run_rng.end)
                            .unwrap_or("");
                        if href == active_href {
                            if href.is_some() {
                                seg_x1 = seg_x1.max(rx1);
                                seg_text.push_str(run_txt);
                            }
                        } else {
                            if let Some(prev_href) = active_href.take() {
                                links.push(OverlayLink {
                                    href: prev_href,
                                    rects: vec![[
                                        round2(seg_x0),
                                        local_y,
                                        round2((seg_x1 - seg_x0).max(4.0)),
                                        local_h,
                                    ]],
                                    text: seg_text.trim().to_string(),
                                });
                                seg_text.clear();
                            }
                            if let Some(new_href) = href {
                                active_href = Some(new_href);
                                seg_x0 = rx0;
                                seg_x1 = rx1;
                                seg_text.push_str(run_txt);
                            }
                        }
                    }
                }
                if let Some(prev_href) = active_href {
                    links.push(OverlayLink {
                        href: prev_href,
                        rects: vec![[
                            round2(seg_x0),
                            local_y,
                            round2((seg_x1 - seg_x0).max(4.0)),
                            local_h,
                        ]],
                        text: seg_text.trim().to_string(),
                    });
                }
            }
        }
    }

    let layout_children = node.layout_children.borrow();
    if let Some(ref lc) = *layout_children {
        for &child_id in lc.iter() {
            walk_overlay(
                doc, child_id, page, page_w, page_h, links, forms, semantics,
            );
        }
    } else {
        for &child_id in &node.children {
            walk_overlay(
                doc, child_id, page, page_w, page_h, links, forms, semantics,
            );
        }
    }
}

fn collect_plain_text(doc: &BaseDocument, node_id: NodeId) -> String {
    let mut out = String::new();
    collect_text_rec(doc, node_id, &mut out);
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn collect_text_rec(doc: &BaseDocument, node_id: NodeId, out: &mut String) {
    let Some(node) = doc.get_node(node_id) else {
        return;
    };
    if let Some(td) = node.text_data() {
        out.push_str(&td.content);
        out.push(' ');
        return;
    }
    for &cid in &node.children {
        collect_text_rec(doc, cid, out);
    }
}

fn clip_rect(
    x: f64,
    top: f64,
    w: f64,
    h: f64,
    page: PageSlice,
    page_w: f64,
    page_h: f64,
) -> [f64; 4] {
    [
        round2(x.clamp(0.0, page_w)),
        round2((top - page.start_y).clamp(0.0, page_h)),
        round2(w.clamp(1.0, page_w)),
        round2(h.clamp(1.0, page_h)),
    ]
}

#[inline]
fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}
