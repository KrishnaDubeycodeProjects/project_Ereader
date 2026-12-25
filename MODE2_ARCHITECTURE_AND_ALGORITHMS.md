# Mode 2 Unified E-Publication Engine — Architecture & Algorithms

> **Scope:** Matches the **current live codebase only** (Blitz WASM, `scripts/pack-portable.mjs`, `dist/portable-epub-reader.html`, and the Plan D UI switcher have been removed). Companion guides: [README.md](README.md), [docs/DEPLOYMENT_RUNBOOK.md](docs/DEPLOYMENT_RUNBOOK.md), and [MODE2_ARCHITECTURE_AND_ALGORITHMS_HINGLISH.md](MODE2_ARCHITECTURE_AND_ALGORITHMS_HINGLISH.md).

---

## 1. Architecture Overview

Mode 2 eliminates cross-browser EPUB layout divergence by moving HTML/CSS layout, font shaping, and pagination **out of the end user's browser** onto a **pinned server-side `chrome-headless-shell` worker**, while serving static slim **Vector PDFs** (`pages/NNNN.pdf`) and rich interactive overlay metadata through a hardened Node gateway backed by a shared pure-Rust/WASM core (`plan-d/crates/epub-core`).

```mermaid
flowchart LR
    A["EPUB 2/3 Upload\n(<= 64 MB, optional UPLOAD_API_KEY)"] --> B["Gateway staging\n(.staging-<id>-<rand>)\nRust epub-core WASM\nZIP quotas, OPF/NAV/NCX,\nIDPF/Adobe font de-obfuscation,\nFXL cover inheritance, media/ copy"]
    B --> C["Air-gapped worker\n(render-book.mjs + chrome-headless-shell)\nRemote requests 100% aborted,\nBLOCK_EPUB_JS=0 (page-load JS),\n<epub:switch>, drawn <canvas> keep,\ncover fit, SOURCE_DATE_EPOCH"]
    C --> D["Atomic swap into artifacts/<id>\npages/NNNN.pdf + sha256Pdf\nmerged book.tagged.pdf\ntext.json v2 + forms.json + thumb.webp\nsearch-index.json + media/"]
    D --> E["Hardened Mode 2 Gateway (:4173)\nHMAC TTL URLs, HTTP 206 Range,\nrate limits, HSTS/CSP/headers,\n/healthz & /readyz, grading, SM-2"]
    E --> F["exact-backend.js Client\nPDF.js viewport-tiled deep zoom\nUniform Scroll width\n8-layer overlays (no visible watermark)"]
    D -.-> G["open-kfx/ Rust Gateway (:4192)\n<defs>/<use> SVG (<text>=0)\nrkyv IR + parley/harfrust reflow\nproxied via /api/kfx/*"]
```

### Active Components

| Layer | Files | Responsibility |
| :--- | :--- | :--- |
| **Shared Rust/WASM Core** | `plan-d/crates/epub-core/src/` (`archive.rs`, `opf.rs`, `security.rs`, `geom.rs`, `mode2.rs`), `pkg/dom/epub_dom_bg.wasm` | ZIP-bomb/Zip-slip quotas, XXE-safe `quick-xml` OPF 2/3 + NAV/NCX parsing, CSS sanitization, copy quota, declarative grading, SM-2 scheduler (`23/23` unit tests). |
| **Pre-Pag CLI** | `mode2-poc/crates/prepag-cli/` | Standalone Rust publisher ingestion binary compiled inside `mode2-poc/Dockerfile`. |
| **Air-Gapped Worker** | `mode2-poc/worker/render-book.mjs` | Runs pinned `chrome-headless-shell` with strict `context.route` air-gap, extracts `text.json` v2 + `forms.json` + links, preserves drawn `<canvas>` pixels, resolves `<epub:switch>`, fits single-image covers, captures slim `pages/NNNN.pdf` slices, merges `book.tagged.pdf` deterministically (`SOURCE_DATE_EPOCH=1700000000`), and writes files atomically with `sha256Pdf`. |
| **Hardened Gateway** | `mode2-poc/gateway/server.mjs` | Serves static allowlist, signs short-lived HMAC URLs, streams PDFs & `media/` with HTTP `206` Range, enforces CSRF, rate limits, upload auth, atomic `.staging-*` → `.bak-*` swaps, `/healthz` + `/readyz`, search, annotations, copy quota, grading, dictionary, SM-2 flashcards, playlists, and `/api/kfx/*` reverse proxy. |
| **Unified Viewer** | `sdk/backends/exact-backend.js`, `sdk/epub-renderer.js`, `host.html` | Single-header Mode 2 reader (`pdfjs-dist` Paginated + Uniform-Width Scroll Mode, mobile `390×844` layout, clean UI without `System`/`Vector (PDF.js)` buttons or visible watermark text). |
| **Open-KFX Workspace** | `open-kfx/` (`book-ir`, `svg-protect`, `reflow-ir`, `kfx-gateway`) | Zero-Chromium Rust companion generating `<defs>`/`<use>` protected SVGs (`<text>=0`) using `src/font.ttf` & `src/font-bold.ttf`. |
| **Ops, Repair & CI** | `scripts/repair-artifacts.mjs`, `scripts/serve.mjs`, `mode2-poc/Dockerfile`, `.github/workflows/ci.yml`, `docs/DEPLOYMENT_RUNBOOK.md` | Batch artifact repair & orphan `.webp` cleanup, hardened local static server, multi-stage worker Dockerfile, GitHub Actions CI, and deployment runbook. |

---

## 2. EPUB Ingestion & Generalized Rendering Fixes

### 2.1 Safe Archive & Spine Handling
- **Quotas (`epub-core/src/archive.rs`):** `MAX_ENTRIES = 4096`, `MAX_ENTRY_BYTES = 20 MiB`, `MAX_TOTAL_BYTES = 100 MiB`, `MAX_COMPRESSION_RATIO = 100`, inflate wrapped in `.take(MAX_ENTRY_BYTES + 1)`.
- **Path & XML Safety:** `safeDecodeHref()` + `getZipEntryBytesSafe()` resolve percent-encoded UTF-8 hrefs (`%20`, `%C3%A9`) safely while blocking `..`, `\`, drive letters, null bytes, and double-encoded traversal. `quick-xml` parses OPF/NAV/NCX without DTD/entity expansion.
- **Upload cap:** `MAX_UPLOAD_BYTES = 64 MiB` (`413` above cap).
- **Special spine items:**
  - Raw bitmap images in `<spine>` (`image/jpeg`, `image/png`, etc.) are wrapped in a sized HTML5 `object-fit: contain` container.
  - Raw SVG in `<spine>` strips XML PI/DOCTYPE and sizes cleanly from `viewBox`/`width`/`height`.
  - `.xhtml`, `.xml`, `.htm` spine items are normalized to `.html` with XML PIs stripped so Chromium always parses HTML5 cleanly.
- **Font de-obfuscation:** IDPF (`http://www.idpf.org/2008/embedding`, SHA-1 XOR first `1040` bytes) and legacy Adobe (`http://ns.adobe.com/pdf/enc#RC`, UUID XOR first `1024` bytes). Key-less DRM schemes are rejected safely.

### 2.2 Mixed-Orientation FXL, Cover Fit & `<epub:switch>`
- **FXL viewport inheritance (`server.mjs`):** When `>= 50%` of spine chapters are `pre-paginated` with explicit viewports (`>= 200×200`), any cover/title chapter missing `<meta name="viewport">` inherits the dominant FXL `(widthPx, heightPx)` instead of falling back to `520×680`.
- **Single-image cover fit (`render-book.mjs`):** FXL pages and single-image covers (`mediaCount === 1 && proseLen < 120`) receive `#prepag-cover-fit` (`width: 100%; height: 100%; object-fit: contain; display: block`) so landscape covers fill cleanly without dead white vertical space.
- **`<epub:switch>` resolution (`render-book.mjs`):** Walks switches innermost-first before layout/extraction, keeping the first supported `<epub:case>` (`svg` / `mathml`) or `<epub:default>` and deleting unused branches.

### 2.3 EPUB JavaScript Policy (`BLOCK_EPUB_JS`) & Drawn `<canvas>` Preservation
- **`BLOCK_EPUB_JS` (default `0`):**
  - When `0`, page-load EPUB `<script>` executes **inside the air-gapped worker** (`context.route` aborts all external requests; scripts freeze during PDF capture; client browsers receive static PDFs).
  - When `1`, `<script>` tags and `on*` handlers are stripped during staging and `javaScriptEnabled: false` is enforced.
- **Drawn `<canvas>` preservation (`render-book.mjs`):** Samples rendered `<canvas>` pixels after page load; non-blank canvases are tagged `data-prepag-drawn="1"`, **excluded** from the `visibility: hidden` mask, and **not** replaced by blank scratch pads. Blank sketch pads remain interactive with a transparent `.exact-pad` overlay.
- **Important distinction:** Click-driven JS event handlers (`button.addEventListener('click', ...)`) cannot repaint a frozen PDF inside the client browser. Interactive quizzes use `forms.json` overlays graded by `POST /api/books/:id/responses/grade` against server-only `private/answer-key.json`.

### 2.4 Signed `<audio>` / `<video>` / `<track>` Media Streaming
- Safe media assets (`.mp3`, `.m4a`, `.ogg`, `.opus`, `.wav`, `.flac`, `.mp4`, `.m4v`, `.webm`, `.ogv`, `.vtt`) are resolved from chapters via `resolveAndCopyMedia()` (`realpathSync` + `isInsideDir` checks) and preserved under `artifacts/<bookId>/media/` across atomic swaps.
- When serving `.forms.json`, `server.mjs` dynamically rewrites valid relative media/track paths to short-lived HMAC-signed `/books/:id/media/<rel>?exp=...&sig=...` URLs (stripping unsafe schemes/traversal) and serves them with **HTTP `206 Partial Content`** byte-range streaming.
- `exact-backend.js` renders `<audio>`/`<video>` with `preload="metadata"`, `<track>` support, pointer/keyboard isolation, and a `'No media source bundled'` label when `src` is empty.

---

## 3. Slim Vector PDF Pipeline & Client Rendering

### 3.1 Deterministic Artifact Format
- **Slim mode (`--slim`):** Produces per-page `pages/NNNN.pdf` + `pages/NNNN.thumb.webp` + `pages/NNNN.text.json` + `pages/NNNN.forms.json` + `search-index.json` + merged `book.tagged.pdf` (no 1x–4x PNG bloat).
- **`SOURCE_DATE_EPOCH`:** Defaults to `1700000000` in both `render-book.mjs` and `scripts/repair-artifacts.mjs` for deterministic PDF `CreationDate`/`ModDate`.
- **Integrity:** Every page records `sha256Pdf` + `bytesPdf`, and every manifest records `pdfPageCount` matching `pageCount`. All writes use temp-file + atomic rename (`EPERM`/`EBUSY` retry on Windows).
- **Batch repair (`scripts/repair-artifacts.mjs`):** Re-merged `140/140` `book.tagged.pdf` (`pdfCountMismatches: 0`), hashed `390/390` pages, and removed `60` unreferenced legacy `.webp` files (`thumbs: 390` preserved).

### 3.2 Client Viewing Modes (`sdk/backends/exact-backend.js`)
- **Paginated Vector PDF.js:** Direct CSS dimensions (`transform: none`), DPR backing up to `4×`. Above `16,777,216` physical pixels (`300%–1000%` deep zoom), switches automatically to **viewport-clipped tiled PDF rendering** (+ `128px` overscan) at full native DPR.
- **Uniform-Width Scroll Mode:** `_getMaxPageWidth()` / `_computeScaleForSlot()` scale every slot uniformly to one column width across mixed portrait/landscape books (e.g., `famouspaintings`: all 4 slots locked at `1176px` wide, `2352px` DPR=2 backing), keeping each page's true aspect ratio, instant `thumbUrl` placeholder while PDF.js renders, and `MAX_SCROLL_ACTIVE_SLOTS = 7` eviction cleanup.
- **Tiles Mode guard:** Slim PDF-only manifests keep `viewMode = 'pdf'` and never switch to blank PNG slots.
- **Clean UI & Mobile `390×844`:** Internal `System` / `Vector (PDF.js)` buttons and visible on-page `.exact-watermark` text are removed. `.exact-shell` / `.exact-topbar` use `min-width: 0; max-width: 100%; overflow-x: auto` so mobile `390×844` fits with `documentElement.scrollWidth === innerWidth === 390`.

---

## 4. Interaction & Overlay Stack

1. **Highlights & Search (`z:2`):** `mix-blend-mode: multiply` with automatic Safari/WebKit translucent fallback (`data-blend-fallback="alpha"`). Search (`Ctrl+F`) queries server-only NFC-normalized `search-index.json`.
2. **Flat Single-Alpha Selection (`z:3`):** Merges words on the same visual line into one seamless bar (midpoint-snapped vertically to prevent MathML numerator/denominator overlap). `_collectSandwichedBidiWords()` includes RTL runs (Arabic/Hebrew/Urdu) appended out of visual `x` order inside mixed LTR/RTL lines while preserving native RTL logical copy order.
3. **Hidden Screen-Reader Layer:** Mirrors extracted text and image `alt` descriptions with proper `dir`.
4. **Pointer Interaction Layer (`z:4`):** Cluster-accurate forward/backward drag selection, shape tools, and eraser.
5. **Proportionally Scaled Form & Link Layer (`z:6`):** Native `W×H` container scaled via `transform: scale(sx, sy)` so inputs, `<select>`, checkboxes, radios, range sliders, date/color pickers, `contenteditable`, `<details>`, transparent `.exact-pad`, crisp blue buttons, and `<audio>`/`<video>` stay aligned from `50%` to `1000%` zoom. `gradeForms()` seeds untouched default DOM control values before POSTing so pre-selected answers grade accurately.
6. **Commit-Parity Ink & Shapes (`z:7`):** Positioned **above** form controls; `perfect-freehand` strokes use identical `INK_STROKE_OPTS` and capture-time jitter filtering with zero post-`pointerup` RDP mutation.
7. **Watermark layer (`z:8`):** Kept empty visually in the UI; forensic watermark stays in the `X-Content-Watermark` HTTP header and Markdown export header.

---

## 5. Production Security, Operations & CI

See [docs/DEPLOYMENT_RUNBOOK.md](docs/DEPLOYMENT_RUNBOOK.md) for full env var tables, TLS proxy setup, backup/rollback, and Docker digest pinning.

- **Fail-fast prod config:** `NODE_ENV=production` requires `GATEWAY_SECRET` (`>= 16` chars) and `UPLOAD_API_KEY`.
- **Upload safety:** Constant-time `UPLOAD_API_KEY` check (`Bearer` or `X-Upload-Key`), auto-suffixing on slug collision without `?overwrite=1`, hidden `.staging-*` render + atomic `.bak-*` swap on overwrite, leading-dot names rejected by `isSafeBookId()`.
- **Path & proxy hardening:** `path.relative()` + `fs.realpathSync()` in `server.mjs`, `scripts/serve.mjs`, `render-book.mjs`, and `tests/visual-regression.mjs`; iterative percent-decoding on `/api/kfx/*` blocks `%252fprivate` and `..%2f` (`404`).
- **Headers & Cookies:** `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: SAMEORIGIN`, plus HSTS and `; Secure` cookie when HTTPS.
- **Probes & Rate Limits:** `GET /healthz`, `GET /readyz` (`200`/`503`), per-IP sliding-window limits on upload (`10/min`), search (`120/min`), and copy (`120/min`) → `429` + `Retry-After`.
- **SM-2 parity:** JS fallback in `server.mjs` matches `plan-d/crates/epub-core/src/mode2.rs` across 20/20 test vectors (including `(5, 3500, 4.5, 'easy')` → `ease = 4.1`).
- **CI (`.github/workflows/ci.yml`):** JS syntax checks, redacted secret scan, `cargo test`, `final-mode2-suite.mjs --browser=chromium`, `mode2-visual-parity.mjs`, and `npm test`.

---

## 6. Verified Live Results

| Check | Result |
| :--- | :--- |
| `npm test` (`verify-unified-system` + `verify-drawing-parity`) | **`PASS`** (`EXIT=0`, `0` console errors, `removedInternalLabels: true`, `penParityOverPdf: true`) |
| `node tests/final-mode2-suite.mjs --browser=chromium` | **`24/24 PASS`** (`EXIT=0`) |
| `cargo test --manifest-path plan-d/crates/epub-core/Cargo.toml` | **`23/23 PASS`** (`0.05s`) |
| `node tests/mode2-visual-parity.mjs` (4 books × 3 browsers incl. Scroll Mode) | **`12/12 PASS`** (`EXIT=0`, `geomOk: true`, `meanAbsDelta`: `0.10–0.73` FF, `0.85–2.61` WK) |
| Live `interactive-lab` probe (page-load JS chart + `<epub:switch>` + deep link + grading + signed HTTP `206` audio) | **`PASS`** (`3/3` graded, `audio/wav` `206`, `0` errors) |
| Live `trees.epub` upload (`BLOCK_EPUB_JS=0`) | **`HTTP 201`**, `5` non-blank PDF pages |
| Artifact repair (`scripts/repair-artifacts.mjs`) | **`140/140` books, `pdfCountMismatches: 0`, `390/390` `sha256Pdf`, `60` orphan `.webp` removed** |
| Concurrent load check (20-way manifests) | **`20/20 HTTP 200`** |
| Security & secret scans | All traversal/bad-UTF-8/dotfile/private checks **`400`/`404`**; **`SECRET_HITS: 0`** |

## 7. Known Limits & Honest Boundaries

1. **Copy quota ≠ hardware DRM:** `text.json` delivers plaintext words for selection/search; server quotas deter cooperative bulk copying, not screenshots or devtools inspection.
2. **Click-driven EPUB JS:** Page-load JS renders into the PDF (`BLOCK_EPUB_JS=0`); button-click handlers cannot repaint a static PDF in the browser.
3. **Not yet implemented:** `.smil` Media Overlays audio-text sync, `epub:trigger`, browser plugins (`<object>`/`<embed>`), key-less DRM chapter decryption (ADEPT/LCP).
4. **PDF/browser quirks:** Chromium draws MathML `<msqrt>` radical bars without a copyable text node; `pdf-lib` `copyPages()` strips PDF structure/tag trees when merging `book.tagged.pdf`.
5. **External deploy steps:** Linux `docker build` with immutable `@sha256` base-image digests + `CFT_SHA256`, HTTPS ingress, and production `GATEWAY_SECRET` / `UPLOAD_API_KEY`.
