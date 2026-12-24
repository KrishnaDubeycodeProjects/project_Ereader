# Mode 2 Server-Side Pre-Pagination E-Publication Engine — Architecture & Algorithms

> **Purpose:** Companion to [ARCHITECTURE_AND_ALGORITHMS.md](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/ARCHITECTURE_AND_ALGORITHMS.md) (Plan A / Blitz). This document explains **Mode 2 (Publisher-Grade Server Pre-Pagination + Dual-Mode Plan D Client)** twice: first at an **abstracted conceptual level** (how the system eliminates per-browser formatting hacks and protects publisher content), and then at the **raw implementation and algorithmic level** (exact data structures, Rust `epub-core` archive/security/font-deobfuscation logic, CDP air-gapped rendering, `[0..1]` coordinate normalization, `perfect-freehand` ink geometry, HMAC gateway math, PDF.js Range streaming, and live 14-book cross-browser proof).

---

## Part I — Full Abstracted Overview

### 1. The Core Problem & Architectural Shift

When web e-readers run directly on the user's browser DOM (**`epub.js`, `foliate-js`, Readium Web, or Plan D alone**), the browser interprets CSS, shapes fonts, and paginates text differently on every engine:
* **HarfBuzz (Blink/Gecko) vs. CoreText (WebKit):** On our exact same Devanagari `<h1>` test (`हिन्दी परीक्षण: किताब के पृष्ठों का लेआउट`), **Chromium and Firefox measured `86px` (2 lines)** while **WebKit measured `43px` (1 line)**.
* **Fragmentation & API divergence:** Firefox ignores `orphans`/`widows` (Bugzilla `#137367`), WebKit blocks `doc.defaultView.requestAnimationFrame()` inside `<iframe sandbox="allow-same-origin">` without `allow-scripts` (caught and fixed live in [sdk/backends/dom-backend.js](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/sdk/backends/dom-backend.js)), RTL `scrollLeft` reverses sign across engines, and multi-column selection jumps across all three engines.
* **Plan A (`Blitz/WASM`)** eliminates cross-browser pixel drift, **but** forces the team to re-implement missing browser features (`complex-scripts`, `writing-mode`, CSS `break-*`, `widows`/`orphans`, `thead` repeat, MathML, A11y mirror) inside a `9.81 MB` `.wasm` binary.

**Mode 2 solves both problems simultaneously** by moving layout **out of the end user's browser** onto **one pinned, server-side Chromium (`chrome-headless-shell`) engine** — driven by a **Rust publisher module** — while keeping **Plan D (`181.5 KB` raw / `89.9 KB` gzip WASM)** as the accessible, fluid-reflow companion mode:

* **Write formatting CSS once:** One pinned engine lays out the book once per edition. Developers stop writing Chrome/Firefox/Safari formatting hacks.
* **Full EPUB 3.3 HTML5/CSS3 fidelity (~99%+):** Flexbox, Grid, tables, floats, MathML, inline/spine SVG, `@font-face` (including IDPF/Adobe obfuscated fonts), Devanagari/Arabic/Hebrew RTL/CJK, and Fixed-Layout (`pre-paginated`) work natively via Blink.
* **Zero `9.81 MB` client WASM & zero raw `.epub` ZIP shipped to the browser:** The client receives only short-lived signed page streams (lossless/2× WebP tiles **or** linearized Tagged PDF via `PDF.js`) + normalized `[0..1]` text boxes + thumbnails.
* **Legal EU EAA compliance (June 28, 2025):** Mode 1 (**Plan D** live DOM) stays paired via `page-map.json` + EPUB CFI 1.1 so DRM/exact pages never block assistive technologies.

```mermaid
flowchart LR
    A["Publisher EPUB 3\n(O'Reilly Reflowable / Scholastic FXL)"] --> B["Rust epub-core + prepag-cli\n(Safe ZIP, Zip-Slip/Bomb Caps,\nOPF/NAV/NCX, IDPF/Adobe Font De-obfuscation,\nCSS Sanitizer, @page Assembly)"]
    B --> C["Air-Gapped Pinned\nchrome-headless-shell\n(JS Disabled, Fetch Allowlist,\nNoto Devanagari/Arabic/CJK)"]
    C --> D1["book.tagged.pdf\n(Linearized Tagged PDF\n-> Vector PDF.js Mode)"]
    C --> D2["pages/0001.{1x,2x,thumb}.webp\n+ pages/0001.text.json ([0..1])\n+ page-map.json"]
    D1 --> E["Signed Streaming Gateway\n(HMAC TTL, HTTP 206 Range,\n10% Copy Quota, Watermark)"]
    D2 --> E
    E --> F["exact-backend.js (Mode 2)\n2x/Lossless Tiles + Invisible Text Layer\n+ perfect-freehand [0..1] Ink + PDF.js"]
    E <-->|"page-map.json + EPUB CFI 1.1"| G["dom-backend.js (Mode 1 / Plan D)\n181.5 KB WASM + Live DOM\nFluid Font Resize & EU EAA A11y"]
```

### 2. High-Level System Layers (Grounded in This Repo)

| Layer | Files | Abstract Responsibility |
| :--- | :--- | :--- |
| **1. Pure-Rust EPUB Core** | [plan-d/crates/epub-core/src/](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/plan-d/crates/epub-core/src/lib.rs) (`archive.rs`, `opf.rs`, `security.rs`, `geom.rs`), compiled to `pkg/dom/epub_dom_bg.wasm` (`181,546 B` raw / `89,918 B` gzip) | Enforces ZIP-bomb/Zip-slip quotas, parses `container.xml` / OPF 2–3 / EPUB 3 Nav / EPUB 2 NCX (`<!DOCTYPE ncx>` safely skipped, zero XXE), sanitizes CSS, and provides strict CSP strings. |
| **2. Publisher Pre-Pag CLI** | [mode2-poc/crates/prepag-cli/src/](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/mode2-poc/crates/prepag-cli/src/main.rs) (`main.rs`, `deobfuscate.rs`, `assemble.rs`) | Reuses `epub-core`, extracts `META-INF/encryption.xml`, de-obfuscates IDPF (`1040 B` SHA-1 XOR) and legacy Adobe (`1024 B` UUID XOR) fonts, rejects real DRM, detects FXL viewports, and injects `@page` + defensive print CSS. |
| **3. Pinned Linux Worker Spec** | [mode2-poc/Dockerfile](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/mode2-poc/Dockerfile) | Pins `debian:bookworm-slim`, Chrome for Testing `chrome-headless-shell 159.0.8154.112`, `fonts-liberation`, `fonts-noto-core`, `fonts-noto-cjk`, `fonts-noto-color-emoji`, `qpdf`, and `tini` (PID-1 sub-reaper) under non-root user `prepag`. |
| **4. Corpus Stager & CDP Worker** | [mode2-poc/worker/run-corpus.mjs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/mode2-poc/worker/run-corpus.mjs), [mode2-poc/worker/render-book.mjs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/mode2-poc/worker/render-book.mjs) | Drives our compiled `epub-core` WASM + local `chrome-headless-shell.exe` over an air-gapped `127.0.0.1` server to emit `book-manifest.json`, `book.tagged.pdf`, `page-map.json`, `1x`/`2x`/`thumb` WebPs, and `[0..1]` `text.json`. |
| **5. Outsourced Official Corpus** | `mode2-poc/corpus/` (`IDPF/epub3-samples` release `20230704`) + `mode2-poc/worker/fixtures/` | 12 official W3C/IDPF EPUB 3 books (reflowable, MathML, `epub:switch`, Arabic RTL, Hebrew RTL, Devanagari, IDPF obfuscated WOFF fonts, FXL comic, SVG-in-spine, kids media-query, Japanese RTL manga) + synthetic Devanagari/FXL mock fixtures. |
| **6. Authenticated Streaming Gateway** | [mode2-poc/gateway/server.mjs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/mode2-poc/gateway/server.mjs) | Zero-dependency Node HTTP gateway issuing `HttpOnly` session cookies, HMAC-SHA256 short-lived signed URLs (`403` on tamper/TTL expiry), HTTP `206` byte-range PDF streaming, server-enforced **10% copy quota**, and `X-Content-Watermark` header. |
| **7. Zero-Hack Exact Viewer & SDK** | [sdk/backends/exact-backend.js](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/sdk/backends/exact-backend.js), [sdk/epub-renderer.js](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/sdk/epub-renderer.js) | Displays `2x` supersampled tiles **or** Mozilla `pdfjs-dist` vector PDF, renders aligned invisible DOM text layer (zero-width-free!), captures normalized `[0..1]` stylus ink via `perfect-freehand`, lazy thumbnails, and `aria-live` announcements. |
| **8. Multi-Backend Host UI** | [host.html](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/host.html), [index.html](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/index.html) | Exposes all 3 backends side-by-side (`?backend=blitz`, `?backend=dom`, `?backend=exact`) in one toolbar selector. |
| **9. Automated Proof Suite** | [tests/mode2-verify.mjs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/tests/mode2-verify.mjs), [mode2-poc/bench/REPORT.md](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/mode2-poc/bench/REPORT.md) | Verifies identical tile `SHA-256` & dimensions across browsers, zero `pro_bg.wasm` fetch, HMAC `403`, PDF `206`, `10%` copy quota, `[0..1]` ink invariance across `100% → 200%` zoom, and thumbnails. |

### 3. The Five Core Guarantees (Abstract View)

1. **Zero Per-Browser Formatting Hacks:** One pinned Chromium binary performs all HTML/CSS layout, font shaping, line breaking, and pagination once. Every browser renders the exact same `SHA-256`-identical page.
2. **Sharpness Without Compromise (Vector + Lossless):** Switching to **`Vector (PDF.js)`** renders true vector glyph outlines crisp at `100%–800%` zoom; **Tile Mode** defaults to **`2x` supersampled** tiles (upgradable to lossless WebP/PNG in production to remove compression ringing completely).
3. **Permanent `[0..1]` Annotation & Ink Coordinates:** Stylus ink strokes live in normalized page coordinates via `perfect-freehand`, never drifting across devices, browsers, DPRs, or zoom levels.
4. **4-Layer Publisher Protection (Without Breaking Devanagari/A11y):** No raw `.epub` ZIP leaves the server; signed short-lived page streams, rate limits, `10%` copy quotas, and forensic watermarks protect books **without** injecting zero-width Unicode into Indic/RTL text.
5. **Dual-Mode Legal Compliance (EU EAA, June 28, 2025):** Pairing Mode 2 with **Mode 1 (`Plan D`)** via `page-map.json` + EPUB CFI 1.1 ensures screen readers, keyboard users, and low-vision readers always have a fully reflowable, semantic HTML DOM path.

---

## Part II — Raw Implementation & Algorithms

### 1. Safe EPUB Ingestion & Quota Enforcement (`plan-d/crates/epub-core/src/archive.rs` + `opf.rs`)

Both Mode 1 (`Plan D`) and Mode 2 share the exact same pure-Rust `epub-core` crate (zero Blitz/DOM dependencies).

#### Hard Archive Quotas (Zip Bomb & Zip Slip Defense)
* `MAX_ENTRIES = 4096`
* `MAX_ENTRY_BYTES = 20 * 1024 * 1024` (20 MiB per uncompressed entry)
* `MAX_TOTAL_BYTES = 100 * 1024 * 1024` (100 MiB cumulative extracted quota)
* `MAX_COMPRESSION_RATIO = 100`
* **Never trust ZIP header sizes:** Every entry read wraps the inflater in `.take(MAX_ENTRY_BYTES + 1)` and counts actual emitted bytes against both the per-entry and cumulative budgets.
* **Path canonicalization (`security.rs`):** Rejects `..`, leading `/`, backslashes `\`, Windows drive letters (`C:`), null/control bytes, `%2e%2e` / double-encoded `%252e%252e`, and non-package URI schemes (`javascript:`, `vbscript:`, `http:`, `https:`, `file:`).

#### XML / OPF / NAV / NCX Parsing (`opf.rs`)
* Uses streaming **`quick-xml 0.37`** (`default-features = false`) — **no DTD loading and no entity expansion (XXE / Billion Laughs immune)**.
* **EPUB 2 legacy tolerance:** Safely skips `Event::DocType(_)` (e.g., `<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" ...>`) instead of rejecting legacy EPUB 2 `.ncx` files.
* Extracts `dc:title`, `dc:language`, `spine@page-progression-direction` (`ltr`/`rtl`), `manifest`, `spine`, EPUB 3 `<nav epub:type="toc">`, and falls back to EPUB 2 NCX when no Nav TOC exists.
* **Relative path preservation (`run-corpus.mjs` & `prepag-cli/src/main.rs`):** Each staged chapter preserves its original archive folder structure (e.g., `OEBPS/text/ch01.html` alongside `OEBPS/css/` and `OEBPS/images/`) so relative `<img>`, `<link>`, `<svg>`, and `@font-face` URLs resolve verbatim without rewriting breakage.

---

### 2. EPUB 3.3 Font De-Obfuscation (`deobfuscate.rs` & `run-corpus.mjs`)

Browsers do **not** read `META-INF/encryption.xml`. Before handing embedded fonts to Chromium, Mode 2 parses `<EncryptedData>` blocks and applies a strict URI allowlist:

| Algorithm URI | Handling | Key Derivation & XOR Range |
| :--- | :--- | :--- |
| `http://www.idpf.org/2008/embedding` | **Allowed (W3C EPUB 3.3)** | Extract OPF `dc:identifier` pointed to by `package/@unique-identifier` → strip XML whitespace (`U+0020`, `U+0009`, `U+000D`, `U+000A`) → UTF-8 → `key = SHA-1(stripped)` (20 bytes). XOR bytes `0..min(len, 1040)` with `key[i % 20]`. Leave bytes `>= 1040` untouched. |
| `http://ns.adobe.com/pdf/enc#RC` | **Allowed (Legacy InDesign)** | Take `urn:uuid:...` identifier → strip prefix & dashes → hex-decode to `key` (16 bytes). XOR bytes `0..min(len, 1024)` with `key[i % 16]`. Leave bytes `>= 1024` untouched. |
| Any other URI (e.g., `aes256-cbc` / LCP / ADEPT / FairPlay) | **Rejected (`UnsupportedDrm`)** | Never silently corrupted; logged as a warning and skipped (real DRM stays server-side in a dedicated decryption vault). |

**Live proof in this repo:** On official sample `idpf-wasteland-obf-font` (`wasteland-woff-obf.epub`), this algorithm decoded all **3** obfuscated WOFF fonts (`obfuscatedFontsDecoded: 3`), rendering `1,543` characters into a `301 KB` Tagged PDF and crisp `2x` tiles.

---

### 3. CSS Sanitization, `@page` Injection & FXL Detection (`assemble.rs` & `security.rs`)

Before Chromium sees any chapter:
1. **`<script>` stripping:** Removes `<script>...</script>` blocks and standalone `<script>` tags.
2. **CSS sanitization (`epub_core::sanitize_css`):** Strips comments, `@import` rules, obfuscated escapes, `behavior:`, `-moz-binding:`, `expression()`, remote/non-local `url(...)` and `image-set(...)`, and neutralizes **`position: fixed`** (which catastrophically overlays/repeats across reflowable pages).
3. **FXL viewport detection (`parse_fxl_viewport`):** Scans OPF for `pre-paginated` and XHTML for `<meta name="viewport" content="width=W, height=H">`.
   * **FXL (`pre-paginated`, e.g., Scholastic / `page-blanche` `1200×1577` / `haruko` `600×837`):**
     ```css
     @page { size: Wpx Hpx; margin: 0; }
     html, body { margin: 0; padding: 0; width: Wpx; height: Hpx; overflow: hidden; box-sizing: border-box; }
     * { animation: none !important; transition: none !important; }
     ```
   * **Reflowable (e.g., O'Reilly / prose / MathML):**
     ```css
     @page { size: 520px 680px; margin: 0; }
     h1, h2, h3, h4, h5, h6 { break-after: avoid; page-break-after: avoid; }
     p, li { widows: 2; orphans: 2; }
     figure, img, svg, pre, blockquote, tr { break-inside: avoid; }
     thead { display: table-header-group; }
     img, svg { max-width: 100%; height: auto; }
     pre { white-space: pre-wrap; overflow-wrap: anywhere; }
     ```
4. **SVG-in-spine wrapping:** Standalone `.svg` spine items (e.g., `idpf-svg-in-spine`) are wrapped inside a fixed-dimension HTML shell with `svg { width: 100%; height: 100% }`.

---

### 4. Air-Gapped Pinned Chromium CDP Pipeline (`render-book.mjs` & `Dockerfile`)

```mermaid
sequenceDiagram
    participant Worker as Rust / Node Worker
    participant Net as Air-Gap Local HTTP (127.0.0.1)
    participant CHS as Pinned chrome-headless-shell
    participant Out as Artifact Vault

    Worker->>CHS: launch(--force-device-scale-factor=1, --disable-lcd-text, --font-render-hinting=slight)
    Worker->>CHS: context(javaScriptEnabled=false) + route(**/* abort remote)
    Worker->>CHS: Emulation.setScriptExecutionDisabled(true)
    Worker->>CHS: goto(http://127.0.0.1:<port>/staged/ch01.html)
    CHS->>Net: GET local CSS / de-obfuscated WOFF2 / images
    Net-->>CHS: 200 (Cache-Control: no-store)
    Worker->>CHS: Page.printToPDF(generateTaggedPDF=true, generateDocumentOutline=true)
    CHS-->>Out: book.tagged.pdf
    Worker->>CHS: Extract Range.getClientRects() words + img[alt] + heading IDs -> [0..1]
    loop For each non-blank page p
        Worker->>CHS: Emulation.setScriptExecutionDisabled(true)
        Worker->>CHS: captureScreenshot(1x, 2x, thumb WebP)
        CHS-->>Out: 0001.1x.webp, 0001.2x.webp, 0001.thumb.webp + 0001.text.json
    end
    Worker-->>Out: book-manifest.json (with SHA-256) + page-map.json
```

#### Production Hardening (Linux `Dockerfile` vs. Windows POC)
* **Windows POC (`render-book.mjs`):** Uses Playwright's local `chromium_headless_shell-1259\chrome-headless-shell-win64\chrome-headless-shell.exe` with `context.route('**/*')` aborting non-local URLs.
* **Linux Production (`mode2-poc/Dockerfile`):**
  * **Transport:** Custom JSON-RPC over **`--remote-debugging-pipe`** (`fd 3/4`, `\0`-delimited frames) — zero open TCP port, zero `chromiumoxide` PDL lag against CfT `159.0.8154.112`.
  * **Process supervision:** `ENTRYPOINT ["/usr/bin/tini", "--"]` prevents zombie children; non-root `USER prepag`, `--cap-drop=ALL`, custom seccomp allowing Chromium user namespaces (**never `--no-sandbox`**); recycle worker after `25` jobs or `1.5 GiB` RSS.
  * **Deterministic font stack:** `LANG=C.UTF-8`, `LC_ALL=C.UTF-8`, `TZ=UTC`, `fonts-liberation`, `fonts-noto-core` (Devanagari, Arabic, Hebrew, etc.), `fonts-noto-cjk`, `fonts-noto-color-emoji`.
  * **Single-pass coherence upgrade for prod:** Because Blink's `Page.printToPDF` runs a separate layout pass from CSS multi-column screen mode, production Mode 2a should run **`qpdf --linearize`** on `book.tagged.pdf` (preserving `/StructTreeRoot`) and use **`pdfium-render`** to rasterize tiles and extract glyph boxes from that exact canonical PDF (**0.0 px drift** between PDF, tiles, and `text.json`).

#### Normalized `[0..1]` Coordinate Extraction & Grapheme Safety
For every non-empty text node inside the chapter root:
1. Split on whitespace only (`/\S+/g`) — **never split mid-word**, preserving Devanagari conjuncts/matras (`क्ष`, `कि`), Arabic ligatures, and emoji ZWJ sequences (`🦊👩‍💻`).
2. Call `range.setStart(node, u16Start); range.setEnd(node, u16End);` and read `range.getClientRects()`.
3. Bucket each rect by its horizontal midpoint $c_x = \text{left} + \frac{\text{width}}{2}$ into page column $p = \lfloor c_x / W \rfloor$.
4. Normalize every box into unitless page coordinates:
   $$u = \frac{\text{left} - p \cdot W}{W}, \quad v = \frac{\text{top}}{H}, \quad w_n = \frac{\text{width}}{W}, \quad h_n = \frac{\text{height}}{H}$$
5. Emit compact tuples `[u, v, w_n, h_n, text, u16Start, u16End, nodeId]` into `pages/NNNN.text.json` (plus `figures: [{ id, alt, bbox }]` for EU EAA screen readers).
6. Drop blank phantom trailing columns (`p > 0 && pWords.length === 0 && pFigs.length === 0`).

---

### 5. Authenticated Streaming Gateway (`mode2-poc/gateway/server.mjs`)

| Endpoint | Security / Behavior |
| :--- | :--- |
| `GET /api/books` | Lists indexed pre-paginated books (`bookId`, `title`, `pageCount`, `dir`). |
| `POST /api/session` | Mints `mode2_sid` cookie (`HttpOnly; SameSite=Lax; Path=/`) + per-session `userId`. |
| `GET /api/books/:id/manifest` | Returns `book-manifest.json` with **HMAC-SHA256 signed URLs** (`?exp=<unix>&sig=<hex32>`) for every tile, thumbnail, `text.json`, `page-map.json`, and `book.tagged.pdf`, plus `watermark` string. |
| `GET /books/:id/*?exp=...&sig=...` | Verifies expiry and **`crypto.timingSafeEqual`** against `HMAC(SECRET, "${pathname}\|${exp}")[..32]`. Returns **`403`** on expired/tampered URLs, **`Cache-Control: private, no-store`**, **`X-Content-Watermark`**, and **`206 Partial Content` (`Accept-Ranges: bytes`)** for `PDF.js` range streaming. |
| `POST /api/books/:id/events/copy` | Tracks cumulative copied character count per `(sessionId, bookId)`. Enforces **`limit = max(50, floor(totalChars * 0.10))`** (VitalSource/Perlego 10% standard); returns **`403 copy_quota_exceeded`** past threshold. |

*(Production upgrade: replace header-only watermark proof with server-side Rust `image` + `ab_glyph` footer stamping or blind DCT/DWT pixel watermarks that survive screenshots and JPEG recompression. **Never** inject zero-width Unicode `U+200B/200C/200D` into DOM text — it corrupts Devanagari shaping, search, and screen readers.)*

---

### 6. Zero-Hack Exact Viewer (`sdk/backends/exact-backend.js`)

#### Dual Display Modes Inside One Backend
1. **Tile Mode (`<img>` + Invisible DOM Text Layer):**
   * Renders pages with `<img decoding="async" draggable="false">` (**avoids iOS Safari's `16,777,216 px` / `384 MB` total canvas backing-store ceilings**).
   * Defaults to **`2x` supersampled WebP** (`1040×1360` for `520×680` pages) for crisp text edges *(switchable to lossless WebP/PNG in production to eliminate lossy `q=82` ringing)*.
   * Maintains an **LRU cache of 5 active pages** (current ± 2).
   * Overlays `.exact-text-layer` containing `<span class="exact-word">` positioned directly from `[u, v, w_n, h_n]` percentages (`color: transparent; -webkit-text-fill-color: transparent; user-select: text`), giving **native drag-selection, `::selection` highlight, `Ctrl+F`, copy-quota interception, and visually-hidden `role="img" aria-label` figure alt-text**.
2. **Vector Mode (`PDF.js` — `pdfjs-dist`):**
   * Loads `book.tagged.pdf` lazily using `disableStream: false, disableAutoFetch: true` (HTTP `206` byte-range streaming — never downloads the entire 400-page PDF upfront).
   * Clamps backing canvas DPR safely below iOS Safari's ceiling:
     $$s_{\text{safe}} = \min\!\left(s_{\text{dpr}},\ \sqrt{\frac{16{,}777{,}216}{\max(1,\ W_{\text{css}} \cdot H_{\text{css}})}},\ 2.5\right)$$
   * Delivers **infinite vector crispness** (sharp as HTML at `100%–800%` zoom) with **100% identical page breaks across every browser**.

#### Normalized `[0..1]` Stylus Ink Geometry (`perfect-freehand`)
* Overlay: `<svg viewBox="0 0 1 1" preserveAspectRatio="none">` (`touch-action: none` while drawing, `pointer-events: none` while reading).
* High-frequency capture: reads `e.getCoalescedEvents ? e.getCoalescedEvents() : [e]` (supported on **Safari 18.2+**, Chrome, Firefox).
* Normalization: every point stores `[u, v, p]` where $u, v \in [0, 1]$ and pressure $p \in (0, 1]$ (`0.5` fallback for mice).
* Variable-width stroke generation: outsourced to **`perfect-freehand`'s `getStroke()`**, converted into a smooth closed quadratic SVG `<path d="M ... Q ... Z">`.
* Because coordinates are pure `[0..1]`, the exact SVG `d` string is **byte-for-byte invariant across `100% → 200% → 400%` zoom, window resizes, and different browsers**.

---

### 7. Measured Multi-Layout Corpus Results (Dec 23, 2026)

All **14 books/fixtures** (12 official W3C/IDPF EPUB 3 samples + `repo-samples` + `fx-devanagari-fxl`) were pre-paginated via our compiled `181 KB` Rust/WASM `epub-core` + `chrome-headless-shell` and verified by [tests/mode2-verify.mjs](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/tests/mode2-verify.mjs):

| Book / Fixture | Layout | Dir | Pages | Obf. Fonts | Tagged PDF | Pre-Pag ms | Chromium & Firefox `sha256` Match |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| `repo-samples` (ch1 + ch2) | mixed | ltr | 5 | 0 | 99 KB | 6,600.9 | `262e42a9e67b` (`520×680`) **IDENTICAL** |
| **`fx-devanagari-fxl`** *(Plan D `86px` vs `43px` test!)* | mixed | ltr | 2 | 0 | 207 KB | 5,190.3 | **`d8d83730f12d`** (`520×680`) **IDENTICAL** |
| `idpf-moby-dick` | reflowable | ltr | 2 | 0 | 346 KB | 2,878.5 | `e7b85d045a9e` (`520×680`) **IDENTICAL** |
| `idpf-accessible-epub3` | reflowable | ltr | 2 | 0 | 806 KB | 2,692.6 | `1a61458a5ec2` (`520×680`) **IDENTICAL** |
| `idpf-linear-algebra-mathml` | reflowable | ltr | 2 | 0 | 29 KB | 2,048.3 | `e88f1172a8cd` (`520×680`) **IDENTICAL** |
| `idpf-hefty-water-switch` | reflowable | ltr | 2 | 0 | 89 KB | 5,992.5 | `d545fe6bfc87` (`520×680`) **IDENTICAL** |
| `idpf-arabic-rtl` | reflowable | rtl | 2 | 0 | 41 KB | 2,237.2 | `6008f67f4280` (`520×680`) **IDENTICAL** |
| `idpf-hebrew-rtl` | reflowable | rtl | 2 | 0 | 71 KB | 2,985.8 | `ff8bf13eeb6a` (`520×680`) **IDENTICAL** |
| `idpf-mahabharata-devanagari` | reflowable | ltr | 2 | 0 | 9 KB | 2,271.6 | `ae19b3dab564` (`520×680`) **IDENTICAL** |
| **`idpf-wasteland-obf-font`** | reflowable | ltr | 2 | **3** | 301 KB | 4,708.0 | `260ef690e03f` (`520×680`) **IDENTICAL** |
| **`idpf-page-blanche-fxl`** | pre-paginated | ltr | 2 | 0 | 450 KB | 7,447.1 | `b69310d14368` (`1200×1577`) **IDENTICAL** |
| `idpf-svg-in-spine` | pre-paginated | ltr | 2 | 0 | 17 KB | 4,082.0 | `fb9bfdf99910` (`520×680`) **IDENTICAL** |
| `idpf-kids-media-query` | reflowable | ltr | 1 | 0 | 42 KB | 2,924.0 | `35bcf886b5a6` (`520×680`) **IDENTICAL** |
| **`idpf-haruko-fxl-manga`** | pre-paginated | rtl | 2 | 0 | 196 KB | 3,964.2 | `e1a223059787` (`600×837`) **IDENTICAL** |

* **Zero `9.81 MB` Blitz WASM fetched** in Mode 2 (`pro_bg.wasm` verified absent from network logs).
* **Boot times:** Chromium **`207–337 ms`** (first cold `886 ms`); Firefox **`365–584 ms`**.
* **Security & Rights (`14/14`):** `200` on valid signed URL + `X-Content-Watermark`, `403` on tampered sig & expired TTL, **`206 Partial Content`** on PDF byte range, **`403`** past `10%` copy quota.
* **Ink & Thumbnails (`14/14`):** Exact identical `perfect-freehand` SVG `d` path at `100% → 200%` zoom; `thumbCount === pageCount`.
* **Honest host-limit note:** WebKit tab spawning, native `cargo` rebuild of `prepag-cli`, and the live `PDF.js` screenshot check hit Windows pagefile exhaustion (`os error 1455` / `800705af` at `667 MB` free RAM) — re-run `$env:ONLY_ENGINE='webkit'; node tests/mode2-verify.mjs` and `cargo test --manifest-path mode2-poc/Cargo.toml -j 1` after freeing RAM.

---

### 8. Side-by-Side Comparison: Plan A (`Blitz`) vs. Plan D (`Host DOM`) vs. Mode 2 (`Server Pre-Pag`)

| Dimension | Plan A (`Blitz + Vello CPU`) | Plan D (`epub-core` + Host DOM) | Mode 2 (`Server Pre-Pag + Vector/Tiles`) |
| :--- | :--- | :--- | :--- |
| **Client `.wasm` Size** | `9,805,695 B` raw (`3,991,511 B` gz) | **`181,546 B` raw (`89,918 B` gz)** | **0 B engine WASM** (`pdfjs-dist` lazy only) |
| **Per-Browser Formatting Hacks** | None | High (Safari `rAF`, FF `#137367`, RTL) | **None** |
| **Cross-Browser Page Parity** | `0 px` diff | Diverges (`86px` vs `43px` Devanagari) | **`0 px` / `SHA-256` identical** |
| **EPUB HTML5/CSS3 Coverage** | Partial (`complex-scripts`/`writing-mode` off, no `break-*`) | ~99%+ (native browser) | **~99%+ (real Blink `chrome-headless-shell`)** |
| **Visual Sharpness at 400% Zoom** | Vector re-raster | Vector HTML | **Vector `PDF.js`** (or lossless `2x–3x` tiles) |
| **Stylus Ink `[0..1]` Stability** | Exact | Drifts on reflow | **Exact forever** (`perfect-freehand`) |
| **Offline Local `.epub` (no server)** | Yes | Yes | No (falls back to Mode 1 / Plan D) |
| **EU EAA Screen Readers** | Weak (needs ARIA mirror) | **Best** (native semantic DOM) | Medium (use Mode 1 default + `page-map.json`) |
| **Publisher Content Protection** | Medium (pixels, client gets `.epub`) | Weak (raw DOM in DevTools) | **Best** (no full `.epub`, signed tiles, 10% quota, watermarks) |
| **Server-Side Font Licensing** | Client-embedded only | Client-embedded only | **Requires cloud-rendering rights (contract!)** |

---

# Part III — Upgrades Verified (2026-12-23): Crisp 1×–4× Zoom, `epub-core::mode2` Rust/WASM, Security & Unsupported Tags

## 1. Zoom-Blur Fix (`1× / 2× / 3× / 4×` Lossless PNG + Non-Transformed Scaling)
- **Root causes fixed:**
  1. Earlier tiles stopped at lossy WebP `q=82` capped at **`2×` (`1040×1360`)**, causing ringing halos and bilinear upscaling blur whenever `zoom × devicePixelRatio > 2.0`.
  2. `.exact-page-box` previously used CSS `transform: scale(scale)`, which allowed Chromium's compositor to bilinearly stretch a lower-resolution backing texture.
- **Current implementation:**
  - `mode2-poc/worker/render-book.mjs` emits **lossless PNG tiles** at **`1×`**, **`2×`**, **`3×`**, and **`4×`** (`2080×2720`, `5.66M px` — safely under iOS Safari's `16,777,216 px` cap), with graceful OOM fallback (`fallback2x`/`fallback3x`/`fallback4x` warnings).
  - `mode2-poc/gateway/server.mjs` signs `tile1xUrl` / `tile2xUrl` / `tile3xUrl` / `tile4xUrl` with HMAC-SHA256 TTL tokens.
  - `sdk/backends/exact-backend.js` sizes `.exact-page-box` directly in scaled CSS pixels (`width: sW`, `height: sH`, `transform: none`) and positions all overlay rects (selection, search highlights, user highlights, TTS word highlight, workbook form fields) in **`%` coordinates** while SVG ink uses `viewBox="0 0 W H"`. Zoom cap in `host.html` is **`400%`**.
  - **Measured tile sizes:**
    - `complex-workbook`: `1x=42 KB`, `2x=136 KB`, `3x=214 KB`, `4x=356 KB`
    - `repo-samples`: `1x=38 KB`, `2x=131 KB`, `3x=218 KB`, `4x=298 KB`
    - `idpf-arabic-rtl`: `1x=56 KB`, `2x=224 KB`, `3x=356 KB`, `4x=504 KB`
  - **Visual verification:** At `200%` zoom on `DPR=2` (`0001.4x.png`, `2080×2720`, `transform: none`), MathML, vertical Japanese ruby, Devanagari conjuncts, Arabic RTL, ZWJ emoji, and SVG `<foreignObject>` render razor-sharp with zero ringing halos.

## 2. Shared Pure-Rust Computation (`plan-d/crates/epub-core/src/mode2.rs`)
To maximize Rust reuse across both browser and gateway without pulling heavy server frameworks while host RAM is constrained, hot deterministic Mode 2 logic moved into **`epub-core::mode2`** and compiles into the single shared WASM module **`pkg/dom/epub_dom_bg.wasm` (`277,570` B raw — still ~97.2% smaller than Blitz's 9.81 MB)**:

| Exported Rust/WASM Function | Responsibility | Where Used |
|---|---|---|
| `mode2_compute_view_scale` | Fit/zoom scale, integer sizer dims, `1x`–`4x` tile-tier selection, iOS `16.7M px` safety flag | `sdk/backends/exact-backend.js` |
| `mode2_validate_copy_quota` | Strict integer/overflow/NaN-safe quota arithmetic (`bad_chars` / `copy_quota_exceeded`) | `mode2-poc/gateway/server.mjs` (`engine: "rust-wasm"`) |
| `mode2_sm2_review` | Deterministic SM-2 spaced-repetition flashcard scheduler | `mode2-poc/gateway/server.mjs` |
| `mode2_hit_test_stroke_eraser` | Point-to-segment ink stroke eraser hit-testing in page units | `sdk/backends/exact-backend.js` |
| `mode2_hit_test_shape_eraser` | Edge hit-testing for `underline`, `rect`, `ellipse` shapes | `sdk/backends/exact-backend.js` |
| `mode2_simplify_stroke_rdp` | Ramer-Douglas-Peucker ink polyline simplification (preserves pressure) | `sdk/backends/exact-backend.js` |
| `mode2_find_best_anchor` | Fuzzy Damerau-Levenshtein anchor recovery across Mode 2 ↔ Plan D | Shared anchor helper |
| `mode2_grade_responses` | Declarative server-side workbook grading (never leaks `expected`) | `mode2-poc/gateway/server.mjs` (`gradedBy: "rust-wasm"`) |
| `mode2_merge_contiguous_rects` | Same-line highlight rect merging for search | `mode2-poc/gateway/server.mjs` |

> **What stays thin JS by design:** Inside a browser tab, WASM cannot bypass JS bindings for DOM creation, Pointer/Keyboard/Clipboard events, `ResizeObserver`/`IntersectionObserver`, `speechSynthesis`, `MediaRecorder`, or `fetch`. Server I/O (`axum` + `sqlx`) and CDP driving (`chromiumoxide`) can migrate to native Rust in production when moving off this low-RAM Windows POC host.

## 3. Security, RTL, Selection, Search & Verification (`24/24` × 2 Engines)
- **Security hardening (`mode2-poc/gateway/server.mjs`):** Exact `PUBLIC` static allowlist (blocks `mode2-poc/artifacts/`, `corpus/`, `data/`, dotfiles, traversal with `404`); signed `/books/:id/private/*` blocked (`404`); `64 KiB` JSON body cap (`413`); `Origin` vs `Host` CSRF guard (`403`); persistent atomic `mode2-poc/data/state.json`.
- **Copy quota & sync `Ctrl+C`:** Strict positive safe-integer validation (`chars: "x"`, `-5`, `0`, `1.5`, `null`, `"Infinity"` → `400`); `copy` listener attached to `document` (catches `Ctrl+C` even when focus is on `<body>`) + `Ctrl/Cmd+C` `keydown` fallback; writes `clipboardData` synchronously before any `await`; `host.html` copy button routed through `reader.copySelection()`.
- **RTL multi-column fix:** `render-book.mjs` lays out `#prepag-root` LTR while preserving `inner.dir = origDir` (`rtl`), recovering `idpf-arabic-rtl` from **`0` chars → `1,046` words (`6,415` chars, `4` RTL pages)**.
- **`text.json` v2 & Custom Selection/Search:** Uses `Intl.Segmenter` grapheme clusters (intact Devanagari & ZWJ emoji), omits `fullText` from client `text.json`, intercepts `Ctrl+F`/`Cmd+F` against server-only NFC literal `search-index.json`, and draws `.exact-hl-rect` / `.exact-sel-rect` overlays with zero duplicate text ghosting.
- **Automated suite (`tests/final-mode2-suite.mjs`):**
  - `cargo test -p epub-core -j 1`: **`23 / 23 PASSED`**
  - Chromium: **`24 / 24 PASSED, 0 FAILED`**
  - Firefox: **`24 / 24 PASSED, 0 FAILED`**
  - *(Still deferred: WebKit / real Safari / iOS / Android device tests, real tablet stylus palm rejection, remaining 12 corpus books re-render with `3×`/`4×` PNGs, and multi-chapter `book.tagged.pdf` merge.)*

## 4. Exact List of HTML/CSS/EPUB Tags That Do **NOT** Work Natively in Mode 2
Because Mode 2 pre-renders pages to static lossless PNG tiles (same core trade-off as Google Play Books *Original Pages* and Kindle *Print Replica*), **static visual tags (~99%+ of HTML5/CSS3/MathML/SVG/CJK/Indic/RTL) work perfectly**, while **executable, streaming, animated, or browser-stateful tags do NOT run directly inside the pre-rendered page**:

| Tag / Feature | What Happens in Static Mode 2 | How Industry Platforms (Google Play Books, Kindle, VitalSource) Handle It |
|---|---|---|
| `<script>` (JS quizzes, games, calculators, dynamic DOM) | **Stripped / disabled** (`javaScriptEnabled: false`) | Never run untrusted scripts inside the main reader; use a separate cookie-less sandboxed widget iframe (`sandbox="allow-scripts allow-forms"`) for trusted publisher activities |
| `<canvas>` (interactive JS drawing/simulations) | **Blank box** (no JS to draw on it) | Replaced by host overlay (`perfect-freehand` SVG `canvas-pad` in `.exact-form-layer`) or separate widget iframe |
| `<input>`, `<textarea>`, `<select>`, `<option>`, `<button>`, `<form>` | Frozen picture unless extracted | **Solved in our Mode 2 via `forms.json` + masked raster slot + `.exact-form-layer`** (real live HTML controls + Rust server grading!) |
| `contenteditable="true"` | Frozen text unless extracted | **Solved via `forms.json` (`kind: "richtext"`)** overlay with plain-text paste & server persistence |
| `<details>` / `<summary>` | Frozen open or closed | **Solved via `forms.json` (`kind: "disclosure"`)** floating accessible popover overlay |
| CSS `:checked` + sibling reveal / `:hover` / `:active` / `:focus` | Frozen initial state | Declarative reveal overlay for `:checked`; `:hover` tooltips need extracted anchor overlays |
| CSS `@keyframes` / `transition` / SVG `<animate>` / `<animateTransform>` / animated GIF/APNG/WebP | **Frozen frame 0** (`animation: none !important`) | Play motion media via overlay `<video>` or switch to live DOM mode (Plan D) |
| `<audio>` / `<video>` / `<track>` | Frozen player bar unless overlaid | Extracted to `forms.json` (`kind: "media"`) and mounted as a trusted host `<audio>`/`<video>` streaming signed HTTP `206` ranges |
| EPUB 3 SMIL `media-overlay` (`.smil` read-aloud) | **Not played automatically** yet | Requires server-parsed `smil.json` + host `<audio>` `timeupdate` driving `.exact-word` highlights (planned P5) |
| `<iframe>`, `<object>`, `<embed>` | Stripped / blocked (air-gap) | Trusted interactive embeds only via separate cookie-less widget origin |
| `position: fixed` / `position: sticky` | Neutralized (`sanitize_css`) | Fixed-position headers/footers break multi-column pagination; replaced by reader shell chrome |
| **True live text reflow** (changing font family/size/margins dynamically) | Not possible on pre-rendered PNGs | Switch seamlessly to **Mode 1 (Plan D Reflow)** via `page-map.json` + fuzzy anchor |
| **External remote URLs** (`@import`, CDN fonts/images, analytics) | Blocked (air-gapped worker) | Publishers must bundle all fonts/assets inside the EPUB package |
| **Custom WebGL / WebGPU / WebAudio synths inside book HTML** | Do not execute | Separate sandboxed widget/lab app (e.g., O'Reilly labs, Pearson interactive apps) |

> **Bottom line:** Google Play Books, Amazon Kindle, and VitalSource all accept these exact same limits on their *Original Pages / Print Replica / Page-Fidelity* mode — because **every complex static layout tag works identically across every browser**, while **fillable controls, ink, media, TTS, and trusted publisher labs run in controlled layers *above* the frozen page**.

---

## Part IV — Dual-Mode Toggle, Vector `PDF.js`, Smooth Selection, Copy Fix & Deployment Notes (`cb5f38c`)

### 1. Unified Dual-Mode Toggle (`4ba7372`)
Users can switch in-place (zero page reload) between:
- **`Original Pages` (Mode 2 / `exact-backend.js`):** fixed pre-paginated typography, optical zoom, `1×–4×` lossless PNG tiles or Vector `PDF.js`, ink, forms, and server grading.
- **`Flowing Text` (Plan D / `dom-backend.js`):** live text reflow (`A−`/`A+` `75%–200%`, font family, margin, theme) powered by `epub-core` WASM and sandboxed host DOM.

Anchor transfer uses `page-map.json` (`sectionId` → `spineHref` → `quote` fuzzy match via `mode2_find_best_anchor`), with `/api/books/:id/source/:spineHref` falling back to `staged-manifest.json` (`sourceHref` → `stagedFile`, strictly confined inside `staged/`). `header.toolbar` uses `flex-wrap: wrap` so controls never overlap at `1280px`.

### 2. Per-Chapter Vector `PDF.js` Viewer (`4ba7372`)
- `mode2-poc/worker/render-book.mjs` captures **per-chapter Tagged Vector PDFs** (`chapters/ch_00.pdf`, `chapters/ch_01.pdf`, …) via CDP `Page.printToPDF` with `generateTaggedPDF: true`, emitting `chapterPdf` and `chapterPdfPage` on every manifest page (while retaining `book.tagged.pdf` for chapter 1 compatibility).
- `mode2-poc/gateway/server.mjs` signs `chapterPdfUrl` per page.
- `sdk/backends/exact-backend.js` enables `enablePdfPreview: true` by default (with `?view=pdf|tiles` URL forwarding in `host.html`), caches per-URL PDF documents in `this._pdfDocs`, mounts `.exact-pdf-canvas` **inside** `.exact-page-box` under the annotation/ink/form/watermark overlays, applies theme filters, and scales at physical DPR capped at `4.0` (within the iOS `16,777,216 px` canvas limit).
- **Known caveat:** Blink's print pagination (`Page.printToPDF`) can drift slightly relative to CSS multi-column `text.json` overlay boxes on reflowable chapters (single-page FXL is 1:1). Switching Vector mode to PDF-authoritative `TextLayer` extraction removes that drift.

### 3. Smooth Continuous Per-Line Text Selection (`7f9601b`)
- **Problem:** Previously `_getSelectionRectsPage()` emitted one `<div>` per word/fragment, producing inter-word white gaps, darker double-opacity overlap seams, and `1px` white leading hairlines — and `pointermove` rebuilt the entire selection layer on every pixel move.
- **Fix (`sdk/backends/exact-backend.js`):**
  - Groups selected word/cluster rects by visual line and merges contiguous words into **one continuous horizontal bar per line** (splitting only across wide column gutters `> max(36, lineH * 3.2)`).
  - Snaps vertically adjacent line bars in the same column to their midpoint (eliminating both overlap seams and `1px` leading hairlines).
  - Throttles drag updates via `requestAnimationFrame` with an unchanged `{ wi, ci }` focus guard.
  - Verified visually on `idpf-sous-le-vent-fxl` (`JOE G. PINELLI` paragraph: `6` continuous bars, zero gaps/seams) and `tests/final-mode2-suite.mjs` (`SEL-01 & CPY-04`: `rects=1, copied=23 chars`).

### 4. Word Duplication Fix on Copy (`cb5f38c`)
- **Root cause:** On kerned, small-caps, or custom-font text (`idpf-sous-le-vent-fxl`), `range.getClientRects()` returns multiple rects per word on the same visual line. `render-book.mjs` pushed the **full `wordText` once per rect**, inflating `idpf-sous-le-vent-fxl` page 5 from **`117` real words to `609` entries** (`12,809` extracted chars vs **`2,018` real chars**) and blowing past the 10% copy quota (`1,680` duplicated chars for a `397`-char bio).
- **Fixes:**
  1. `mode2-poc/worker/render-book.mjs` merges same-line `getClientRects()` boxes into **one word entry per line** with all grapheme clusters intact.
  2. `sdk/backends/exact-backend.js` adds a defensive consecutive `(t, u16)` deduplication check in `_syncSelectionText()` for older rendered artifacts.
  3. `keydown` `Ctrl+C` no longer calls `e.preventDefault()`, letting the browser's synchronous `copy` event write `e.clipboardData.setData('text/plain', text)` directly (with an async `copySelection()` fallback only if `copy` does not fire).
- **Verified:** Re-rendered `idpf-sous-le-vent-fxl` (`12,809` → **`2,018` chars**, page 5 `609` → **`117` words**), copied `152` clean accented French chars (`Copied 152 chars (49 left)`), and passed **`24/24`** Chromium tests.
- **Copy quota note:** `server.mjs` enforces a 10% DRM copy quota (`Math.max(50, Math.floor(totalChars * 0.1))`). On short POC samples like `idpf-sous-le-vent-fxl` (`2,018` chars), the cap is `201` chars — selecting all `397` chars of the bio is intentionally blocked with `Copy blocked (quota: 201 left, need 397)`.

### 5. Local vs. Vercel Hosting Boundary
- `vercel.json` deploys `.` as a **static site only** (`outputDirectory: "."`, `/` → `/host.html`, skipping `npm install`).
- **`/` (`Blitz WASM`)** and **`/?backend=dom` (`Plan D`)** run fully client-side on Vercel (`pkg/pro_bg.wasm` and `pkg/dom/epub_dom_bg.wasm` are tracked in git).
- **`/?backend=exact` (`Mode 2`)** requires a live backend (`mode2-poc/gateway/server.mjs`), rendered book artifacts (`mode2-poc/artifacts/` is gitignored), and `perfect-freehand` / `pdfjs-dist` (`mode2-poc/node_modules/` is gitignored). To host Mode 2 publicly, either deploy `server.mjs` + artifacts to a Node/Docker host (Render/Railway/Fly.io), split Vercel frontend + proxied backend, or vendor dependencies with a static read-only demo fallback.

### 6. Local Corpus Snapshot (Uncommitted Rendered Artifacts)
Locally `mode2-poc/artifacts/` now indexes **23 books** (all re-rendered cleanly with `pages/NNNN.pdf` + `1×–4×` PNG tiles + tight links + `anchorY` + `Intl.Segmenter` + vertical sorting, `0` warnings, `0` failed): the 15 baseline books, 7 additional W3C/IDPF multi-layout multi-page books (`idpf-cole-voyage-fxl` 6p, `idpf-sous-le-vent-fxl` 6p, `idpf-childrens-lit` 7p, `idpf-kusamakura-jp-vert` 3p vertical Japanese CJK, `idpf-mymedia-av` 6p, `idpf-quiz-bindings` 4p, `idpf-vertical-manga` 6p), and the real-world EPUB 2 upload `geographyofbliss_onechapter` (9p, `15,941` chars).

---

## Part V — Current Scenario & Complete Browser Internals (Chapters 22–26)

### Chapter 22 — Vector PDF Pipeline, Pixel Snapping & Infinite-Sharp Zoom
- **Why PNG tiles alone blur:** PNG stores a fixed grid of pixels; once `zoom × devicePixelRatio` exceeds tile resolution, the compositor bilinearly stretches pixels into soft edges. **Per-page Vector PDFs (`pages/NNNN.pdf`)** store Bézier glyph outlines and embedded font subsets, so `PDF.js` re-rasterizes crisp glyphs at every zoom level.
- **0.0 px overlay alignment:** Calling `Page.printToPDF` once per chapter used Blink's *print* pagination engine, drifting against CSS multi-column *screen* pagination. `render-book.mjs` now exports each column independently (`@page { size: Wpx Hpx; margin: 0; }`, `width: sx + W; margin-left: -sx`, `pageRanges: '1'`), giving **`0.0 px` drift** against `text.json` and cutting payloads **`4.3×–39.5×`** versus `1×–4×` PNG tiers.
- **Opaque canvas & fractional DPR snapping:** `getContext('2d', { alpha: false })` skips unnecessary alpha compositing. `physW = Math.round(targetCssW * dpr)` and `exactCssW = physW / dpr` with `transform: none` yield `driftX = 0, driftY = 0` on Windows 125%/150% displays.
- **Beating the `16,777,216 px` canvas ceiling:** Above `16.7 MP`, `exact-backend.js` switches to **viewport-clipped tiled rendering** (`[1, 0, 0, 1, -renderX, -renderY]` transform matrix, `128 px` overscan) so zoom stays razor-sharp all the way to **`1000%`** (`600% × DPR 2` renders a `2.46 MP` slice for a `50.9 MP` logical page).
- **Offscreen double buffering & cursor-anchored pinch-to-zoom:** Next zoom frames paint to an offscreen `<canvas>` and swap atomically via `drawImage()` (zero white flash). Supports `wheel` (`ctrlKey`/`metaKey`) and Safari `gesturestart`/`gesturechange`, pinning the document point under `(clientX, clientY)`.
- **Honest trade-off vs. live HTML:** 2D `<canvas>` uses grayscale anti-aliasing instead of OS RGB subpixel ClearType hinting (~5% softer at 100%). Amazon Kindle Cloud Reader solves infinite sharpness + DRM with randomized SVG `<path>` glyph outlines + invisible DOM overlay; because `PDF.js` removed `SVGGraphics` in v4, viewport-clipped Vector PDF + `text.json` delivers equivalent sharpness while keeping Devanagari, Arabic, CJK, and MathML shaping intact.

### Chapter 23 — Complete 8-Layer Interaction Stack & O(1) Drawing
| Layer | Element | Mechanism |
|---|---|---|
| `z: 1` | `.exact-pdf-canvas` (fallback `.exact-page-img`) | Visual page only (`pointer-events: none`); theme filters apply strictly here. |
| `z: 2` | `.exact-hl-layer` | Highlights, search boxes, TTS box, `.exact-anchor-pulse` (`multiply` / `screen` blend; `normal` when `:empty`). |
| `z: 3` | `.exact-sel-layer` | **Flat single-alpha selection:** parent `opacity: 0.30` (dark `0.38`) + solid opaque `#3b82f6` child rects (zero double-alpha seams on MathML/Devanagari). |
| SR | `.exact-sr-layer.exact-sr-only` | Visually clipped semantic text & figure `alt` text for screen readers. |
| `z: 4` | `.exact-interaction-layer` | Pointer drags for selection, shapes, eraser; elevates to `z: 7` during shape/eraser tools. |
| `z: 6` | `.exact-form-layer` | Real HTML inputs/controls + tight `.exact-link-hit` links, **proportionally scaled** via `_syncFormLayerScale()` (`transform: scale(sx, sy)` from `0 0`). Solid `#f8fafc` `<details>` backing prevents ghost bleed. |
| `z: 7` | `.exact-ink-wrap` / `.exact-ink-layer` | `<svg viewBox="0 0 W H" preserveAspectRatio="xMidYMid meet">` **above** forms; `pointer-events: none` outside Pen mode. |
| `z: 8` | `.exact-watermark` | Forensic session watermark footer (`pointer-events: none`). |

- **Zero-deformation O(1) drawing & exact commit parity:** `preserveAspectRatio="xMidYMid meet"` locks shape aspect ratios across zoom (verified ellipse ratio **`2.024 → 2.024`**, `0.000` drift at `200%`). Completed strokes cache `_cachedD`/`_cachedW`/`_cachedH` for `O(1)` redraws; active drags throttle via `requestAnimationFrame` updating only the active SVG node.
  - **Post-confirm reshaping fix (`sdk/backends/exact-backend.js`):** Previously `endStroke()` ran `mode2_simplify_stroke_rdp(flat, 0.0008)` on `pointerup`, dropping control points and visibly morphing `perfect-freehand`'s streamlined curve after release (and leaking `_cachedD` into `localStorage`/server JSON payloads). Removed post-confirm mutation, added a shared `computeInkPathD()` / `INK_STROKE_OPTS` helper, added capture-time micro-jitter filtering (`< 0.0002` normalized distance & `<= 0.05` pressure delta), captured final `pointerup` coordinates (preserving stylus drag pressure on release), locked `_cachedD` on commit, and stripped `_cached*` via `serializeStroke()` before persistence.
  - **Verified (`tests/verify-drawing-parity.mjs`):** Pen freehand `<path d="...">` (`8,646` chars, `37` pts) matched **100% byte-for-byte** before `pointerup` === after `pointerup` === after `200%` zoom === after full page reload; `Rect`, `Oval`, and `Line` attributes matched identically; zero `_cachedD` leak.

### Chapter 24 — Generalized Text, Hyperlinks, Deep Links, Search & Live Thumbnails
- **CJK/Thai segmentation & vertical Japanese:** `Intl.Segmenter(lang, { granularity: 'word' })` + `wm: "vertical-rl" | "vertical-lr"` column sorting (right→left, top→bottom) + X-weighted `_hitTestCluster()`.
- **Backwards & RTL selection:** Clears stray native `window.getSelection()` on drag start; `_nearestClusterInWord()` handles RTL right→left snapping and nearest-boundary LTR/vertical projection.
- **Tight per-line hyperlinks & history:** `Range.getClientRects()` merged per line (supports `href` & SVG `xlink:href`), POSIX `_resolveRelativeSpineHref()`, `elementIds[]` + `anchorY`, `history.pushState()` + `popstate` Back/Forward history, `1.4 s` `.exact-anchor-pulse`, `> 5 px` drag-vs-click guard, and `links-passthrough` outside `select` mode.
- **Deep-link `?page=` precedence & save guard:** Explicit URL `?page=N` / `?section=ID` skips `_loadProgress()` override; monotonic `_progressSeq` drops stale reads and superseded `500 ms` saves.
- **Cross-line spacing & TTS:** Inserts space on `sp === 0` (non-CJK, non-hyphenated) in `_syncSelectionText()` and `startReadAloud()`; TTS awaits `_fetchTextData(nextIdx)`.
- **Floating Search Bar & capture-phase `Ctrl+F`:** Top-right floating card with `Aa` case-sensitive toggle (`&caseSensitive=1`), live `1/5` counter, `↑`/`↓`/`×`, `180 ms` debounced search, and capture-phase `Ctrl+F`/`Cmd+F` handler.
- **Live miniature SVG thumbnails:** Fixed `host.html` global `button { height: 28px; }` collision with `height: auto !important; flex-shrink: 0; overflow: hidden; padding: 3px !important;`; added `_refreshThumbOverlay(pageIndex)` synced on draw/highlight/undo/redo/clear + smooth `scrollIntoView` + `aria-current="page"`.

### Chapter 25 — Universal EPUB Upload, EPUB 2 `.xml` Normalization & Browser Quirks
- **Live Upload (`POST /api/books/upload`):** `25 MB` ZIP cap, PK magic-byte check, `epub-core` WASM staging, `<script>` stripping, DRM rejection, orphan cleanup on failure, instant dropdown refresh and render.
- **EPUB 2 `.xml` spine fix:** Real-world `geographyofbliss_onechapter.epub` used `OEBPS/cover.xml`, which pushed Chrome into XML DOM mode (`root.style === undefined`). `server.mjs` now normalizes **all** spine extensions (`.xhtml`, `.xml`, `.htm`, `.svg` → `.html`) and strips `<?xml …?>`. Result: `9p`, `15,941` chars, `0` warnings.
- **Cross-browser hardening:** `contentEditable="plaintext-only"` falls back to `"true"` + plain-text `paste` sanitizer (Firefox `< 136`); `CSS.escape()` fallback for older Safari/WebViews.
- **Honest platform limits:** Native `<input type="date">`/`color`/`<audio>` UI varies by OS; `speechSynthesis` uses OS voices; MathML `<msqrt>` radical bars lack text nodes across all Mode 2 browsers (shared server `text.json`); Mode 2 font resizing requires server re-pagination (*Option A* warm cache or *Option B* pre-baked tiers).

### Chapter 26 — Current Production Snapshot (`72 / 72` Cross-Browser Parity)
- **Clean single-mode UI (`host.html`):** Removed `backend-select`, `WASM` badge, `Original Pages | Flowing Text` toggle, `#reflow-bar`, `A+`, `Editor`, and `#source-drawer` (`?backend=dom` / `?backend=blitz` remain accessible via URL query).
- **Verified parity (`tests/final-mode2-suite.mjs`):**
  - Chromium: **`24 / 24 PASSED`** (`mode=pdf backingW=1040`, `390px: sizerW=366`, copy `23 chars`)
  - Firefox: **`24 / 24 PASSED`**
  - WebKit (Safari engine): **`24 / 24 PASSED`**
  - Total: **`72 / 72 PASSED`** with identical geometry across all three engines.
- **All `23 / 23` local corpus books re-rendered cleanly (`0` warnings, `0` failed):** notably `idpf-mymedia-av` (`104,665` → `11,770` chars, `8.9×` dedupe), `idpf-mahabharata-devanagari` (`20p`, `19,753` chars in the earlier baseline batch; `38p`, `41,471` chars in the full merged `book.tagged.pdf` / `open-kfx` run), `idpf-kusamakura-jp-vert` (`3p`, `8,474` chars, `391` vertical columns), `idpf-wasteland-obf-font` (`6p`, `5,191` chars, `3` obfuscated fonts), and `geographyofbliss_onechapter` (`9p`, `15,941` chars).

---

## Part VI — Open-KFX Hybrid Final Architecture & Research Benchmarks (Chapters 27–28)

> **Status:** Consolidated directly inside this repo at [`open-kfx/`](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/open-kfx/Cargo.toml) (`MIT OR Apache-2.0`, self-contained relative paths to `../plan-d/crates/epub-core`, `../src/font.ttf`, and `../src/font-bold.ttf`, zero hardcoded host paths; `open-kfx/target/` and `open-kfx/data/` gitignored). Previously built and E2E verified from the sibling `../open-kfx/` workspace; `../hayro-pdf-poc/` holds the initial comparison POC. **Do not delete `plan-d/`** — `plan-d/crates/epub-core` is the shared pure-Rust core for Mode 2 and `open-kfx`, and Plan D remains the EU European Accessibility Act (June 28, 2025) accessible reflow fallback.

### Chapter 27 — From Mode 2 (PDF.js) to Open-KFX Hybrid (Kindle-Style Vector SVG + Parley Reflow)

#### 1. Engine Comparison Verdict
| Engine / Approach | Verdict | Key Evidence |
|---|---|---|
| **Mode 2 + Open-KFX Hybrid** *(Chromium ingest once → `hayro-svg` + `parley` + `axum`)* | **Recommended final architecture** | Full modern CSS/MathML/RTL/Devanagari compatibility via one-time offline Chromium ingest; **zero Chromium at runtime**; infinite vector sharpness with zero `16.7 MP` iOS canvas cap; MIT/Apache-2.0 commercial licensing. |
| **Plan A — Blitz** (`blitz-* 0.3.0-beta.7`) | **Experimental / reference** | Verified in `Cargo.lock` that Blitz already embeds Servo's **`html5ever 0.40.1` + `stylo 0.25.0`** alongside `taffy 0.16.1` and `parley 0.14.0`; still lacks mature CSS fragmentation, MathML, and multilingual fallback fonts. |
| **Plan D — Sandboxed Host DOM** | **Keep (A11y + shared core)** | Provides EU EAA (June 28, 2025) screen-reader/reflow compliance and hosts the shared `epub-core` crate reused by Mode 2 and `open-kfx`. |
| **CREngine** (`buggins/coolreader`) | **Rejected for commercial core** | `GPLv2` copyleft; no `display: flex`, `display: grid`, MathML, forms, JS, or native DOM accessibility. (Experimental adapter reverted cleanly.) |
| **Full Servo → WASM** | **Not practical** | `wasm32-unknown-unknown` lacks native OS threads; SpiderMonkey/WebRender/OS deps block browser-hosted WASM. Native Servo loses instant web URLs. |

#### 2. Offline One-Time Ingestion & `hayro-svg` POC (`../hayro-pdf-poc/`)
Instead of keeping Chromium running on reader servers, Chromium executes **once at ingestion** to produce per-page vector PDFs (`pages/NNNN.pdf`). Pure-Rust **`hayro 0.10.0` + `hayro-svg 0.10.0`** (MIT/Apache-2.0, `#![forbid(unsafe_code)]`) converts each PDF page into Kindle Cloud Reader-style `<defs>`/`<use>` glyph-path SVGs (`0` `<text>` elements):

| Sample Page | PDF Size | Raw SVG | **Gzipped SVG** | Convert Time | Structure |
|---|---:|---:|---:|---:|---|
| `repo-samples-p1` | `66.0 KB` | `146.1 KB` | **`28.9 KB`** | `15.2 ms` | `90 defs / 554 uses / 0 <text>` |
| `complex-workbook-p1` | `208.4 KB` | `410.0 KB` | **`116.1 KB`** | `53.2 ms` | `173 defs / 372 uses / 0 <text>` *(known visual caveat: top skewed purple pill white text slightly clipped in `hayro-svg`; `vello_cpu` renders cleanly)* |
| `mahabharata-p4` | `49.1 KB` | `289.1 KB` | **`60.5 KB`** | `17.3 ms` | `108 defs / 928 uses / 0 <text>` |
| `sous-le-vent-p5` | `46.8 KB` | `165.0 KB` | **`21.6 KB`** | `13.6 ms` | `67 defs / 724 uses / 0 <text>` |
| `arabic-rtl-p1` | `53.0 KB` | `251.8 KB` | **`36.3 KB`** | `19.2 ms` | `132 defs / 1240 uses / 0 <text>` |

#### 3. Four-Crate Pure-Rust `open-kfx` Workspace (`MIT OR Apache-2.0`)
Reuses `../pro/plan-d/crates/epub-core` with a compact release profile (`opt-level = "s"`, `lto = "thin"`, `codegen-units = 1`, `debug = false`, `strip = true`):
- **`crates/book-ir`** (`rkyv 0.8.18`, `rstar 0.12.2`): Versioned `BookIrV1` zero-copy archive (`book.ir.rkyv`), `O(log n)` `SpatialPageIndex`, stable `SourceAnchor { spine_href, src_id, u16_start, u16_end, quote, prefix, suffix }`, plaintext-stripped `ProtectedPageGeometry` (bbox-only), `extract_selected_text()` (with cross-line space rule), `search_literal()`, and `recover_anchor()`.
- **`crates/svg-protect`** (`hayro-svg 0.10.0`): PDF → `<defs>`/`<use>` SVG converter (`<text>=0`), per-session HMAC-SHA256 `<defs>` glyph-ID shuffler (`shuffle_svg_ids_for_session`), and `ingest` binary.
- **`crates/reflow-ir`** (`parley 0.14.0`, `harfrust 0.16.2`): Track A KFX-style live reflow using pure-Rust HarfBuzz shaping with locked embedded `PT Serif` (`system_fonts: false`, mapped to `GenericFamily::{Serif, SansSerif, SystemUi}`). Shapes once and cheaply re-breaks lines across font sizes and viewport widths.
- **`crates/kfx-gateway`** (`axum 0.8.9`): Zero-Chromium runtime gateway on port **`4192`** *(port `4190` is blocked as a Chromium/Undici bad port)*. Enforces HMAC-SHA256 TTL URLs (`403` on tamper/expiry), `HttpOnly` session cookies, canonical `is_inside_dir()` path validation, per-session shuffled SVGs, bbox-only `geometry.json`, server-gated copy (`epub_core::mode2::validate_copy_quota`), server-side search, live `parley`+`harfrust` reflow, single-source-of-truth SM-2 (`epub_core::mode2::apply_sm2_review`), and unconditional `404` on `/private/*`.

#### 4. Ingested Books (`5 / 5`, `57` Pages in `4.16 s`) & Verified E2E Suite
| Book ID | Pages | `book.ir.rkyv` | Total SVG | Chars | 10% Copy Quota | Ingest Time |
|---|---:|---:|---:|---:|---:|---:|
| `repo-samples` | `5` | `37,632 B` | `832,587 B` | `3,403` | `340` | `339.5 ms` |
| `complex-workbook` | `2` | `12,800 B` | `535,231 B` | `936` | `93` | `148.9 ms` |
| `idpf-mahabharata-devanagari` | **`38`** | `555,728 B` | `9,961,048 B` | `41,471` | `4,147` | `2,705.5 ms` |
| `idpf-arabic-rtl` | `6` | `121,736 B` | `1,721,229 B` | `9,718` | `971` | `466.8 ms` |
| `idpf-sous-le-vent-fxl` | `6` | `25,192 B` | `515,526 B` | `2,018` | `201` | `502.5 ms` |

- **E2E verification (`verify-open-kfx.mjs`):** `5` books listed; `<text>=0` with per-session shuffled glyph IDs (e.g., `['kf04ec5dbcaac', 'k9e6cd7c6ef91']`); `0` plaintext words in `geometry.json`; `403` tampered/expired HMAC; `404` `/private/book.ir.rkyv`; server-gated copy returned `"Chapter 1 Deterministic Typography"` (`engine: "rust-epub-core"`, `403` over quota); search returned `3` bbox hits for `"Blitz"`; reflow re-broke `fs14: 9 lines` → `fs28: 20 lines`; SM-2 returned `{ ease: 2.5, engine: "rust-epub-core", interval: 1, reps: 1 }`; `5/5` Rust crate unit tests passed.
- **Honest security & DRM boundary:** Per-session SVG `<defs>` glyph-ID shuffling removes trivial plaintext scraping and stops naive `text.json` extraction, **but it is anti-scraping deterrence — NOT unbreakable DRM** (visual outline hashing or SSIM matching can still reconstruct glyphs). For certified commercial DRM, evaluate **EDRLab WCP v1.0** (Readium LCP).

### Chapter 28 — B2B Commercial Packaging, Browser Matrix & GA Roadmap
- **Clean IP & 3 sellable B2B models:** Because `epub-core`, `book-ir`, `svg-protect`, `reflow-ir`, and `kfx-gateway` are all `MIT OR Apache-2.0` (with zero GPL/AGPL dependencies like CREngine), the architecture can ship as:
  1. **Managed SaaS API** — publisher uploads `.epub` → signed SVG/IR/reflow endpoints + usage metering.
  2. **Self-Hosted Docker VPC Images** — isolated ingestion worker (pinned Chromium + `hayro-svg`) and lightweight zero-Chromium `kfx-gateway` runtime container.
  3. **Commercial Rust Crate + TypeScript SDK License** — embed `book-ir`, `svg-protect`, `reflow-ir`, and the unified client SDK directly inside customer apps.
- **P0 remediation & browser matrix verified (`def3e10`, Playwright `^1.66.0` on Windows):**
  - `ISS-01`: Safari 26 `mix-blend-mode: multiply` alpha fallback (`data-blend-fallback="alpha"`, `setBlendFallback()`) + `hasPdf` `pagePdfUrl` fix.
  - `ISS-02`: Real screenshot & overlay parity test (`tests/mode2-visual-parity.mjs`, `520×680`, Chromium vs Firefox `4.091%` AA diff, Chromium vs WebKit `5.181%` AA diff).
  - `ISS-03`: Complete merged `book.tagged.pdf` via `pdf-lib` (`idpf-mahabharata-devanagari` `38/38` pages, `1,317,027 B`, `0` warnings).
  - `ISS-04`: Multi-stage `mode2-poc/Dockerfile` (`rust-builder`, `node-builder`, `runtime`, `qpdf`, Noto fonts, `tini`, non-root `prepag`).
  - Playwright engine builds tested: **`chromium-1259`** (`chromium_headless_shell-1259`), **`firefox-1586`**, **`webkit-2405`**.
- **Remaining GA roadmap:**
  1. Replace local disk artifacts/state with **S3/R2 object storage + Postgres (`sqlx`)** and Redis/job-queue ingestion workers.
  2. Bundle **Noto multilingual fallback fonts** (Devanagari, Arabic, CJK) inside `reflow-ir` so Track A reflow covers non-Latin books.
  3. Audit **all 23 corpus books** through `hayro-svg` (and fix the `complex-workbook` skewed-pill clipping upstream or via fallback raster layer).
  4. Run real-device QA on **macOS Safari 26, iOS Safari/WKWebView, and Android Chrome/WebView** (plus EDRLab WCP v1.0 evaluation if publisher-grade DRM is required).
  5. Unify the Mode 2 Node gateway and `open-kfx` Rust gateway behind one versioned `BookIrV1` API contract (and regenerate the EN/Hinglish PDF monographs once disk space allows).
