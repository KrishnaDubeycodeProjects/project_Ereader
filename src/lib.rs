mod assets;
mod fonts;
mod geometry_export;
mod overlay_export;
mod pagination;

use std::sync::{Arc, Mutex};

use anyrender::{AntiAliasing, ImageRenderer, PaintScene};
use anyrender_vello_cpu::VelloCpuImageRenderer;
use blitz_dom::{
    BaseDocument, DocumentConfig, NodeId, UserAgentStylesheet,
    util::{Color as BlitzColor, Point},
};
use blitz_html::{HtmlDocument, HtmlProvider};
use blitz_traits::shell::{ColorScheme, Viewport};
use blitz_traits::time::Timestamp;
use kurbo::{Affine, Rect};
use peniko::Fill;
use serde::Serialize;
use wasm_bindgen::Clamped;
use wasm_bindgen::prelude::*;
use web_sys::{CanvasRenderingContext2d, HtmlCanvasElement, ImageData};

use assets::{AssetStore, MemoryNetProvider};
use fonts::build_locked_font_context;
use pagination::{PageSlice, compute_pages};

/// Clean e-publication baseline styles applied at User-Agent origin so author
/// stylesheets and inline styles retain full CSS cascade priority.
const EPUB_UA_CSS: &str = r#"
html, body {
  margin: 0;
  padding: 0;
  background-color: #fcfaf5;
  color: #262626;
  font-family: serif;
  font-size: 16px;
  line-height: 1.55;
}
body {
  padding: 32px;
}
chapter, section, article, header, footer, nav, aside, main {
  display: block;
}
h1, h2, h3, h4 {
  color: #0f172a;
  line-height: 1.25;
  margin-top: 1.1em;
  margin-bottom: 0.45em;
}
h1 { font-size: 26px; margin-top: 0.2em; }
h2 { font-size: 20px; }
h3 { font-size: 17px; }
p { margin: 0 0 0.85em 0; }
blockquote {
  margin: 0.9em 0;
  padding: 10px 14px 10px 16px;
  background-color: #f1f5f9;
  border-left: 4px solid #3b82f6;
  color: #334155;
}
.callout {
  margin: 0.9em 0;
  padding: 14px 16px;
  background-color: #fef9c3;
  border-left: 4px solid #ca8a04;
  color: #422006;
}
.callout p:last-child {
  margin-bottom: 0;
}
a {
  color: #1d4ed8;
  text-decoration: underline;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 0.9em 0;
}
th, td {
  border: 1px solid #cbd5e1;
  padding: 6px 10px;
  text-align: left;
}
th {
  background-color: #e2e8f0;
  color: #0f172a;
  font-weight: bold;
}
img, svg {
  max-width: 100%;
  height: auto;
}
hr {
  border: none;
  border-top: 1px solid #cbd5e1;
  margin: 1.2em 0;
}
"#;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineMetrics {
    pub page_width: u32,
    pub page_height: u32,
    pub render_width: u32,
    pub render_height: u32,
    pub scale: f32,
    pub zoom: f32,
    pub paginated: bool,
    pub current_page: usize,
    pub page_count: usize,
    pub scroll_y: f64,
    pub document_height: f64,
    pub title: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TocEntry {
    pub level: u8,
    pub text: String,
    pub id: Option<String>,
    pub y: f64,
    pub page_index: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HitInfo {
    pub hit: bool,
    pub node_id: Option<u64>,
    pub tag: Option<String>,
    pub id: Option<String>,
    pub href: Option<String>,
    pub cursor: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClickResult {
    pub action: String,
    pub href: Option<String>,
    pub target_page: Option<usize>,
    pub target_y: Option<f64>,
}

#[wasm_bindgen(start)]
pub fn init_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        web_sys::console::error_1(&JsValue::from_str(&info.to_string()));
    }));
}

#[wasm_bindgen]
pub struct EpubEngine {
    page_width: u32,
    page_height: u32,
    hidpi_scale: f32,
    zoom: f32,
    paginated: bool,
    current_page: usize,
    scroll_y: f64,
    document_height: f64,
    pages: Vec<PageSlice>,
    doc: Option<HtmlDocument>,
    renderer: VelloCpuImageRenderer,
    asset_store: Arc<Mutex<AssetStore>>,
    extra_fonts: Vec<Vec<u8>>,
    pixel_buf: Vec<u8>,
    prefs_sheet: Option<UserAgentStylesheet>,
    last_source: Option<(String, Option<String>, bool)>,
    bg_rgba: [u8; 4],
}

impl Default for EpubEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl EpubEngine {
    /// Creates a new deterministic e-publication engine instance.
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        let page_width = 520;
        let page_height = 680;
        let renderer = VelloCpuImageRenderer::new(page_width, page_height);
        Self {
            page_width,
            page_height,
            hidpi_scale: 1.0,
            zoom: 1.0,
            paginated: true,
            current_page: 0,
            scroll_y: 0.0,
            document_height: page_height as f64,
            pages: vec![PageSlice {
                page_index: 0,
                start_y: 0.0,
                end_y: page_height as f64,
            }],
            doc: None,
            renderer,
            asset_store: Arc::new(Mutex::new(AssetStore::default())),
            extra_fonts: Vec::new(),
            pixel_buf: Vec::new(),
            prefs_sheet: None,
            last_source: None,
            bg_rgba: [252, 250, 245, 255],
        }
    }

    /// Configures logical CSS page dimensions, HiDPI scale, and optical zoom.
    ///
    /// Changing `zoom` scales `render_width` and `render_height` along with the
    /// Blitz viewport scale factor, keeping CSS layout width invariant so text
    /// line breaks and page boundaries do not shift unexpectedly.
    pub fn set_viewport(&mut self, width: u32, height: u32, hidpi_scale: f32, zoom: f32) {
        self.page_width = width.max(100);
        self.page_height = height.max(100);
        self.hidpi_scale = hidpi_scale.clamp(0.5, 4.0);
        self.zoom = zoom.clamp(0.25, 4.0);

        let (rw, rh) = self.render_dimensions();
        self.renderer.resize(rw, rh);

        let vp = self.build_blitz_viewport();
        if let Some(ref mut doc) = self.doc {
            doc.set_viewport(vp);
        }
        self.resolve_layout();
    }

    /// Optical zoom setter that preserves text reflow and pagination boundaries.
    pub fn set_zoom(&mut self, zoom: f32) {
        self.set_viewport(self.page_width, self.page_height, self.hidpi_scale, zoom);
    }

    /// Enables or disables line-aware deterministic pagination.
    pub fn set_paginated(&mut self, paginated: bool) {
        self.paginated = paginated;
        if let Some(ref mut doc) = self.doc {
            if paginated {
                let target_y = self
                    .pages
                    .get(self.current_page)
                    .map(|p| p.start_y)
                    .unwrap_or(0.0);
                self.scroll_y = target_y;
            }
            doc.set_viewport_scroll(Point {
                x: 0.0,
                y: self.scroll_y,
            });
        }
    }

    /// Registers an additional publication font (`.ttf` / `.woff2`) into the
    /// isolated WASM font collection. If a document is already loaded, reloads
    /// it immediately so newly registered script packs re-shape & re-paginate.
    pub fn register_font(&mut self, bytes: &[u8]) {
        self.extra_fonts.push(bytes.to_vec());
        if let Some((src, base, is_xhtml)) = self.last_source.clone() {
            let _ = self.load_document(&src, base, is_xhtml);
        }
    }

    /// Live typography reflow & theme override via Stylo UA stylesheet.
    /// Adjusts `font-size`, `line-height`, `padding`, and theme palette cleanly
    /// across Stylo + Taffy + Parley + line-aware pagination.
    pub fn set_typography_prefs(
        &mut self,
        font_scale: f32,
        line_height: f32,
        margin_px: f32,
        theme: &str,
    ) {
        let fs = (16.0 * font_scale.clamp(0.65, 2.5)).round();
        let lh = line_height.clamp(1.1, 2.4);
        let pad = margin_px.clamp(8.0, 96.0).round();
        let (bg, fg, heading_fg, rgba) = match theme {
            "sepia" => ("#f4ecd8", "#3b2f1e", "#2b2012", [244, 236, 216, 255]),
            "dark" => ("#0f172a", "#e2e8f0", "#f8fafc", [15, 23, 42, 255]),
            "high-contrast" => ("#000000", "#ffffff", "#facc15", [0, 0, 0, 255]),
            _ => ("#fcfaf5", "#262626", "#0f172a", [252, 250, 245, 255]),
        };
        self.bg_rgba = rgba;
        let css = format!(
            "html, body {{ background-color: {bg} !important; color: {fg} !important; font-size: {fs}px !important; line-height: {lh:.2} !important; }} body {{ padding: {pad}px !important; }} h1, h2, h3, h4 {{ color: {heading_fg} !important; }}"
        );
        let next_sheet = UserAgentStylesheet::parse(&css);
        if let Some(ref mut doc) = self.doc {
            if let Some(prev) = self.prefs_sheet.take() {
                doc.remove_user_agent_stylesheet(&prev);
            }
            doc.add_user_agent_stylesheet(next_sheet.clone());
        }
        self.prefs_sheet = Some(next_sheet);
        self.resolve_layout();
    }

    /// Exports exact Parley word & grapheme-cluster geometry (`text.json` v2 schema)
    /// for `page_index`, enabling flat selection, highlights, search, TTS, and quota
    /// inside the unified `OverlayHost`.
    pub fn get_page_geometry(&self, page_index: usize) -> JsValue {
        let Some(ref doc) = self.doc else {
            return JsValue::NULL;
        };
        let Some(&page) = self.pages.get(page_index) else {
            return JsValue::NULL;
        };
        let geom = geometry_export::export_page_geometry(
            doc,
            page,
            self.page_width as f64,
            self.page_height as f64,
        );
        serde_wasm_bindgen::to_value(&geom).unwrap_or(JsValue::NULL)
    }

    /// Exports tight per-line hyperlinks, interactive form controls, and structured
    /// screen-reader semantics (`heading` / `list` / `table` / `figure`) for `page_index`.
    pub fn get_page_overlay_meta(&self, page_index: usize) -> JsValue {
        let Some(ref doc) = self.doc else {
            return JsValue::NULL;
        };
        let Some(&page) = self.pages.get(page_index) else {
            return JsValue::NULL;
        };
        let meta = overlay_export::export_page_overlay_meta(
            doc,
            page,
            self.page_width as f64,
            self.page_height as f64,
        );
        serde_wasm_bindgen::to_value(&meta).unwrap_or(JsValue::NULL)
    }

    /// Recovers the active page index containing `quote` after live font reflow.
    pub fn find_anchor_page(&self, quote: &str) -> i32 {
        let needle = quote.trim().to_lowercase();
        if needle.is_empty() {
            return -1;
        }
        let Some(ref doc) = self.doc else {
            return -1;
        };
        for (idx, &page) in self.pages.iter().enumerate() {
            let geom = geometry_export::export_page_geometry(
                doc,
                page,
                self.page_width as f64,
                self.page_height as f64,
            );
            let joined = geom
                .words
                .iter()
                .map(|w| w.t.as_str())
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            if joined.contains(&needle) {
                return idx as i32;
            }
        }
        -1
    }

    /// Pre-registers an asset (CSS stylesheet, PNG/JPEG/SVG/WebP image, or font)
    /// in the in-memory store for synchronous resolution during document load.
    pub fn register_asset(&mut self, url: &str, bytes: &[u8]) {
        self.asset_store.lock().unwrap().insert(url, bytes.to_vec());
    }

    /// Clears all cached assets and pending fetch requests.
    pub fn clear_assets(&mut self) {
        self.asset_store.lock().unwrap().clear();
    }

    /// Parses and loads an HTML or XHTML e-publication chapter into Blitz.
    pub fn load_document(
        &mut self,
        content: &str,
        base_url: Option<String>,
        is_xhtml: bool,
    ) -> Result<(), JsValue> {
        self.asset_store.lock().unwrap().clear_pending();

        let net_provider = Arc::new(MemoryNetProvider::new(self.asset_store.clone()));
        let font_ctx = build_locked_font_context(&self.extra_fonts);

        self.last_source = Some((content.to_string(), base_url.clone(), is_xhtml));
        let mut ua_sheets = vec![
            UserAgentStylesheet::default_sheet(),
            UserAgentStylesheet::parse(EPUB_UA_CSS),
        ];
        if let Some(ref ps) = self.prefs_sheet {
            ua_sheets.push(ps.clone());
        }
        let config = DocumentConfig {
            viewport: Some(self.build_blitz_viewport()),
            base_url: Some(
                base_url.unwrap_or_else(|| "https://epub.local/chapter.xhtml".to_string()),
            ),
            ua_stylesheets: ua_sheets,
            net_provider: Some(net_provider),
            html_parser_provider: Some(Arc::new(HtmlProvider)),
            font_ctx: Some(font_ctx),
            ..Default::default()
        };

        let doc = if is_xhtml {
            HtmlDocument::from_xml(content, config)
        } else {
            HtmlDocument::from_html(content, config)
        };

        self.doc = Some(doc);
        self.current_page = 0;
        self.scroll_y = 0.0;
        self.resolve_layout();

        Ok(())
    }

    /// Returns URLs of stylesheets, images, or fonts requested during document
    /// parsing that were not yet present in the in-memory asset store.
    pub fn get_pending_assets(&self) -> JsValue {
        let pending = self.asset_store.lock().unwrap().take_pending_urls();
        serde_wasm_bindgen::to_value(&pending).unwrap_or(JsValue::NULL)
    }

    /// Supplies bytes for a pending external asset requested by the document
    /// and re-resolves style, layout, and pagination.
    pub fn provide_asset(&mut self, url: &str, bytes: &[u8]) -> bool {
        let handlers = self
            .asset_store
            .lock()
            .unwrap()
            .take_handlers_for_asset(url, bytes.to_vec());
        let delivered = !handlers.is_empty();
        if delivered {
            let payload = blitz_traits::net::Bytes::from(bytes.to_vec());
            for (resolved_url, handler) in handlers {
                handler.bytes(resolved_url, payload.clone());
            }
            self.resolve_layout();
        }
        delivered
    }

    /// Marks a pending external asset as failed so Blitz unblocks critical CSS
    /// rendering and paints with remaining resources.
    pub fn fail_asset(&mut self, url: &str, error: &str) -> bool {
        let handlers = self.asset_store.lock().unwrap().take_handlers_only(url);
        let failed = !handlers.is_empty();
        if failed {
            for (resolved_url, handler) in handlers {
                handler.error(resolved_url, error.to_string());
            }
            self.resolve_layout();
        }
        failed
    }

    /// Marks all remaining pending external assets as failed and forces layout.
    pub fn skip_pending_assets(&mut self) {
        let handlers = self.asset_store.lock().unwrap().take_all_handlers();
        for (resolved_url, handler) in handlers {
            handler.error(resolved_url, "Skipped in offline mode".to_string());
        }
        self.resolve_layout();
    }

    /// Resolves CSS cascade, Taffy layout, Parley text shaping, and deterministic
    /// line-aware pagination.
    pub fn resolve_layout(&mut self) {
        let page_h = self.page_height as f64;
        let Some(ref mut doc) = self.doc else {
            return;
        };

        // Compute page breaks with viewport scroll at (0, 0) so all node positions
        // are pure document coordinates.
        doc.set_viewport_scroll(Point::ZERO);
        doc.resolve_frame(Timestamp::ZERO);

        if doc.has_pending_critical_resources() {
            return;
        }

        let (total_h, pages) = compute_pages(doc, page_h);
        self.document_height = total_h;
        self.pages = pages;

        if self.current_page >= self.pages.len() {
            self.current_page = self.pages.len().saturating_sub(1);
        }

        if self.paginated {
            self.scroll_y = self
                .pages
                .get(self.current_page)
                .map(|p| p.start_y)
                .unwrap_or(0.0);
        } else {
            let max_scroll = (self.document_height - page_h).max(0.0);
            self.scroll_y = self.scroll_y.clamp(0.0, max_scroll);
        }

        doc.set_viewport_scroll(Point {
            x: 0.0,
            y: self.scroll_y,
        });
    }

    /// Rasterizes the active page or scroll viewport into an RGBA8 pixel buffer.
    pub fn render_rgba(&mut self) -> Result<Vec<u8>, JsValue> {
        let (rw, rh) = self.render_dimensions();
        let total_scale = (self.hidpi_scale * self.zoom) as f64;

        // Ensure layout is settled and capture any scroll clamping applied by Blitz
        // (e.g., on the last short page where `page.start_y > doc_height - page_h`).
        let mut actual_scroll_y = self.scroll_y;
        if let Some(ref mut doc) = self.doc {
            doc.handle_messages();
            doc.set_viewport_scroll(Point {
                x: 0.0,
                y: self.scroll_y,
            });
            doc.resolve_frame(Timestamp::ZERO);
            actual_scroll_y = doc.viewport_scroll().y;
        }

        let extra_shift_px = if self.paginated {
            ((self.scroll_y - actual_scroll_y).max(0.0) * total_scale)
                .round()
                .min(rh as f64) as usize
        } else {
            0
        };

        let clip_height_px = if self.paginated {
            self.pages
                .get(self.current_page)
                .map(|p| (p.visible_height() * total_scale).min((rh as f64) - (extra_shift_px as f64)))
                .unwrap_or(rh as f64)
        } else {
            rh as f64
        };

        let doc_opt = &mut self.doc;
        let [br, bg, bb, ba] = self.bg_rgba;
        let bg_color = BlitzColor::from_rgba8(br, bg, bb, ba);

        self.renderer.render_to_vec(
            |scene| {
                // Solid paper backdrop across the entire surface
                let full_rect = Rect::new(0.0, 0.0, rw as f64, rh as f64);
                scene.fill(
                    Fill::NonZero,
                    Affine::IDENTITY,
                    bg_color,
                    None,
                    &full_rect,
                    AntiAliasing::Disabled,
                );

                if let Some(doc) = doc_opt.as_mut() {
                    let clip_top = extra_shift_px as f64;
                    let clip_bottom = (clip_top + clip_height_px).min(rh as f64);
                    let clip_rect = Rect::new(0.0, clip_top, rw as f64, clip_bottom);
                    scene.push_clip_layer(Fill::NonZero, Affine::IDENTITY, &clip_rect);
                    blitz_paint::paint_scene(scene, doc, total_scale, rw, rh, 0, 0);
                    scene.pop_layer();
                }
            },
            &mut self.pixel_buf,
        );

        unpremultiply_rgba_in_place(&mut self.pixel_buf);
        // Shift clamped final page content flush to y=0 so canvas === geometry === overlay (0.00 px drift).
        if extra_shift_px > 0 && extra_shift_px < rh as usize {
            let row_bytes = (rw as usize) * 4;
            let src_start = extra_shift_px * row_bytes;
            let src_end = (rh as usize) * row_bytes;
            if src_end <= self.pixel_buf.len() {
                self.pixel_buf.copy_within(src_start..src_end, 0);
                let tail_start = src_end - src_start;
                for px in self.pixel_buf[tail_start..src_end].chunks_exact_mut(4) {
                    px[0] = br;
                    px[1] = bg;
                    px[2] = bb;
                    px[3] = ba;
                }
            }
        }
        Ok(self.pixel_buf.clone())
    }

    /// Rasterizes the current frame and blits raw RGBA pixels onto `<canvas>`.
    pub fn render_to_canvas(&mut self, canvas_id: &str) -> Result<(), JsValue> {
        let (rw, rh) = self.render_dimensions();
        let pixels = self.render_rgba()?;

        let window = web_sys::window().ok_or("No global window")?;
        let document = window.document().ok_or("No document")?;
        let canvas = document
            .get_element_by_id(canvas_id)
            .ok_or("Canvas element not found")?
            .dyn_into::<HtmlCanvasElement>()?;

        if canvas.width() != rw {
            canvas.set_width(rw);
        }
        if canvas.height() != rh {
            canvas.set_height(rh);
        }

        let ctx = canvas
            .get_context("2d")?
            .ok_or("No 2d context")?
            .dyn_into::<CanvasRenderingContext2d>()?;

        let image_data =
            ImageData::new_with_u8_clamped_array_and_sh(Clamped(&pixels), rw, rh)?;
        ctx.put_image_data(&image_data, 0.0, 0.0)?;
        Ok(())
    }

    pub fn page_count(&self) -> usize {
        self.pages.len().max(1)
    }

    pub fn current_page(&self) -> usize {
        self.current_page
    }

    pub fn go_to_page(&mut self, page_index: usize) -> usize {
        let max_idx = self.pages.len().saturating_sub(1);
        self.current_page = page_index.min(max_idx);
        self.paginated = true;
        self.scroll_y = self
            .pages
            .get(self.current_page)
            .map(|p| p.start_y)
            .unwrap_or(0.0);
        if let Some(ref mut doc) = self.doc {
            doc.set_viewport_scroll(Point {
                x: 0.0,
                y: self.scroll_y,
            });
        }
        self.current_page
    }

    pub fn next_page(&mut self) -> usize {
        self.go_to_page(self.current_page.saturating_add(1))
    }

    pub fn prev_page(&mut self) -> usize {
        self.go_to_page(self.current_page.saturating_sub(1))
    }

    pub fn scroll_to(&mut self, y: f64) -> f64 {
        let max_scroll = (self.document_height - self.page_height as f64).max(0.0);
        self.scroll_y = y.clamp(0.0, max_scroll);
        if let Some(ref mut doc) = self.doc {
            doc.set_viewport_scroll(Point {
                x: 0.0,
                y: self.scroll_y,
            });
        }
        self.sync_page_from_scroll();
        self.scroll_y
    }

    pub fn scroll_by(&mut self, dy: f64) -> f64 {
        self.scroll_to(self.scroll_y + dy)
    }

    pub fn get_pages(&self) -> JsValue {
        serde_wasm_bindgen::to_value(&self.pages).unwrap_or(JsValue::NULL)
    }

    pub fn get_metrics(&self) -> JsValue {
        let (rw, rh) = self.render_dimensions();
        let title = self
            .doc
            .as_ref()
            .and_then(|doc| doc.find_title_node())
            .map(|n| n.text_content().trim().to_string())
            .filter(|s| !s.is_empty());

        let metrics = EngineMetrics {
            page_width: self.page_width,
            page_height: self.page_height,
            render_width: rw,
            render_height: rh,
            scale: self.hidpi_scale,
            zoom: self.zoom,
            paginated: self.paginated,
            current_page: self.current_page,
            page_count: self.page_count(),
            scroll_y: self.scroll_y,
            document_height: self.document_height,
            title,
        };
        serde_wasm_bindgen::to_value(&metrics).unwrap_or(JsValue::NULL)
    }

    /// Extracts Table of Contents entries from `h1`, `h2`, `h3` headings,
    /// including their resolved `y` offset and page index.
    pub fn get_toc(&self) -> JsValue {
        let Some(ref doc) = self.doc else {
            return serde_wasm_bindgen::to_value(&Vec::<TocEntry>::new()).unwrap_or(JsValue::NULL);
        };

        let mut entries = Vec::new();
        if let Ok(nodes) = doc.query_selector_all("h1, h2, h3") {
            for node_id in nodes {
                let Some(node) = doc.get_node(node_id) else {
                    continue;
                };
                let Some(el) = node.element_data() else {
                    continue;
                };
                let tag: &str = el.name.local.as_ref();
                let level = match tag {
                    "h1" => 1,
                    "h2" => 2,
                    "h3" => 3,
                    _ => continue,
                };
                let text = node.text_content().split_whitespace().collect::<Vec<_>>().join(" ");
                if text.is_empty() {
                    continue;
                }
                let id = el.id.as_ref().map(|a| a.to_string());
                // Convert viewport-relative absolute_position back to document Y
                let doc_y = (node.absolute_position(0.0, 0.0).y as f64 + self.scroll_y).max(0.0);
                let page_index = self.page_for_y(doc_y);
                entries.push(TocEntry {
                    level,
                    text,
                    id,
                    y: doc_y,
                    page_index,
                });
            }
        }

        serde_wasm_bindgen::to_value(&entries).unwrap_or(JsValue::NULL)
    }

    /// Performs layout hit-testing at CSS viewport coordinates `(css_x, css_y)`.
    pub fn hit_test(&self, css_x: f32, css_y: f32) -> JsValue {
        let info = self.inspect_point(css_x, css_y);
        serde_wasm_bindgen::to_value(&info).unwrap_or(JsValue::NULL)
    }

    /// Handles a click at CSS viewport coordinates `(css_x, css_y)`.
    ///
    /// - Internal `#fragment` links jump to the target element (updating page/scroll).
    /// - External/chapter `href` links return `{ action: "navigate", href }`.
    pub fn click_at(&mut self, css_x: f32, css_y: f32) -> JsValue {
        let info = self.inspect_point(css_x, css_y);
        let Some(href) = info.href else {
            return serde_wasm_bindgen::to_value(&ClickResult {
                action: "none".to_string(),
                href: None,
                target_page: None,
                target_y: None,
            })
            .unwrap_or(JsValue::NULL);
        };

        if let Some(fragment) = href.strip_prefix('#') {
            if let Some(target_y) = self.resolve_fragment_y(fragment) {
                let target_page = self.page_for_y(target_y);
                if self.paginated {
                    self.go_to_page(target_page);
                } else {
                    self.scroll_to(target_y);
                }
                return serde_wasm_bindgen::to_value(&ClickResult {
                    action: "fragment".to_string(),
                    href: Some(href),
                    target_page: Some(target_page),
                    target_y: Some(target_y),
                })
                .unwrap_or(JsValue::NULL);
            }
        }

        serde_wasm_bindgen::to_value(&ClickResult {
            action: "navigate".to_string(),
            href: Some(href),
            target_page: None,
            target_y: None,
        })
        .unwrap_or(JsValue::NULL)
    }

    /// Begins text selection at CSS viewport coordinates `(css_x, css_y)`.
    pub fn start_text_selection(&mut self, css_x: f32, css_y: f32) -> bool {
        let Some(ref mut doc) = self.doc else {
            return false;
        };
        if let Some((node_id, offset)) = doc.find_text_position(css_x, css_y) {
            doc.set_text_selection(node_id, offset, node_id, offset);
            true
        } else {
            doc.clear_text_selection();
            false
        }
    }

    /// Extends the active text selection to `(css_x, css_y)`.
    pub fn extend_text_selection(&mut self, css_x: f32, css_y: f32) -> bool {
        let Some(ref mut doc) = self.doc else {
            return false;
        };
        doc.extend_text_selection_to_point(css_x, css_y)
    }

    pub fn clear_text_selection(&mut self) {
        if let Some(ref mut doc) = self.doc {
            doc.clear_text_selection();
        }
    }

    pub fn get_selected_text(&self) -> Option<String> {
        self.doc.as_ref().and_then(|d| d.get_selected_text())
    }
}

impl EpubEngine {
    fn render_dimensions(&self) -> (u32, u32) {
        let total_scale = self.hidpi_scale * self.zoom;
        let rw = ((self.page_width as f32) * total_scale).round().max(1.0) as u32;
        let rh = ((self.page_height as f32) * total_scale).round().max(1.0) as u32;
        (rw, rh)
    }

    fn build_blitz_viewport(&self) -> Viewport {
        let (rw, rh) = self.render_dimensions();
        let mut vp = Viewport::new(rw, rh, self.hidpi_scale, ColorScheme::Light);
        vp.zoom = self.zoom;
        vp
    }

    fn page_for_y(&self, doc_y: f64) -> usize {
        for (i, page) in self.pages.iter().enumerate() {
            if doc_y >= page.start_y - 0.5 && doc_y < page.end_y - 0.5 {
                return i;
            }
        }
        self.pages.len().saturating_sub(1)
    }

    fn sync_page_from_scroll(&mut self) {
        self.current_page = self.page_for_y(self.scroll_y + 1.0);
    }

    fn resolve_fragment_y(&self, fragment: &str) -> Option<f64> {
        let doc = self.doc.as_ref()?;
        let target_id = doc.get_fragment_target(fragment)?;
        let node = doc.get_node(target_id)?;
        let doc_y = (node.absolute_position(0.0, 0.0).y as f64 + self.scroll_y).max(0.0);
        Some(doc_y)
    }

    fn inspect_point(&self, css_x: f32, css_y: f32) -> HitInfo {
        let Some(ref doc) = self.doc else {
            return HitInfo {
                hit: false,
                node_id: None,
                tag: None,
                id: None,
                href: None,
                cursor: "default".to_string(),
            };
        };

        let Some(hit) = doc.hit(css_x, css_y) else {
            return HitInfo {
                hit: false,
                node_id: None,
                tag: None,
                id: None,
                href: None,
                cursor: "default".to_string(),
            };
        };

        let element_id = doc
            .nearest_non_anonymous_ancestor(hit.node_id)
            .and_then(|nid| {
                let mut cur = Some(nid);
                while let Some(id) = cur {
                    if doc.get_node(id).is_some_and(|n| n.is_element()) {
                        return Some(id);
                    }
                    cur = doc.get_node(id).and_then(|n| n.parent);
                }
                None
            });

        let href = find_ancestor_href(doc, hit.node_id);
        let is_text = doc
            .get_node(hit.node_id)
            .is_some_and(|n| n.is_text_node() || n.element_data().is_some_and(|e| e.inline_layout_data.is_some()));

        let (tag, id) = element_id
            .and_then(|eid| doc.get_node(eid))
            .and_then(|n| n.element_data())
            .map(|el| {
                (
                    Some(el.name.local.to_string()),
                    el.id.as_ref().map(|a| a.to_string()),
                )
            })
            .unwrap_or((None, None));

        let cursor = if href.is_some() {
            "pointer".to_string()
        } else if is_text {
            "text".to_string()
        } else {
            "default".to_string()
        };

        HitInfo {
            hit: true,
            node_id: Some(hit.node_id.as_u64()),
            tag,
            id,
            href,
            cursor,
        }
    }
}

fn find_ancestor_href(doc: &BaseDocument, start_id: NodeId) -> Option<String> {
    let mut cur = Some(start_id);
    while let Some(id) = cur {
        let node = doc.get_node(id)?;
        if let Some(el) = node.element_data() {
            if el.name.local == markup5ever::local_name!("a") {
                if let Some(href) = node.attr(markup5ever::local_name!("href")) {
                    return Some(href.to_string());
                }
            }
        }
        cur = node.parent;
    }
    None
}

/// Converts premultiplied RGBA8 output from `vello_cpu` into straight RGBA8
/// required by HTML `<canvas>` `ImageData`.
fn unpremultiply_rgba_in_place(buf: &mut [u8]) {
    for px in buf.chunks_exact_mut(4) {
        let a = px[3];
        if a > 0 && a < 255 {
            let af = 255.0 / (a as f32);
            px[0] = ((px[0] as f32) * af).round().min(255.0) as u8;
            px[1] = ((px[1] as f32) * af).round().min(255.0) as u8;
            px[2] = ((px[2] as f32) * af).round().min(255.0) as u8;
        }
    }
}

/// Convenience one-shot entrypoint preserving compatibility with the original API.
#[wasm_bindgen]
pub fn render_epub(xhtml_input: &str, canvas_id: &str) -> Result<(), JsValue> {
    let window = web_sys::window().ok_or("No global window")?;
    let document = window.document().ok_or("No document")?;
    let canvas = document
        .get_element_by_id(canvas_id)
        .ok_or("Canvas not found")?
        .dyn_into::<HtmlCanvasElement>()?;

    let width = canvas.width().max(100);
    let height = canvas.height().max(100);

    let mut engine = EpubEngine::new();
    engine.set_viewport(width, height, 1.0, 1.0);
    engine.load_document(xhtml_input, None, false)?;
    engine.skip_pending_assets();
    engine.render_to_canvas(canvas_id)
}
