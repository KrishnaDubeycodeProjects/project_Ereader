# Mode 2 Unified E-Publication Engine

A deterministic, commercially licensable (`MIT OR Apache-2.0`) EPUB 2/3 pre-pagination and reading platform built around **Mode 2 (Vector PDF.js)**, a shared pure-Rust core (**`plan-d/crates/epub-core`**), and the optional zero-Chromium **Open-KFX Hybrid** Rust gateway (**`open-kfx/`**).

> **Blitz WASM (`src/*.rs`, `pkg/pro*`), `scripts/pack-portable.mjs`, `dist/portable-epub-reader.html`, and the Plan D UI switcher have been removed.** `plan-d/crates/epub-core/` and `pkg/dom/` remain strictly as the shared Rust/WASM security, archive, quota, SM-2, and grading core.

## Active Architecture

1. **Mode 2 (Primary Reader — `mode2-poc/`, `sdk/backends/exact-backend.js`)**:
   - One-time pinned `chrome-headless-shell` pre-pagination produces slim per-page Vector PDFs (`pages/NNNN.pdf`), deterministically merged `book.tagged.pdf` (`SOURCE_DATE_EPOCH`), `text.json` v2 word + grapheme geometry, `forms.json`, thumbnails, and server-only `search-index.json`.
   - Client displays crisp vector PDFs via Mozilla `pdfjs-dist` (viewport-tiled deep zoom past `16.7 MP` up to `1000%`) in both **Paginated** and **Uniform-Width Scroll** modes — zero cross-browser EPUB CSS divergence and zero visible on-page watermark text.
   - Unified overlay stack: flat single-alpha selection (including mixed LTR/RTL runs), tight per-line hyperlinks, commit-parity `perfect-freehand` ink & shapes (`z:7` above forms), live workbook controls + server grading (`private/answer-key.json`), signed HTTP `206` `<audio>`/`<video>`/`<track>` streaming, search (`Ctrl+F`), TTS, dictionary, SM-2 flashcards, bookmarks, and notes.
   - **EPUB JS policy (`BLOCK_EPUB_JS`)**: default `0` runs page-load EPUB `<script>` inside the **air-gapped** worker (external network requests remain aborted; JS-drawn `<canvas>` graphics are preserved via `data-prepag-drawn="1"`). Set `BLOCK_EPUB_JS=1` to strip and block scripts for untrusted third-party uploads.
2. **Open-KFX Hybrid (`open-kfx/` — Zero-Chromium Rust Service)**:
   - 4-crate Rust workspace (`book-ir`, `svg-protect`, `reflow-ir`, `kfx-gateway`) converting Mode 2 PDFs into Kindle-style `<defs>`/`<use>` protected vector SVGs (`<text>=0`), `rkyv` IR, and `parley 0.14` + `harfrust 0.16` reflow behind `/api/kfx/*`.
3. **Shared Rust/WASM Core (`plan-d/crates/epub-core/`, `pkg/dom/`)**:
   - Archive safety (ZIP entry/byte/ratio quotas, Zip-Slip rejection), OPF 2/3 + NAV/NCX XML parsing (`quick-xml`, XXE-safe), IDPF/Adobe font de-obfuscation, CSS sanitization, copy quota, declarative grading, and SM-2 spaced repetition (exact JS/Rust parity verified across 20 vectors).

## Repository Layout

- **`mode2-poc/gateway/server.mjs`**: Hardened Node streaming gateway (fail-fast prod secrets, `UPLOAD_API_KEY`, atomic `.staging-*` → `.bak-*` upload swap, `/healthz` + `/readyz`, per-IP rate limits, HSTS/headers/`Secure` cookies, HMAC-signed URLs, HTTP `206` Range streaming for PDFs and `media/`).
- **`mode2-poc/worker/render-book.mjs`**: Air-gapped CDP pre-pagination worker (`SOURCE_DATE_EPOCH`, `sha256Pdf`, `<epub:switch>`, single-image cover fit, FXL viewport inheritance, drawn `<canvas>` detection, `BLOCK_EPUB_JS`).
- **`mode2-poc/Dockerfile`**: Multi-stage Linux worker image (`rust-builder`, `node-builder`, `debian:bookworm-slim` runtime, required `CFT_SHA256`, `HEALTHCHECK`).
- **`open-kfx/`**: Standalone pure-Rust zero-Chromium workspace (reuses `src/font.ttf` and `src/font-bold.ttf`).
- **`plan-d/crates/epub-core/`**: Shared Rust EPUB & Mode 2 logic (`23/23` unit tests passing).
- **`sdk/`**: Client viewer (`backends/exact-backend.js`, `epub-renderer.js`, plus `backends/dom-backend.js` only if explicitly requested via `?backend=dom`).
- **`scripts/`**: `start-unified.mjs`, `repair-artifacts.mjs`, `serve.mjs` (hardened static server).
- **`docs/DEPLOYMENT_RUNBOOK.md`**: Production env vars, TLS/headers, probes, rate limits, backup/rollback, Docker digest pinning, and security boundary.
- **Architecture Docs**: [MODE2_ARCHITECTURE_AND_ALGORITHMS.md](MODE2_ARCHITECTURE_AND_ALGORITHMS.md) (English) and [MODE2_ARCHITECTURE_AND_ALGORITHMS_HINGLISH.md](MODE2_ARCHITECTURE_AND_ALGORITHMS_HINGLISH.md) (Hinglish).
- **CI**: `.github/workflows/ci.yml`.

## Quick Start

```powershell
npm start
# Reader: http://127.0.0.1:4173/?backend=exact
# Health: http://127.0.0.1:4173/healthz  |  Readiness: http://127.0.0.1:4173/readyz
```

`npm start` (`scripts/start-unified.mjs`) launches the Open-KFX Rust gateway (`:4192`, if built) and the Mode 2 gateway (`:4173`), proxying `/api/kfx/*` on the same origin while blocking `/private/*` (`404`, including double-encoded traversal attempts).

## Verified Checks

```powershell
npm test                                                # PASS: verify-unified-system + verify-drawing-parity (0 console errors)
npm run test:mode2                                      # PASS: 24/24 Chromium Mode 2 suite
node tests/mode2-visual-parity.mjs                      # PASS: 12/12 (4 books × Chromium, Firefox, WebKit incl. Scroll Mode)
cargo test --manifest-path plan-d/crates/epub-core/Cargo.toml  # PASS: 23/23 Rust unit tests
```

## Security & Scope Notes

- **Copy quota ≠ hardware DRM:** Mode 2 delivers plaintext `text.json` to power selection and search; server copy quotas and watermarks are audit/friction controls, not unbreakable DRM. See [docs/DEPLOYMENT_RUNBOOK.md](docs/DEPLOYMENT_RUNBOOK.md#7-honest-security-boundary-drm--copy-quota).
- **Click-driven EPUB JS:** Page-load JS runs in the worker (`BLOCK_EPUB_JS=0`) and bakes into the PDF; button-click JS handlers cannot repaint a static PDF in the browser (use `forms.json` + server-side `private/answer-key.json` grading for quizzes).
- **Other current limits:** `.smil` media-overlay playback sync is not implemented yet; MathML `√` radical bars render cleanly but aren't copied as text nodes by Chromium; `pdf-lib` `copyPages()` strips PDF structure/tag trees when merging `book.tagged.pdf`.
