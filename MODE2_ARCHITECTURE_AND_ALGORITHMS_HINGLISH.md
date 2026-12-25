# Mode 2 E-Reader — Complete Architecture & Working (Hinglish Guide)

> **Scope:** Yeh guide **sirf current live codebase** ke hisaab se updated hai (Blitz WASM, `pack-portable.mjs`, `dist/portable-epub-reader.html`, aur Plan D UI switcher remove ho chuke hain). Full English technical doc: [MODE2_ARCHITECTURE_AND_ALGORITHMS.md](MODE2_ARCHITECTURE_AND_ALGORITHMS.md) · Ops Runbook: [docs/DEPLOYMENT_RUNBOOK.md](docs/DEPLOYMENT_RUNBOOK.md) · Overview: [README.md](README.md).

---

## 1. Simple Terms Mein Pura System Kya Hai?

Normal web EPUB readers (jo user ke browser DOM mein HTML/CSS render karte hain) Chrome, Firefox aur Safari mein alag-alag layout, fonts aur line breaks dikhate hain.

**Mode 2** ka core idea simple hai:
- **Server par ek pinned `chrome-headless-shell` worker** har EPUB ko **ek baar** pre-paginate karta hai aur har page ka crisp **Vector PDF slice (`pages/NNNN.pdf`)**, **`text.json` v2** (har word + grapheme ke exact coordinates), **`forms.json`**, **thumbnail**, aur **`search-index.json`** banata hai.
- **Client browser** EPUB ka CSS layout bilkul calculate nahi karta — wo sirf PDF.js se **sharp vector PDF** dikhata hai aur uske upar **interactive overlay layers** (selection, highlights, pen/shapes, hyperlinks, forms, audio/video) lagata hai.
- **Shared Rust/WASM Core (`plan-d/crates/epub-core/`, `pkg/dom/`)** security, ZIP quotas, OPF/NAV/NCX parsing, font de-obfuscation, CSS sanitizer, copy quota, grading aur SM-2 logic handle karta hai.
- **Open-KFX Hybrid (`open-kfx/`)** ek alag pure-Rust companion gateway (`:4192`) hai jo Mode 2 PDFs ko `<defs>`/`<use>` protected SVGs (`<text>=0`) mein convert karta hai aur `/api/kfx/*` se proxy hota hai.

---

## 2. Folder Structure (Sirf Jo Abhi Repo Mein Hai)

- **`mode2-poc/gateway/server.mjs`** — Hardened Node server (`:4173`): signed HMAC URLs, HTTP `206` Range streaming, upload auth, atomic `.staging-*` → `.bak-*` swap, `/healthz`, `/readyz`, rate limits, HSTS/`Secure` cookies, search, notes, grading, flashcards, playlists, `/api/kfx/*` proxy.
- **`mode2-poc/worker/render-book.mjs`** — Air-gapped Chromium worker: PDF slices, `book.tagged.pdf`, `text.json` v2, `forms.json`, `<epub:switch>`, single-image cover fit, drawn `<canvas>` detection, `BLOCK_EPUB_JS`, `SOURCE_DATE_EPOCH`.
- **`mode2-poc/Dockerfile`** — Multi-stage Linux worker container (`CFT_SHA256` required + `HEALTHCHECK`).
- **`plan-d/crates/epub-core/`** — Shared Rust EPUB/security/math library (`23/23` tests passing).
- **`open-kfx/`** — Zero-Chromium Rust workspace (reuses `src/font.ttf` & `src/font-bold.ttf`).
- **`sdk/backends/exact-backend.js`** & **`host.html`** — Single-header Mode 2 viewer (no `System` / `Vector (PDF.js)` buttons, no visible watermark text).
- **`scripts/`** — `start-unified.mjs` (`npm start`), `repair-artifacts.mjs`, `serve.mjs`.
- **`.github/workflows/ci.yml`** — Automated CI pipeline.

---

## 3. Kaise Kaam Karta Hai? (Step-by-Step)

1. **Upload (`POST /api/books/upload`, max `64 MB`):**
   - `NODE_ENV=production` mein `UPLOAD_API_KEY` required (`401` agar missing/wrong).
   - Rust `epub-core` ZIP-bomb/Zip-slip check karta hai (`4096` entries, `20 MiB/entry`, `100 MiB` total, ratio `100`), XML ko `quick-xml` se safely parse karta hai (XXE immune), percent-encoded hrefs (`%20`, `%C3%A9`) decode karta hai, aur IDPF/Adobe obfuscated fonts decrypt karta hai.
   - Bitmap-in-spine, SVG-in-spine, aur `.xhtml/.xml/.htm` sab generalized tarike se HTML5 mein wrap/normalize hote hain.
   - **Mixed FXL cover inheritance:** Agar `>= 50%` spine pages `pre-paginated` hain aur cover par `<meta name="viewport">` missing hai, toh wo book ka dominant FXL `(widthPx, heightPx)` inherit karta hai (e.g., `Famous Paintings` jaise books ke liye).
   - Temp folder `.staging-<id>-<rand>` mein render karke success ke baad hi **atomically swap** hota hai — failed upload kabhi existing book delete nahi karta.
2. **Air-gapped Rendering (`render-book.mjs`):**
   - External internet requests **100% aborted** rehte hain.
   - **`BLOCK_EPUB_JS` (default `0`):** Page-load EPUB `<script>` worker ke andar run hota hai (e.g., `trees.epub` ya `interactive-lab` ka `<canvas>` chart). Drawn `<canvas>` (`data-prepag-drawn="1"`) PDF mein safe rehta hai — blank white scratch pad usko cover nahi karta! Jab untrusted EPUBs block karne hon toh `BLOCK_EPUB_JS=1` set kar do.
   - **`<epub:switch>`:** Supported `<epub:case>` (`svg`/`mathml`) ya `<epub:default>` hi rakhta hai, duplicate hidden text hatata hai.
   - **Deterministic slim PDF:** Har page ka `pages/NNNN.pdf` + `sha256Pdf` + `SOURCE_DATE_EPOCH=1700000000` merged `book.tagged.pdf`. `scripts/repair-artifacts.mjs` ne sab **140/140 books** repair kar di (`pdfCountMismatches: 0`, `390/390` pages hashed, `60` orphan `.webp` delete).
3. **Display & Scroll Mode (`exact-backend.js`):**
   - **Paginated:** PDF.js direct CSS size (`transform: none`) + `16.7 MP` se upar (`300%–1000%` zoom) automatic **viewport-tiled rendering**!
   - **Scroll Mode:** Real PDF.js canvases (`MAX_SCROLL_ACTIVE_SLOTS = 7`). Mixed portrait/landscape books ke liye **uniform column width** (`_computeScaleForSlot()`) — sab pages ek clean column mein align hote hain!
   - **Mobile `390×844`:** Zero page horizontal overflow (`scrollWidth === 390`), toolbar internally scrollable.
4. **Interactive Overlays (Har Layer Synchronized):**
   - **Selection (`z:3`):** Single flat blue bar per line, MathML numerator/denominator overlap zero, aur mixed LTR/RTL lines (Hindi + Arabic + emoji) ke beech gap fix (`_collectSandwichedBidiWords`).
   - **Highlights & Search (`z:2`):** `Ctrl+F` server-only NFC search + Safari alpha-blend fallback.
   - **Forms & Audio (`z:6`):** Proportional `transform: scale(sx, sy)` container — `50%` se `1000%` zoom tak sab inputs/buttons/details/transparent `.exact-pad` aligned rehte hain. Pre-selected default values `gradeForms()` mein seed hote hain. `<audio>`/`<video>`/`<track>` signed **HTTP `206` Range** URLs se stream hote hain!
   - **Ink & Shapes (`z:7`):** Forms ke **upar** render hote hain, exact commit parity (pointer release/zoom/reload par shape bilkul change nahi hota).
   - **Visible watermark removed:** Page par koi email/timestamp watermark text nahi dikhta (server header `X-Content-Watermark` aur export header mein audit ke liye rehta hai).

---

## 4. Verified Test Results

- `npm test` (`verify-unified-system` + `verify-drawing-parity`): **`EXIT=0` PASS** (`0` console errors)
- `node tests/final-mode2-suite.mjs --browser=chromium`: **`24/24 PASS`**
- `cargo test --manifest-path plan-d/crates/epub-core/Cargo.toml`: **`23/23 PASS`**
- `node tests/mode2-visual-parity.mjs` (4 books × Chromium, Firefox, WebKit incl. Scroll Mode): **`12/12 PASS`** (`geomOk: true`)
- Live `interactive-lab` (page-load JS chart + `<epub:switch>` + deep link + **`3/3` grading** + signed `audio/wav` `206`): **`PASS`**
- Live `trees.epub` (`BLOCK_EPUB_JS=0`): **`HTTP 201`**, `5` PDF pages
- `20`-way concurrent manifest load: **`20/20 HTTP 200`**
- Security & secret scan: traversal/bad-UTF-8/dotfile/`private/` sab **`400`/`404`**, **`SECRET_HITS: 0`**

## 5. Honest Limits (Kya Nahi Hota Abhi)

- **Click-driven EPUB JS (`button.onclick`):** Static PDF ko client browser mein repaint nahi kar sakta — page-load JS hi worker mein chalta hai; quiz checking server-side `private/answer-key.json` se hoti hai.
- **Copy quota ≠ unbreakable DRM:** `text.json` selection/search ke liye plaintext words bhejta hai — quota sirf deterrence/audit hai, hardware DRM nahi.
- **Not yet supported:** `.smil` audio-text sync playback, `epub:trigger`, `<object>`/`<embed>` plugins, key-less DRM decryption (ADEPT/LCP).
- **PDF/browser quirks:** Chromium MathML `√` radical bar text-copy mein nahi aata; `pdf-lib` merge PDF accessibility tag trees strip kar deta hai.
- **Public cloud deploy steps:** Linux `docker build` (real `@sha256` digests + `CFT_SHA256`), HTTPS proxy, aur production `GATEWAY_SECRET`/`UPLOAD_API_KEY` env vars.

```powershell
npm start
# Open: http://127.0.0.1:4173/?backend=exact
# Interactive demo: http://127.0.0.1:4173/?backend=exact&book=interactive-lab
```
