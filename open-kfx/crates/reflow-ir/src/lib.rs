use parley::fontique::{Blob, Collection, CollectionOptions, GenericFamily};
use parley::{FontContext, Layout, LayoutContext, PositionedLayoutItem, StyleProperty};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// Embedded PT Serif Regular & Bold (SIL OFL) so reflow line-breaking is 100% deterministic
/// and never depends on host OS fonts (identical across Windows, Linux, macOS, Chrome, Safari, Firefox).
static PT_SERIF_REGULAR: &[u8] = include_bytes!("../../../../src/font.ttf");
static PT_SERIF_BOLD: &[u8] = include_bytes!("../../../../src/font-bold.ttf");

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ReflowLine {
    pub line_index: usize,
    pub y: f32,
    pub height: f32,
    pub baseline: f32,
    pub width: f32,
    pub text_start: usize,
    pub text_end: usize,
    pub text: String,
    pub runs: usize,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ReflowResult {
    pub font_size: f32,
    pub max_width: f32,
    pub total_height: f32,
    pub line_count: usize,
    pub shaped_once: bool,
    pub lines: Vec<ReflowLine>,
}

/// KFX-style Track A Reflow Engine powered by `parley 0.14` + `harfrust` (pure-Rust HarfBuzz).
///
/// Key property:
/// - Shapes a chapter/paragraph ONCE into a `parley::Layout`
/// - Re-runs line-breaking instantaneously at ANY `(font_size, width)` while preserving
///   exact byte/char ranges so highlights and reading locations never drift!
pub struct ReflowEngine {
    font_cx: FontContext,
    layout_cx: LayoutContext<()>,
}

impl ReflowEngine {
    pub fn new_locked() -> Self {
        let mut collection = Collection::new(CollectionOptions {
            shared: false,
            system_fonts: false,
        });
        let registered = collection.register_fonts(Blob::new(Arc::new(PT_SERIF_REGULAR) as _), None);
        collection.register_fonts(Blob::new(Arc::new(PT_SERIF_BOLD) as _), None);
        let family_ids: Vec<_> = registered.into_iter().map(|(id, _)| id).collect();
        if !family_ids.is_empty() {
            collection.set_generic_families(GenericFamily::Serif, family_ids.iter().copied());
            collection.set_generic_families(GenericFamily::SansSerif, family_ids.iter().copied());
            collection.set_generic_families(GenericFamily::SystemUi, family_ids.iter().copied());
        }
        Self {
            font_cx: FontContext {
                collection,
                source_cache: Default::default(),
            },
            layout_cx: LayoutContext::new(),
        }
    }

    /// Builds a reusable `parley::Layout` once, then breaks lines at `max_width`.
    /// Call `reflow_widths()` to demonstrate shaping once and breaking across multiple widths.
    pub fn reflow_text(&mut self, text: &str, font_size: f32, max_width: f32, line_height: f32) -> ReflowResult {
        let fs = font_size.clamp(10.0, 48.0);
        let mw = max_width.clamp(140.0, 1200.0);
        let lh = line_height.clamp(1.0, 2.5);
        let mut builder = self.layout_cx.ranged_builder(&mut self.font_cx, text, 1.0, true);
        builder.push_default(StyleProperty::FontSize(fs));
        builder.push_default(StyleProperty::LineHeight(parley::LineHeight::FontSizeRelative(lh)));
        let mut layout: Layout<()> = builder.build(text);
        layout.break_all_lines(Some(mw));
        Self::extract_lines(&layout, text, fs, mw, true)
    }

    /// Shapes `text` ONCE and returns deterministic line breaks across multiple container widths
    /// without re-shaping — exact KFX Enhanced Typesetting separation of shaping vs breaking.
    pub fn reflow_multi_width(&mut self, text: &str, font_size: f32, widths: &[f32]) -> Vec<ReflowResult> {
        let fs = font_size.clamp(10.0, 48.0);
        let mut builder = self.layout_cx.ranged_builder(&mut self.font_cx, text, 1.0, true);
        builder.push_default(StyleProperty::FontSize(fs));
        builder.push_default(StyleProperty::LineHeight(parley::LineHeight::FontSizeRelative(1.42)));
        let mut layout: Layout<()> = builder.build(text);
        widths
            .iter()
            .map(|&w| {
                let mw = w.clamp(140.0, 1200.0);
                layout.break_all_lines(Some(mw));
                Self::extract_lines(&layout, text, fs, mw, true)
            })
            .collect()
    }

    fn extract_lines(layout: &Layout<()>, text: &str, fs: f32, mw: f32, shaped_once: bool) -> ReflowResult {
        let mut lines = Vec::new();
        let mut y_acc = 0.0f32;
        for (idx, line) in layout.lines().enumerate() {
            let m = line.metrics();
            let rng = line.text_range();
            let slice = text.get(rng.start..rng.end).unwrap_or("").trim_end().to_string();
            let runs = line
                .items()
                .filter(|it| matches!(it, PositionedLayoutItem::GlyphRun(_)))
                .count();
            lines.push(ReflowLine {
                line_index: idx,
                y: y_acc,
                height: m.line_height,
                baseline: m.baseline,
                width: m.advance,
                text_start: rng.start,
                text_end: rng.end,
                text: slice,
                runs,
            });
            y_acc += m.line_height;
        }
        ReflowResult {
            font_size: fs,
            max_width: mw,
            total_height: layout.height(),
            line_count: lines.len(),
            shaped_once,
            lines,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shapes_once_and_reflows_deterministically_across_widths() {
        let mut eng = ReflowEngine::new_locked();
        let para = "Every publisher wants identical line breaks across Chrome, Firefox, and Safari without CSS hacks, while keeping instant font resizing and stable highlight anchors.";
        let res = eng.reflow_multi_width(para, 18.0, &[260.0, 420.0, 640.0]);
        assert_eq!(res.len(), 3);
        assert!(res[0].line_count > res[1].line_count, "narrower width must produce more lines");
        assert!(res[1].line_count >= res[2].line_count, "wider width must not exceed narrower line count");
        // Verify deterministic repeatability
        let r2 = eng.reflow_text(para, 18.0, 420.0, 1.42);
        assert_eq!(res[1].line_count, r2.line_count);
        assert_eq!(res[1].lines[0].text, r2.lines[0].text);
    }
}
