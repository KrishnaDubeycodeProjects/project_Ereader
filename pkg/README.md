# Deterministic WASM E-Publication Engine

A deterministic, embedded e-publication mini-browser written in Rust (`blitz-html`, `blitz-dom`, `blitz-paint`, `anyrender_vello_cpu`) and compiled to WebAssembly (`wasm-bindgen`).

Instead of relying on native browser layout engines or OS system fonts, the WASM engine parses HTML5/XHTML & CSS, computes every layout box and font glyph in-memory using embedded fonts, and blits raw RGBA pixels onto a passive `<canvas>`.

## Architecture

- **`src/lib.rs`**: `EpubEngine` (`wasm-bindgen` API) bridging HTML/XHTML loading, CSS cascade, viewport/zoom, text selection, hit-testing, and Vello CPU RGBA rasterization.
- **`src/fonts.rs`**: Isolated `parley::FontContext` (`system_fonts: false`) binding embedded `src/font.ttf` (and optional `.ttf`/`.woff2` runtime fonts) to all CSS generic font families.
- **`src/assets.rs`**: `MemoryNetProvider` + `AssetStore` for synchronous `data:` URI decoding and on-demand JS asset injection (stylesheets, SVG/PNG/JPEG images, fonts).
- **`src/pagination.rs`**: Line-aware deterministic pagination inspecting Parley line boxes (`block_min_coord` / `block_max_coord`) so page breaks never slice lines of text in half.
- **`sdk/epub-renderer.js`** & **`sdk/epub-renderer.d.ts`**: Drop-in ESM SDK wrapper (`createEpubReader`, `EpubReader`) managing canvas events, pointer hit-testing, text selection, zoom, pagination, and chapter/asset loading.
- **`host.html`** & **`index.html`**: Thin, browser-agnostic e-reader UI shell and live source playground.
- **`samples/`**: Multi-chapter XHTML e-publication fixtures with external CSS (`epub.css`), embedded SVG diagram (`diagram.svg`), CSS Grid, tables, blockquotes, TOC, and footnotes.
- **`tests/visual-regression.mjs`**: Automated Playwright cross-browser pixel-by-pixel verification suite.

## Build & Run

```powershell
$env:PYTHON3 = "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe"
wasm-pack build --target web --release
```

Serve locally and run cross-browser visual regression tests:

```powershell
npm test
```
