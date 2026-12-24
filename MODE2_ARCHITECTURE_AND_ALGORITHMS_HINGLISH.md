# Mode 2 & Plan D E-Publication Engine — Architecture & Algorithms (Hinglish Edition)

> **Purpose:** Yeh document [MODE2_ARCHITECTURE_AND_ALGORITHMS.md](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/MODE2_ARCHITECTURE_AND_ALGORITHMS.md) aur [Mode2_and_PlanD_Complete_Engineering_Monograph_Hinglish.pdf](file:///c:/Users/Krishana%20dubey/webassembly-examples/pro/Mode2_and_PlanD_Complete_Engineering_Monograph_Hinglish.pdf) ka **simple Hinglish companion** hai — bina kisi technical detail ko chhupaye. Har browser internal, layer, algorithm, edge case aur `72/72` parity result yahan explained hai.

---

## Part I — Poora System Architecture (Simple Overview)

### 1. Problem kya tha aur Dual-Mode ne kaise solve kiya?
Jab koi EPUB reader sirf user ke browser DOM par depend karta hai (`epub.js`, `foliate-js`, ya sirf Plan D), tab 3 alag engines — **Blink** (Chrome/Edge), **Gecko** (Firefox), aur **WebKit** (Safari/iOS) — apna-apna layout banate hain:
- **HarfBuzz vs CoreText:** Is repo ke live test mein same Hindi `<h1>` heading Chrome & Firefox mein **`86px` (2 lines)** aayi aur WebKit mein **`43px` (1 line)** — seedha aadhi height!
- **CSS Fragmentation bugs:** Firefox `orphans`/`widows` support nahi karta; WebKit Flex/Grid ke andar `break-inside: avoid` drop kar deta hai.
- **Browser updates:** Bina aapke deploy ke ek browser update page breaks shift kar deta hai.

**Dual-Mode Solution (Google Play Books / Kindle / VitalSource jaisa):**
- **Mode 2 (Exact / Pre-Paginated):** EK pinned server-side `chrome-headless-shell` layout banata hai → client ko **per-page Vector PDF (`pages/NNNN.pdf`)** + `text.json` v2 + `forms.json` + thumbnails + `perfect-freehand` ink milta hai. **Zero browser hacks, identical layout har browser par.**
- **Mode 1 (Plan D — Reflowable / EU EAA):** Chhota `epub-core` WASM + sandboxed live DOM (`sandbox="allow-same-origin"`, bina `allow-scripts`), font size/theme reflow aur screen-reader compliance ke liye — `page-map.json` + CFI se Mode 2 ke saath synced.

### 2. End-to-End Pipeline
1. **Publisher EPUB 3** →
2. **Pure-Rust `epub-core`** (safe ZIP quotas, OPF/NAV/NCX, XXE-safe XML, CSS sanitizer, CSP) →
3. **Pre-Pag Worker** (`render-book.mjs`: IDPF/Adobe font decode + pinned `chrome-headless-shell`, air-gapped, JS off) →
4. **Signed Gateway** (`server.mjs`: HMAC-SHA256 TTL URLs, HTTP `206` ranges, 10% copy quota, watermark, live `.epub` upload) →
5. **Web Client SDK** (`exact-backend.js` Mode 2 + `dom-backend.js` Plan D).

---

## Part II — Raw Internals, Rust/WASM & Security

- **Safe ZIP Quotas (`archive.rs`):** `MAX_ENTRIES = 4,096`, `MAX_ENTRY_BYTES = 20 MiB`, `MAX_TOTAL_BYTES = 100 MiB`, `MAX_COMPRESSION_RATIO = 100:1`. Header sizes par trust nahi karta — har read `.take()` cap use karta hai aur Zip-Slip (`..`, `\`, `%2e%2e`, `%252e%252e`) reject karta hai.
- **XXE-Safe XML (`opf.rs`):** `quick-xml` (zero DTD fetch, zero entity expansion); purane EPUB 2 `<!DOCTYPE ncx>` safely ignore hote hain.
- **CSS Sanitizer (`security.rs`):** `@import`, remote `url()`, `expression()`, `behavior:` strip hote hain aur `position: fixed` neutralize hota hai.
- **Font De-Obfuscation (`deobfuscate.rs`):** IDPF SHA-1 XOR (first `1,040 B`) aur Adobe UUID XOR (first `1,024 B`) memory mein decode hote hain (`wasteland-woff-obf.epub` ke sabhi 3 WOFF fonts decoded). Real DRM reject hota hai.
- **Shared Rust/WASM (`plan-d/crates/epub-core/src/mode2.rs`, `pkg/dom/epub_dom_bg.wasm` = `277,570 B`):** 9 exported functions (`mode2_compute_view_scale`, `mode2_validate_copy_quota`, `mode2_sm2_review`, `mode2_hit_test_stroke_eraser`, `mode2_hit_test_shape_eraser`, `mode2_simplify_stroke_rdp`, `mode2_find_best_anchor`, `mode2_grade_responses`, `mode2_merge_contiguous_rects`). `23/23` Cargo unit tests pass.
- **Plan D 32-Byte Linear-Memory ABI (`geom.rs`):** `#[repr(C)]` 32-byte record (`20,000` rects = `625 KiB`, `< 0.5 ms`, zero GC stutter). `D-i` CSS multi-column use hota hai (DOM clone nahi hota).
- **Web Sandbox (`CVE-2026-34529` defense):** Kabhi `allow-scripts` + `allow-same-origin` ek saath nahi dete. WebKit ke rAF hang ka fix: parent `window.requestAnimationFrame()`.
- **Gateway Security (`server.mjs`):** Exact `PUBLIC` static allowlist, `/books/:id/private/*` blocked (`404`), `64 KiB` JSON limit (`413`), `Origin` vs `Host` CSRF check (`403`), HMAC-SHA256 `timingSafeEqual` (`403` on tamper/expiry), HTTP `206` range streaming, `10%` copy quota (`400 bad_chars` on invalid ints), atomic `state.json`.

---

## Part III — Unsupported Tags (Google Play Books / Kindle Reality)

| Tag / Feature | Mode 2 mein kya hota hai | Solution / Industry approach |
|---|---|---|
| `<script>` (JS quizzes/games) | Disabled (`javaScriptEnabled: false`) | Trusted labs ke liye alag cookie-less widget iframe |
| `<canvas>` (JS drawing/sims) | Blank box | `perfect-freehand` SVG `canvas-pad` overlay in `.exact-form-layer` |
| `<input>`, `<textarea>`, `<select>`, `<button>`, `contenteditable`, `<details>`, `<audio>`/`<video>` | Capture ke waqt masked | **Solved page ke upar!** `forms.json` + `.exact-form-layer` + Rust grading & HTTP `206` |
| `@keyframes`, `transition`, SVG `<animate>`, GIF/APNG | Frame 0 frozen | Overlay `<video>` ya live DOM mode |
| `<iframe>`, `<object>`, `<embed>` | Blocked | Alag trusted widget origin |
| `position: fixed` / `sticky` | Neutralized | Reader shell chrome |
| Remote URLs (`@import`, CDN) | Blocked (air-gap) | EPUB ke andar bundle karna zaroori |
| Live font reflow | Static page par N/A | Mode 1 (Plan D) ya Option A/B server re-pagination |

---

## Part IV — Current Scenario & Complete Browser Internals

### 1. Vector PDF Pipeline & Infinite-Sharp Zoom (`1000%` tak)
- **Kyun PNG blur hota hai:** PNG ek fixed pixel grid hai; zoom karne par browser pixels stretch (bilinear blur) kar deta hai. **Per-page Vector PDF (`pages/NNNN.pdf`)** mein mathematical Bézier outlines hote hain, isliye har zoom par fresh crisp render hota hai.
- **`0.0 px` drift:** Chapter-level `Page.printToPDF` print pagination engine use karta tha aur multi-column screen layout se drift karta tha. Ab har column alag masked `pages/NNNN.pdf` export hota hai (`@page { size: Wpx Hpx; margin: 0; }`, `width: sx + W; margin-left: -sx`, `pageRanges: '1'`), payload **4.3×–39.5×** chhota!
- **Opaque canvas + Fractional DPR snap:** `getContext('2d', { alpha: false })` + `physW = Math.round(targetCssW * dpr)` + `exactCssW = physW / dpr` (`transform: none`) → Windows 125%/150% par bhi `driftX = 0, driftY = 0`.
- **Beating `16,777,216 px` canvas cap:** `16.7 MP` ke upar **viewport-clipped tiled rendering** (`[1, 0, 0, 1, -renderX, -renderY]`, `128 px` overscan) chalta hai — `600% × DPR 2` par `50.9 MP` page sirf `2.46 MP` slice mein sharp render hota hai!
- **Offscreen double buffering:** Naya zoom frame hidden offscreen `<canvas>` par draw hoke atomic `drawImage()` se swap hota hai — zero white flash.
- **Cursor-anchored pinch-to-zoom:** Chrome/Edge/Firefox `wheel` (`ctrlKey`/`metaKey`) + Safari `gesturestart`/`gesturechange` supported; cursor ke neeche ka exact word wahi tikka rehta hai.
- **Honest AA trade-off:** 2D `<canvas>` grayscale AA use karta hai (OS ClearType RGB subpixel hinting se ~5% soft at 100%). Amazon Kindle Cloud Reader bhi randomized SVG `<path>` glyph outlines + invisible DOM overlay use karta hai.

### 2. Complete 8-Layer Interaction Stack
| Layer | Element | Internal Mechanism |
|---|---|---|
| `z: 1` | `.exact-pdf-canvas` | Visual page (`pointer-events: none`); theme filters sirf yahin. |
| `z: 2` | `.exact-hl-layer` | Highlights, search hits, TTS box, `.exact-anchor-pulse` (`multiply`/`screen`, `normal` when `:empty`). |
| `z: 3` | `.exact-sel-layer` | **Flat single-alpha selection:** parent `opacity: 0.30` (dark `0.38`) + solid opaque `#3b82f6` child rects (zero double-alpha seams!). |
| SR | `.exact-sr-layer.exact-sr-only` | Screen-reader text & figure `alt` text. |
| `z: 4` | `.exact-interaction-layer` | Selection/shape/eraser pointer drags (`z: 7` in shape/eraser mode). |
| `z: 6` | `.exact-form-layer` | Live HTML controls + tight `.exact-link-hit` links; `_syncFormLayerScale()` (`transform: scale(sx, sy)` from `0 0`); solid `#f8fafc` `<details>` backing. |
| `z: 7` | `.exact-ink-wrap` / `.exact-ink-layer` | `<svg viewBox="0 0 W H" preserveAspectRatio="xMidYMid meet">` forms ke **upar**; `pointer-events: none` outside Pen mode. |
| `z: 8` | `.exact-watermark` | Forensic session watermark footer (`pointer-events: none`). |

- **O(1) Zero-Deformation Drawing:** `preserveAspectRatio="xMidYMid meet"` se ellipse aspect ratio zoom par lock raha (**`2.024 → 2.024`**, `0.000` drift at `200%`). Completed strokes cache `_cachedD`/`_cachedW`/`_cachedH`; active strokes/shapes `rAF` throttle use karte hain.

### 3. Generalized Text, Hyperlinks, Deep Links, Search & Live Thumbnails
- **CJK/Thai + vertical Japanese:** `Intl.Segmenter(lang, { granularity: 'word' })` + `vertical-rl`/`vertical-lr` column sorting (right→left, top→bottom) + X-weighted `_hitTestCluster()`.
- **Backwards & RTL selection:** Drag start par native `window.getSelection()` clear; `_nearestClusterInWord()` RTL right→left edge snapping aur nearest-boundary matching handle karta hai.
- **Tight per-line hyperlinks + history:** `Range.getClientRects()` merged per line (`href` & SVG `xlink:href`), `elementIds[]` + `anchorY`, `history.pushState()` + `popstate` Browser Back, `1.4 s` `.exact-anchor-pulse`, `> 5 px` drag guard, aur `links-passthrough` non-`select` tools mein.
- **Deep-link `?page=` precedence & save guard:** Explicit `?page=N` / `?section=ID` ko `_loadProgress()` override nahi karta; monotonic `_progressSeq` stale reads aur superseded `500 ms` saves drop karta hai.
- **Cross-line spacing & TTS:** `sp === 0` (non-CJK, non-hyphenated) par automatic space insert hota hai; TTS next page par `_fetchTextData(nextIdx)` await karta hai.
- **Floating Search Bar & `Ctrl+F`:** Sleek top-right card (`Aa` case-sensitive toggle, `1/5` counter, `↑`/`↓`/`×`, `180 ms` debounce) + capture-phase `Ctrl+F`/`Cmd+F`.
- **Live SVG Thumbnails:** `host.html` ke global `button { height: 28px; }` collision ko `height: auto !important; flex-shrink: 0; overflow: hidden; padding: 3px !important;` se fix kiya; `.exact-thumb-overlay` draw/highlight/undo/redo/clear par sync hota hai.

### 4. Universal EPUB Upload & Current `72/72` Parity Snapshot
- **Live upload (`POST /api/books/upload`):** `25 MB` cap, PK ZIP check, `epub-core` WASM staging, `<script>` strip, DRM reject, orphan cleanup, aur **universal `.xhtml`/`.xml`/`.htm`/`.svg` → `.html` normalization** (`<?xml …?>` strip). Isse real-world EPUB 2 `geographyofbliss_onechapter.epub` (`OEBPS/cover.xml`) cleanly render hua (**`9p`, `15,941` chars, `0` warnings**).
- **Cross-browser hardening:** `contentEditable="plaintext-only"` fallback `"true"` + plain-text paste sanitizer (Firefox `< 136`); `CSS.escape()` fallback.
- **Verified tests (`tests/final-mode2-suite.mjs`):**
  - **Chromium:** `24 / 24 PASSED`
  - **Firefox:** `24 / 24 PASSED`
  - **WebKit (Safari engine):** `24 / 24 PASSED`
  - **Total: `72 / 72 PASSED`** identical geometry across all three engines.
- **Corpus:** **`23 / 23`** local books cleanly re-rendered (`0` warnings, `0` failed), incl. `idpf-mymedia-av` (`104,665` → `11,770` chars, `8.9×` dedupe), `idpf-mahabharata-devanagari` (`20p`), `idpf-kusamakura-jp-vert` (`3p`, `391` vertical columns), `idpf-wasteland-obf-font` (`6p`, `3` obfuscated fonts), aur `geographyofbliss_onechapter` (`9p`).
