# Deterministic WebAssembly E-Publication Engine — Architecture & Algorithms

> **Purpose:** This document explains the entire e-publication mini-browser project twice: first at an **abstracted conceptual level** (how the system is structured and why each boundary exists), and then at the **raw implementation and algorithmic level** (exact data structures, coordinate math, rendering pipeline, pagination algorithm, and 2017 WASM MVP lowering).

---

## Part I — Full Abstracted Overview

### 1. The Core Problem & Architectural Inversion

In a traditional web e-reader, the host browser parses HTML/CSS, resolves fonts from the operating system, computes layout (Blink in Chrome/Edge, Gecko in Firefox, WebKit in Safari), and paints text directly into the DOM. Because each browser engine uses different CSS defaults, sub-pixel rounding rules, line-breaking heuristics, and OS font metrics, identical e-book markup produces shifted line wraps, cut-off words across pages, and layout regressions on older browsers or WebViews.

This project **inverts that model**:

* **The host browser becomes a passive display surface:** All HTML/XHTML parsing, CSS styling, layout, font shaping, pagination, hit-testing, and pixel rasterization happen **inside a compiled Rust WebAssembly module**.
* **The browser only receives raw RGBA pixels:** The host web page hosts a single `<canvas>` element and blits raw pixel frames computed by WASM.
* **No OS fonts, no browser CSS layout, no browser-specific hacks:** One clean HTML/CSS publication renders identically across Chrome, Edge, Firefox, Safari, and mobile WebViews.

```mermaid
flowchart LR
    A["HTML / XHTML + CSS + Assets"] --> B["MemoryNetProvider & AssetStore"]
    B --> C["blitz-html (html5ever / xml5ever)"]
    C --> D["blitz-dom (Stylo CSS + Taffy Box Layout)"]
    E["Embedded PT Serif Fonts (system_fonts = false)"] --> F["Parley Text Shaper"]
    F --> D
    D --> G["Line-Aware Paginator (compute_pages)"]
    G --> H["blitz-paint -> anyrender_vello_cpu"]
    H --> I["Straight RGBA8 Pixel Buffer"]
    I --> J["HTML5 &lt;canvas&gt; (Passive Display)"]
```

### 2. High-Level System Layers

| Layer | Files | Abstract Responsibility |
| :--- | :--- | :--- |
| **1. Font Isolation** | [src/fonts.rs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/src/fonts.rs), [src/font.ttf](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/src/font.ttf), [src/font-bold.ttf](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/src/font-bold.ttf), [src/font-italic.ttf](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/src/font-italic.ttf) | Locks text shaping to embedded open-source fonts inside the `.wasm` binary; completely disables OS font discovery. |
| **2. Asset Bridge** | [src/assets.rs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/src/assets.rs) | Bridges Blitz's synchronous/async resource requests to an in-memory store, decoding `data:` URIs inline and queuing missing CSS/SVG/image URLs for JS fetch. |
| **3. Core Engine & WASM API** | [src/lib.rs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/src/lib.rs) | Owns `EpubEngine`, manages `HtmlDocument`, viewport/zoom state, rendering via `VelloCpuImageRenderer`, hit-testing, TOC extraction, and text selection. |
| **4. Line-Aware Paginator** | [src/pagination.rs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/src/pagination.rs) | Inspects computed text line boxes and compact blocks to slice chapters into fixed-height pages without bisecting a line of text. |
| **5. Reusable JS SDK** | [sdk/epub-renderer.js](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/sdk/epub-renderer.js), [sdk/epub-renderer.d.ts](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/sdk/epub-renderer.d.ts), [sdk/package.json](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/sdk/package.json) | ES2017-compatible wrapper binding canvas mouse/wheel events, multi-round asset fetching, chapter navigation, and TypeScript types. |
| **6. Host Reader & Playground** | [host.html](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/host.html), [index.html](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/index.html) | Minimalist e-reader shell (TOC sidebar, pagination, reflow-free zoom, file/URL loader, source editor) and live editing playground. |
| **7. Portable Packager** | [scripts/pack-portable.mjs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/scripts/pack-portable.mjs), [dist/portable-epub-reader.html](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/dist/portable-epub-reader.html) | Bundles `.wasm` (Base64), JS glue, SDK, UI, and sample chapters into a single classic-script HTML file runnable directly via `file://`. |
| **8. Verification Harness** | [tests/visual-regression.mjs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/tests/visual-regression.mjs), [samples/](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/samples/chapter1.xhtml) | Launches Chromium, Chrome, Edge, Firefox, and WebKit via Playwright and asserts `0` differing RGBA pixels across every engine. |

### 3. The Five Core Guarantees (Abstract View)

1. **Deterministic Typography:** Every generic CSS font (`serif`, `sans-serif`, `monospace`, etc.) maps to embedded `PT Serif` binaries (`Regular`, `Bold`, `Italic`) with `system_fonts: false`.
2. **Deterministic Box & CSS Layout:** `blitz-dom` resolves CSS with Servo's `stylo` engine and computes Flexbox, CSS Grid, Block, and Table boxes with `taffy` + `parley`.
3. **Zero Half-Cut Words Across Pages:** Page breaks are computed from actual shaped line-box coordinates (`block_min_coord`, `block_max_coord`) rather than blind integer multiples of viewport height.
4. **Reflow-Free Optical Zoom:** Zooming scales the physical pixel buffer and Blitz's device scale factor in lockstep, keeping logical CSS layout width fixed so line breaks and page numbers never shift.
5. **Broad 2017+ Browser Reach:** `wasm-opt` lowers post-2017 WASM instructions (`bulk-memory`, `sign-ext`, `nontrapping-fptoint`) to strict 2017 WebAssembly MVP (`--mvp-features`), while JS uses ES2017-safe syntax.

---

## Part II — Raw Implementation & Algorithms

### 1. Locked-Down Font Collection (`src/fonts.rs`)

#### Problem
Parley's default `FontContext` queries host OS font databases (`DirectWrite` on Windows, `CoreText` on macOS, `Fontconfig` on Linux). Even if a document specifies `font-family: serif`, different OSes substitute different font files with different glyph advance widths and line heights.

#### Raw Implementation
1. Embed three SIL OFL `PT Serif` binaries directly into `.rodata` via `include_bytes!`:
   * `src/font.ttf` (Regular, `359,048` bytes)
   * `src/font-bold.ttf` (Bold, `339,996` bytes)
   * `src/font-italic.ttf` (Italic, `375,356` bytes)
2. In `build_locked_font_context(extra_fonts)`:
   * Construct `parley::fontique::Collection::new(CollectionOptions { shared: false, system_fonts: false })`.
   * Register `EMBEDDED_FONT_REGULAR`, `EMBEDDED_FONT_BOLD`, `EMBEDDED_FONT_ITALIC`, `blitz_dom::BULLET_FONT`, and any runtime `extra_fonts` (including `.woff`/`.woff2` decoded via `blitz-dom`'s `woff` feature).
   * Collect the `FamilyId` list returned by registering `EMBEDDED_FONT_REGULAR` and assign it to all 13 `GenericFamily` variants (`Serif`, `SansSerif`, `Monospace`, `Cursive`, `Fantasy`, `SystemUi`, `UiSerif`, `UiSansSerif`, `UiMonospace`, `UiRounded`, `Math`, `Emoji`, `FangSong`) via `collection.set_generic_families(...)`.
3. Return `FontContext { source_cache: SourceCache::new_shared(), collection }`, injected into `DocumentConfig.font_ctx`.

**Result:** Every CSS fallback path deterministically resolves to `PT Serif` (plus `BULLET_FONT` for list markers) regardless of host OS.

---

### 2. Asset Resolution State Machine & Deadlock Prevention (`src/assets.rs` + `sdk/epub-renderer.js`)

#### Why a Custom `NetProvider` Is Required
Inside `blitz-dom`, when `HtmlDocument::from_html` / `from_xml` encounters `<link rel="stylesheet">`, `<img src="...">`, CSS `@import`, or `@font-face`, it invokes `NetProvider::fetch(doc_id, request, handler)`. While `<head>` stylesheets remain unresolved, `doc.has_pending_critical_resources()` returns `true` and `doc.resolve_frame()` intentionally pauses layout to prevent unstyled flashes.

#### Raw Algorithm (`MemoryNetProvider::fetch` & `AssetStore`)
1. **Inline `data:` URLs (`request.url.scheme() == "data"`):**
   * Decoded synchronously via `DataUrl::process(&url_str)` -> `decode_to_vec()`.
   * Delivers bytes immediately via `handler.bytes(url_str, Bytes::from(bytes))` (or `handler.error(...)`).
2. **Pre-registered Store Lookup (`AssetStore::get`):**
   * Checks 4 candidate keys in order:
     1. Exact `url.as_str()`
     2. Trimmed `normalize_key(url.as_str())`
     3. Path-only `url.path()` (e.g., `/samples/epub.css`)
     4. Leading-slash-trimmed path (e.g., `samples/epub.css`)
   * If found, drops the `Mutex<AssetStore>` lock **first**, then calls `handler.bytes(url_str, payload)`.
3. **Cache Miss (`AssetStore::record_pending`):**
   * Deduplicates `url_str` in `pending_set` / `pending_urls` and stores `(url_str, handler)` in `pending_handlers`.
4. **JavaScript Multi-Round Fetch Loop (`EpubReader._resolvePendingAssets`):**
   * Runs up to `5` rounds (handling nested `@import` or `@font-face` rules discovered inside newly loaded `.css` files):
     * Calls `engine.get_pending_assets()`.
     * Fetches all pending URLs concurrently via `Promise.all(...)`.
     * **Error isolation:** `assetFetcher` errors are captured into `{ assetUrl, bytes, error }` objects *before* calling into WASM, ensuring `fail_asset` is never invoked inside an aborted WASM stack frame (`wasm-bindgen` `&mut self` aliasing protection).
     * Calls `engine.provide_asset(url, bytes)` or `engine.fail_asset(url, error)`.
5. **Critical Mutex-Drop Invariant (`provide_asset` / `fail_asset`):**
   * `AssetStore::take_handlers_for_asset` inserts the bytes into `files`, drains matching `NetHandler` boxes from `pending_handlers`, and **releases the `MutexGuard` before returning**.
   * `EpubEngine::provide_asset` then invokes `handler.bytes(...)` outside the lock. Why? Because `StylesheetHandler::bytes` parses CSS and may immediately invoke `MemoryNetProvider::fetch` on nested `@import` rules—holding the mutex across `handler.bytes` would deadlock on `std::sync::Mutex::lock()`.

---

### 3. Coordinate Spaces & Reflow-Invariant Optical Zoom (`src/lib.rs`)

#### Coordinate Definitions
Let:
* $W_{\text{css}}, H_{\text{css}}$ = logical CSS page dimensions (`page_width`, `page_height`, default `520 × 680`).
* $s_{\text{dpr}}$ = `hidpi_scale` $\in [0.5, 4.0]$.
* $z$ = optical `zoom` $\in [0.25, 4.0]$.
* $S = s_{\text{dpr}} \cdot z$ = total pixel scale factor (`total_scale`).

`EpubEngine::render_dimensions()` computes physical pixel buffer dimensions:
$$W_{\text{px}} = \max(1, \text{round}(W_{\text{css}} \cdot S)), \quad H_{\text{px}} = \max(1, \text{round}(H_{\text{css}} \cdot S))$$

`EpubEngine::build_blitz_viewport()` constructs:
```rust
let mut vp = Viewport::new(rw, rh, self.hidpi_scale, ColorScheme::Light);
vp.zoom = self.zoom;
```

#### Why Reflow Does Not Shift When Zooming
Inside `blitz-dom`, `Viewport::logical_size()` computes CSS viewport size as:
$$W_{\text{layout}} = \frac{W_{\text{px}}}{s_{\text{dpr}} \cdot z} \approx W_{\text{css}}, \quad H_{\text{layout}} = \frac{H_{\text{px}}}{s_{\text{dpr}} \cdot z} \approx H_{\text{css}}$$

Because `render_dimensions()` scales $(W_{\text{px}}, H_{\text{px}})$ proportionally with $z$, the CSS layout width $W_{\text{layout}}$ stays invariant across `50%`, `100%`, `125%`, `150%`, and `200%` zoom. Vello CPU re-rasterizes glyphs and vector borders directly at $(W_{\text{px}}, H_{\text{px}})$ without changing word wrapping or page counts.

```mermaid
sequenceDiagram
    participant JS as Host JS / SDK
    participant Engine as EpubEngine (Rust/WASM)
    participant Blitz as Blitz Document
    participant Vello as VelloCpuImageRenderer

    JS->>Engine: set_zoom(1.25)
    Engine->>Vello: resize(650, 850)
    Engine->>Blitz: set_viewport(650, 850, scale=1.0, zoom=1.25)
    Engine->>Engine: resolve_layout()
    Engine->>Blitz: set_viewport_scroll(0, 0) + resolve_frame(0)
    Engine->>Engine: compute_pages(doc, 680) -> invariant page slices
    JS->>Engine: render_rgba()
    Engine->>Blitz: set_viewport_scroll(0, slice.start_y)
    Engine->>Vello: fill paper + push_clip_layer(650, clip_h) + paint_scene(scale=1.25)
    Engine->>Engine: unpremultiply_rgba_in_place()
    Engine-->>JS: Vec<u8> RGBA8 (650 * 850 * 4 bytes)
```

---

### 4. Deterministic Line-Aware Pagination Algorithm (`src/pagination.rs`)

#### Goal
Given a laid-out `BaseDocument` and logical page height $H_{\text{css}}$, compute a strictly monotonic sequence of non-overlapping vertical slices:
$$P_i = [\text{start\_y}_i, \text{end\_y}_i), \quad \text{where } \text{end\_y}_i \le \text{start\_y}_{i+1} \text{ and } \text{end\_y}_i - \text{start\_y}_i \le H_{\text{css}}$$
such that **no text line or compact atomic block is sliced across a page boundary**.

#### Step 1 — Normalize to Document Coordinates
In `EpubEngine::resolve_layout()`:
1. Temporarily reset `doc.set_viewport_scroll(Point::ZERO)`. (Why? `Node::absolute_position(0.0, 0.0)` subtracts `scroll_offset` along ancestor chains; resetting scroll to `0` makes every node position pure document coordinates.)
2. Run `doc.resolve_frame(Timestamp::ZERO)`. If `doc.has_pending_critical_resources()` is true, return early until external stylesheets settle.

#### Step 2 — Collect Atomic Vertical Spans (`collect_spans`)
Starting at `doc.try_root_element()`, recursively traverse the layout tree:
1. **Non-layout guard:** If `node.try_layout_data().is_none()`, return immediately (`Text` and `Comment` nodes have no `LayoutData`; calling `absolute_position` or `final_layout` on them panics).
2. **Box bottom tracking:** Compute `pos = node.absolute_position(0.0, 0.0)` and `layout = node.final_layout()`. Update `max_bottom = max(max_bottom, pos.y + layout.size.height)`.
3. **Parley inline line-box extraction:** If `el.inline_layout_data` is `Some(inline_layout)`:
   * Compute the inline content box's top in CSS coordinates:
     $$\text{content\_top} = \text{pos.y} + \text{unrounded.padding.top} + \text{unrounded.border.top} + \text{inline\_layout.block\_offset}$$
   * Compute `inv_scale = 1.0 / inline_layout.layout.scale()` (since Parley stores line coordinates scaled by `viewport.scale()`).
   * For every `line` in `inline_layout.layout.lines()`:
     $$\text{line\_top} = \text{content\_top} + \text{metrics.block\_min\_coord} \cdot \text{inv\_scale}$$
     $$\text{line\_bottom} = \text{content\_top} + \text{metrics.block\_max\_coord} \cdot \text{inv\_scale}$$
     Push `AtomicSpan { top: line_top, bottom: line_bottom }` whenever `line_bottom > line_top`.
4. **Compact container & atomic replaced-element spans:**
   * `is_atomic_block`: `SpecialElementData::Image(_) | Canvas(_)` or tags `img`, `svg`, `hr`, `tr` (max snap height $0.85 \cdot H_{\text{css}}$).
   * `is_compact_container`: tags `blockquote`, `pre`, `figure` or classes `callout`, `card`, `figure-box`, `toc-box`, `footnotes`, `chapter-nav` (max snap height $0.45 \cdot H_{\text{css}}$). Keeping compact containers atomic prevents empty padding/border strips (e.g., the top border of a `.callout`) from remaining at the bottom of page $i$ when its inner `<p>` snaps to page $i+1$.
5. **Layout-child traversal:** Traverse `node.layout_children.borrow()` when `Some` (which includes `AnonymousBlock` nodes generated for mixed inline/block content), otherwise traverse `node.children`.

#### Step 3 — Total Document Height & Device-Pixel Overflow Correction
In `blitz-dom`, `scrollable_overflow()` is stored in **device pixels** ($\text{CSS px} \times S$), whereas `final_layout().size` is in CSS pixels. Therefore `compute_pages` divides `scrollable_overflow().y1` by `scale = doc.viewport().scale_f64()` on both the root element and `<body>`:
$$\text{total\_height} = \max\left(H_{\text{css}},\ \text{max\_bottom},\ \frac{\text{root.scrollable\_overflow().y1}}{S},\ \text{body.y} + \frac{\text{body.scrollable\_overflow().y1}}{S}\right)$$

#### Step 4 — Greedy Page-Break Snapping Loop
Initialize `cursor_y = 0.0`, `page_index = 0`:
1. While `cursor_y + 0.5 < total_height`:
   * `raw_end = min(cursor_y + page_h, total_height)`.
   * If `raw_end >= total_height - 0.5`, push final slice `[cursor_y, total_height]` and break.
   * Initialize `snap_end = raw_end`. Scan all `span` in `spans`:
     * A span **straddles** `raw_end` iff:
       `span.top < raw_end - 0.5` AND `span.bottom > raw_end + 0.5` AND `span.top > cursor_y + 1.0` AND `span.bottom - span.top < page_h * 0.85`.
     * Update `snap_end = min(snap_end, span.top)` (snapping upward to the topmost straddling span's top edge).
   * Forward-progress guard: `end_y = if snap_end > cursor_y + 1.0 { snap_end } else { raw_end }`.
   * Push `PageSlice { page_index, start_y: cursor_y, end_y }`.
   * Advance `cursor_y = end_y; page_index += 1` (with safety cap `page_index <= 10_000`).

**Complexity:** $O(N + K \cdot M)$ where $N$ is DOM node count, $K$ is page count, and $M$ is total atomic spans (typically $< 1\text{ ms}$ for chapter-sized XHTML documents).

#### Step 5 — Clip-Masked Painting (`render_rgba`)
When rendering page $P_i$:
1. Set `doc.set_viewport_scroll(Point { x: 0.0, y: P_i.start_y })`.
2. Fill the entire canvas buffer $(W_{\text{px}}, H_{\text{px}})$ with solid warm-paper color `#fcfaf5` (`rgba(252, 250, 245, 255)`).
3. Compute `clip_height_px = min(P_i.visible_height() * total_scale, H_px)`.
4. Push a clip rectangle `Rect::new(0.0, 0.0, W_px, clip_height_px)` via `scene.push_clip_layer(...)`, invoke `blitz_paint::paint_scene(scene, doc, total_scale, rw, rh, 0, 0)`, then `scene.pop_layer()`.

This guarantees that lines pushed onto page $i+1$ cannot peek in at the bottom margin of page $i$.

---

### 5. Rasterization & Straight RGBA8 Conversion (`src/lib.rs`)

`VelloCpuImageRenderer::render_to_vec` produces **premultiplied RGBA8** pixels in `self.pixel_buf`, whereas HTML `<canvas>` `ImageData` requires **straight (unpremultiplied) RGBA8**.

`unpremultiply_rgba_in_place(&mut self.pixel_buf)` iterates 4-byte chunks `[r, g, b, a]`:
* For `a == 0` or `a == 255`, premultiplied equals straight RGBA8 (no-op).
* For `0 < a < 255`:
  $$\alpha_f = \frac{255.0}{a}, \quad C_{\text{out}} = \min\left(255,\ \text{round}(C_{\text{in}} \cdot \alpha_f)\right)$$

---

### 6. Hit-Testing, Fragment Navigation, TOC & Text Selection

#### Pointer Coordinate Mapping (`sdk/epub-renderer.js`)
Regardless of CSS display scaling or optical zoom, DOM pointer events map to unscaled logical CSS coordinates via:
$$\text{cssX} = \frac{\text{clientX} - \text{rect.left}}{\text{rect.width}} \cdot W_{\text{css}}, \quad \text{cssY} = \frac{\text{clientY} - \text{rect.top}}{\text{rect.height}} \cdot H_{\text{css}}$$

#### Hit-Testing & Link Clicks (`inspect_point`, `click_at`)
1. `doc.hit(css_x, css_y)` performs transform- and scroll-aware hit-testing against Blitz's layout tree.
2. `find_ancestor_href(doc, hit.node_id)` walks `node.parent` links to locate the nearest `<a href="...">` ancestor.
3. Cursor hint returned to JS: `"pointer"` if `href.is_some()`, `"text"` if text/inline-root node, else `"default"`.
4. `click_at(css_x, css_y)`:
   * If `href` starts with `#`: calls `doc.get_fragment_target(fragment)`, computes `doc_y = node.absolute_position(0.0, 0.0).y + self.scroll_y`, maps to `target_page = self.page_for_y(doc_y)`, switches page/scroll, and returns `{ action: "fragment", href, targetPage, targetY }`.
   * Otherwise returns `{ action: "navigate", href }`, letting `EpubReader._handleNavigation` fetch same-origin chapters or invoke `onExternalLink`.

#### Drag-to-Select vs. Click Disambiguation (`sdk/epub-renderer.js`)
* On `mousedown`: records `(_downX, _downY)` and calls `engine.start_text_selection(x, y)` (`doc.find_text_position` + `doc.set_text_selection`).
* On `mousemove` while dragging: once Euclidean distance $\sqrt{(x - \text{downX})^2 + (y - \text{downY})^2} \ge 4\text{ CSS px}$, marks `_moved = true` and calls `engine.extend_text_selection(x, y)`, triggering a repaint (Blitz paints selection highlights using `SELECTION_COLOR`).
* On `mouseup`: if `!_moved`, clears selection and dispatches `clickAt(x, y)`.

#### Table of Contents Extraction (`get_toc`)
Runs `doc.query_selector_all("h1, h2, h3")`, extracts normalized text content, computes each heading's document `y` (`node.absolute_position(0.0, 0.0).y + self.scroll_y`), and resolves its exact `pageIndex = self.page_for_y(doc_y)`.

---

### 7. Build Optimization, 2017 WASM MVP Lowering & Single-File Portable Bundle

#### Cargo & Binaryen Lowering ([Cargo.toml](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/Cargo.toml))
Modern `rustc` emits WebAssembly post-MVP instructions (`bulk-memory` `memory.copy`/`memory.fill`, `sign-ext`, `nontrapping-float-to-int`) by default from precompiled `std`. To ensure compatibility back to **2017 WebAssembly MVP browsers** (Chrome 57+, Firefox 52+, Safari 11+, Edge 16+):
* `[profile.release]` uses `opt-level = "s"`, `lto = "thin"`, `codegen-units = 1`, `panic = "abort"`.
* `wasm-opt` runs:
  * `-Os` (size optimization)
  * `--llvm-memory-copy-fill-lowering` (lowers `memory.copy`/`memory.fill` to MVP loops)
  * `--llvm-nontrapping-fptoint-lowering` (lowers saturating float-to-int ops to MVP)
  * `--signext-lowering` (lowers sign-extension ops to MVP)
* Validated with `wasm-opt pkg/pro_bg.wasm --mvp-features -O0` (exit code `0`). Final binary: **9,805,695 bytes** raw (**3,991,511 bytes** gzipped).

#### ES2017 JS & Zero-Server Portable Packager ([scripts/pack-portable.mjs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/scripts/pack-portable.mjs))
* All JS in [sdk/epub-renderer.js](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/sdk/epub-renderer.js) and [host.html](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/host.html) avoids ES2018+/ES2020+ syntax (`?.`, `??`, `{ ...obj }`, `addEventListener(..., { signal })`).
* `pack-portable.mjs` produces [dist/portable-epub-reader.html](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/dist/portable-epub-reader.html) (`13,157,525` bytes):
  1. Strips ESM `export`/`import` statements from `pkg/pro.js` and `sdk/epub-renderer.js` into a classic `<script>` IIFE (bypassing `file://` ES module CORS blocks).
  2. Embeds `pro_bg.wasm` as Base64 and passes decoded `Uint8Array` bytes into async `__wbg_init(wasmBytes)` (which uses async `WebAssembly.instantiate`, avoiding Chromium's main-thread synchronous 8 MB `new WebAssembly.Module` cap).
  3. Wraps `window.fetch` and `assetFetcher` to serve embedded sample `.xhtml`/`.css`/`.svg` assets offline.

---

### 8. Cross-Browser Pixel Verification Harness ([tests/visual-regression.mjs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/tests/visual-regression.mjs))

The automated suite launches **Chromium**, **Google Chrome**, **Microsoft Edge**, **Mozilla Firefox**, and **WebKit** via Playwright:
1. Captures raw `ImageData` RGBA arrays directly from `<canvas id="epub-canvas">`.
2. Computes a 32-bit FNV-1a digest (`hashRgba`) and compares every pixel `(r, g, b, a)` across every browser against the Chromium baseline.
3. Verifies:
   * `chapter1_page1` (`520×680`, hash `498dbd88`)
   * `chapter1_page2` (`520×680`, hash `13573633`)
   * `chapter1_page2_zoom125` (`650×850`, hash `9b33fc7c`) — asserts page count invariance under zoom
   * `chapter2_page1` (`520×680`, hash `185fb354`) — CSS Grid + `<table>`
   * `custom_fixture` (`520×680`, hash `a4747bcf`) — inline grid/table/blockquote fixture + TOC hit-testing + fragment jump + drag text selection
   * `portable_file_url_page1` (`520×680`, hash `498dbd88`) — direct `file://` load of `dist/portable-epub-reader.html` with zero HTTP server

Across all 5 browsers (Blink, Gecko, and WebKit engines), all 6 frames verified **0 differing pixels (100.0000% identical)**.
