# Deterministic E-Publication Engine (Mode 2 + Open-KFX Hybrid + Plan D)

A unified, commercially licensable (`MIT OR Apache-2.0`) EPUB rendering architecture built around a shared pure-Rust core (`plan-d/crates/epub-core`):

1. **Mode 2 (Primary Visual Mode — `mode2-poc/`, `sdk/backends/exact-backend.js`)**: One-time pinned server-side `chrome-headless-shell` pre-pagination producing per-page Vector PDFs (`pages/NNNN.pdf`), merged `book.tagged.pdf`, `text.json` v2, `forms.json`, thumbnails, and 8-layer interaction overlays (exact commit-parity `perfect-freehand` ink & shapes, flat single-alpha selection, live forms, tight per-line links, search, TTS, SM-2 flashcards).
2. **Open-KFX Hybrid (`open-kfx/` — Zero-Chromium Runtime)**: 4-crate pure-Rust workspace (`book-ir`, `svg-protect`, `reflow-ir`, `kfx-gateway`) turning Mode 2 PDFs into Kindle-style `<defs>`/`<use>` protected vector SVGs (`<text>=0`), `rkyv` zero-copy IR, bbox-only client geometry, server-gated copy/search, and instant `parley 0.14` + `harfrust 0.16` reflow over an `axum 0.8` gateway.
3. **Plan D (Accessible Reflow Fallback — `plan-d/`)**: Sandboxed host DOM reader with shared `epub-core` WASM security & ZIP quotas for EU European Accessibility Act (June 28, 2025) compliance.
4. **Plan A (Experimental WASM Engine — `src/`)**: Standalone Rust (`blitz-html`, `blitz-dom`, `blitz-paint`, `anyrender_vello_cpu`) compiled to WebAssembly (`wasm-bindgen`), using Servo's `html5ever 0.40.1` + `stylo 0.25.0`.

## Repository Layout

- **`mode2-poc/`**: Pre-pagination worker (`worker/render-book.mjs`), signed Node gateway (`gateway/server.mjs`), and multi-stage `Dockerfile`.
- **`open-kfx/`**: Self-contained zero-Chromium Rust workspace (`crates/book-ir`, `crates/svg-protect`, `crates/reflow-ir`, `crates/kfx-gateway`, `web/index.html`).
- **`plan-d/crates/epub-core/`**: Shared pure-Rust EPUB security, ZIP quotas, OPF/NAV/NCX parser, font de-obfuscation, and `mode2` math/quota/SM-2/grading module.
- **`sdk/`**: Unified client SDK (`backends/exact-backend.js`, `backends/dom-backend.js`, `epub-renderer.js`).
- **`host.html` & `index.html`**: Thin, browser-agnostic e-reader UI shell.
- **`src/` & `samples/`**: Experimental Blitz WASM engine (`font.ttf`, `font-bold.ttf` reused by `open-kfx/crates/reflow-ir`) and XHTML fixtures.
- **`tests/`**: Playwright suites including `final-mode2-suite.mjs`, `mode2-visual-parity.mjs`, and `verify-drawing-parity.mjs`.
- **Architecture Docs**: [MODE2_ARCHITECTURE_AND_ALGORITHMS.md](MODE2_ARCHITECTURE_AND_ALGORITHMS.md) (English) and [MODE2_ARCHITECTURE_AND_ALGORITHMS_HINGLISH.md](MODE2_ARCHITECTURE_AND_ALGORITHMS_HINGLISH.md) (Hinglish).

## One-Command Unified Startup (`npm start`)

```powershell
npm start
# Single origin: http://127.0.0.1:4173/?backend=exact
# Live system status: http://127.0.0.1:4173/api/system/status
```

`scripts/start-unified.mjs` automatically starts the zero-Chromium Open-KFX Rust gateway (`:4192`, if built) and the unified Mode 2 gateway (`:4173`), which reverse-proxies `/api/kfx/*` on the same origin (blocking `/private/*` with `404`). Inside the single reader toolbar, switch any book live between:
- **`Exact PDF`** — Vector PDF.js + full 8-layer SDK (default)
- **`KFX SVG`** — Open-KFX protected `<defs>`/`<use>` SVG (`<text>=0`, zero `16.7 MP` canvas cap) with exact commit-parity pen/shapes, highlights, selection, forms & links
- **`Reflow`** — Pure-Rust `parley 0.14 + harfrust 0.16` live reflow (`A−`/`A+`, `dir`-aware)
- **`Plan D`** — EU EAA accessible host-DOM fallback (`/?backend=dom`)

### Verified Test Suites
```powershell
npm run test:unified   # PASS: 5/5 engines online, KFX SVG <text>=0, pen parity over SVG, Parley reflow 8->11 lines, 0 console errors
npm run test:drawing   # PASS: pen path & Rect/Oval/Line 100% identical before/after release, 200% zoom & reload
npm run test:mode2     # PASS: 24/24 Chromium Mode 2 suite
```

> **Note:** Per-session SVG `<defs>` glyph-ID shuffling in `open-kfx` is anti-scraping deterrence, not unbreakable DRM. Keep `plan-d/` for EU EAA accessibility and shared `epub-core`.
