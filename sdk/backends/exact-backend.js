import { getStroke } from '../../mode2-poc/node_modules/perfect-freehand/dist/esm/index.mjs';

// Shared Rust/WASM acceleration module (epub-core + mode2 math — 0 extra dependencies)
let _rustWasmMod = null;
let _rustWasmInit = null;
function ensureMode2RustWasm() {
  if (_rustWasmInit) return _rustWasmInit;
  _rustWasmInit = (async () => {
    try {
      const mod = await import('../../pkg/dom/epub_dom.js');
      await mod.default();
      _rustWasmMod = mod;
      return mod;
    } catch {
      return null;
    }
  })();
  return _rustWasmInit;
}
// Warm up asynchronously immediately without blocking initial paint
if (typeof window !== 'undefined') ensureMode2RustWasm();

/**
 * Mode 2 Exact / Pre-Paginated Client Viewer.
 *
 * Implements:
 * - Direct scaled CSS dims (transform: none) with viewport-clipped Vector PDF.js & 1x–4x PNG fallback
 * - ResizeObserver fit mode (userZoom === null) & live DPR watcher for lossless 1x/2x tiles
 * - Single-refresh 403 retry + renderTurn race guard
 * - Synchronous Ctrl+C copy quota enforcement + copySelection() API
 * - Custom grapheme cluster selection (text.json v2 + v1 fallback) + hidden SR layer
 * - Intercepted Ctrl+F / Cmd+F server search with multiply highlights
 * - Real Scroll mode with IntersectionObserver (max 7 active slots) + Paginated mode
 * - Display themes (filter strictly on .exact-page-img)
 * - Page jump, bookmarks, progress auto-save/resume
 * - Multi-colour highlights, notes drawer (DOMPurify/escape), pen ink (page units),
 *   shapes (underline/rect/ellipse), eraser, undo/redo, clear page
 * - Read aloud (TTS + word highlight + timer fallback), dictionary popover,
 *   flashcards (SM-2), voice notes (MediaRecorder), export (quota-aware), playlists
 * - Interactive workbook form layer (.exact-form-layer) with grading & event isolation
 */

const HIGHLIGHT_COLORS = {
  yellow: 'rgba(250, 204, 21, 0.42)',
  green: 'rgba(74, 222, 128, 0.38)',
  blue: 'rgba(96, 165, 250, 0.38)',
  pink: 'rgba(244, 114, 182, 0.38)',
};

const MAX_SCROLL_ACTIVE_SLOTS = 7;
const MAX_TEXT_LRU = 7;
const MAX_FORM_LRU = 7;

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function sanitizeRichText(html) {
  const raw = String(html ?? '');
  if (typeof window !== 'undefined' && window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
    return window.DOMPurify.sanitize(raw, {
      ALLOWED_TAGS: ['b', 'i', 'em', 'strong', 'code', 'br', 'p', 'ul', 'ol', 'li'],
      ALLOWED_ATTR: [],
    });
  }
  return escapeHtml(raw).replace(/\n/g, '<br>');
}

const INK_STROKE_OPTS = Object.freeze({
  thinning: 0.5,
  smoothing: 0.5,
  streamline: 0.5,
  simulatePressure: false,
});

function computeInkPathD(stroke, pageW, pageH) {
  if (!stroke?.pts?.length) return '';
  const ptsPx = stroke.pts.map(([u, v, p]) => [u * pageW, v * pageH, p ?? 0.5]);
  const sizePx = Math.max(1.5, (stroke.widthNorm || 0.006) * pageW);
  return getSvgPathFromStroke(getStroke(ptsPx, { size: sizePx, ...INK_STROKE_OPTS }));
}

function serializeStroke(stroke) {
  return {
    id: stroke.id,
    color: stroke.color,
    widthNorm: stroke.widthNorm,
    pts: stroke.pts,
  };
}

function getSvgPathFromStroke(stroke) {
  if (!stroke.length) return '';
  const d = stroke.reduce(
    (acc, [x0, y0], i, arr) => {
      const [x1, y1] = arr[(i + 1) % arr.length];
      acc.push(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
      return acc;
    },
    ['M', ...stroke[0], 'Q'],
  );
  d.push('Z');
  return d.join(' ');
}

function splitGraphemes(str, lang) {
  if (!str) return [];
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      const seg = new Intl.Segmenter(lang || undefined, { granularity: 'grapheme' });
      const out = [];
      for (const part of seg.segment(str)) {
        out.push({ text: part.segment, offset: part.index });
      }
      if (out.length) return out;
    } catch {
      // fall through
    }
  }
  const out = [];
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      out.push({ text: str.slice(i, i + 2), offset: i });
      i++;
    } else {
      out.push({ text: str[i], offset: i });
    }
  }
  return out;
}

function distPointToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function isEditableTarget(el) {
  if (!el || !(el instanceof Element)) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  if (el.closest?.('[contenteditable="true"], [contenteditable="plaintext-only"], [contenteditable=""]')) return true;
  return false;
}

function rectNormToPage(rect, pageW, pageH) {
  const [x, y, w, h] = rect || [0, 0, 0, 0];
  // Auto-detect normalized [0..1] vs page px
  if (Math.abs(x) <= 1.01 && Math.abs(y) <= 1.01 && Math.abs(w) <= 1.01 && Math.abs(h) <= 1.01) {
    return [x * pageW, y * pageH, w * pageW, h * pageH];
  }
  return [x, y, w, h];
}

function safeMediaUrl(src, baseUrl) {
  if (!src) return null;
  const s = String(src).trim();
  if (!s || /^(javascript|vbscript):/i.test(s) || s.startsWith('//')) return null;
  if (/^(blob:|data:audio\/|data:video\/|https?:)/i.test(s)) return s;
  if (s.startsWith('/')) return s;
  if (baseUrl) {
    try {
      const resolved = new URL(s, baseUrl).href;
      return /^(javascript|vbscript):/i.test(resolved) ? null : resolved;
    } catch {
      return null;
    }
  }
  return null;
}

function uid(prefix = 'ann') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

let exactStyleInjected = false;
function injectExactStyles() {
  if (exactStyleInjected || typeof document === 'undefined') return;
  exactStyleInjected = true;
  const st = document.createElement('style');
  st.id = 'exact-backend-styles';
  st.textContent = `
    .exact-shell {
      position: relative; width: 100%; height: 100%;
      min-width: 0; max-width: 100%; box-sizing: border-box;
      display: flex; flex-direction: column;
      background: #e8e6e0; overflow: hidden; user-select: none;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .exact-shell[data-theme="sepia"] { background: #dfd3bc; }
    .exact-shell[data-theme="dark"] { background: #111827; color: #e5e7eb; }
    .exact-shell[data-theme="high-contrast"] { background: #000; color: #fff; }

    .exact-topbar {
      display: flex; align-items: center; flex-wrap: nowrap; gap: 5px;
      padding: 5px 10px; background: #1e293b; color: #f8fafc;
      min-width: 0; max-width: 100%; box-sizing: border-box;
      font: 11.5px/1.2 system-ui, sans-serif; flex-shrink: 0; z-index: 20;
      overflow-x: auto; overflow-y: hidden; -webkit-overflow-scrolling: touch;
      scrollbar-width: none; position: relative;
    }
    .exact-topbar::-webkit-scrollbar { display: none; }
    .exact-topbar button, .exact-topbar select, .exact-topbar input[type="number"] {
      font: 11.5px/1.2 system-ui, sans-serif; height: 26px; padding: 0 7px;
      border-radius: 5px; border: 1px solid #334155;
      background: #0f172a; color: #f8fafc; cursor: pointer; flex-shrink: 0;
    }
    .exact-topbar input[type="number"] { width: 44px; cursor: text; text-align: center; }
    .exact-topbar button:hover { background: #334155; }
    .exact-topbar button.active { background: #2563eb; border-color: #60a5fa; color: #fff; }
    .exact-topbar button:disabled { opacity: 0.45; cursor: not-allowed; }
    .exact-sep { width: 1px; height: 16px; background: #334155; margin: 0 2px; flex-shrink: 0; }
    .exact-swatch { width: 18px !important; height: 18px !important; padding: 0 !important; border-radius: 50% !important; border: 2px solid transparent !important; transition: transform 0.1s ease, border-color 0.1s ease; }
    .exact-swatch:hover { transform: scale(1.12); }
    .exact-swatch.active { border-color: #fff !important; box-shadow: 0 0 0 1.5px #60a5fa; transform: scale(1.08); }
    .exact-more-menu {
      position: absolute; top: 38px; right: 10px; z-index: 32;
      background: #0f172a; color: #f8fafc; border: 1px solid #334155;
      border-radius: 8px; padding: 8px; min-width: 220px; max-width: min(300px, 92vw);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.32);
      display: flex; flex-direction: column; gap: 6px;
      font: 11.5px/1.3 system-ui, sans-serif;
    }
    .exact-more-menu.hidden { display: none; }
    .exact-more-group { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
    .exact-more-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; width: 100%; margin-top: 2px; }
    .exact-more-menu button, .exact-more-menu select {
      font: 11.5px/1.2 system-ui, sans-serif; height: 26px; padding: 0 8px;
      border-radius: 5px; border: 1px solid #334155;
      background: #1e293b; color: #f8fafc; cursor: pointer;
    }
    .exact-more-menu button:hover { background: #334155; }
    .exact-more-menu button.active { background: #2563eb; border-color: #60a5fa; color: #fff; }

    .exact-search-bar {
      position: absolute; top: 44px; right: 14px; z-index: 34;
      display: flex; align-items: center; gap: 4px;
      padding: 6px 8px; min-width: 280px; max-width: min(380px, calc(100% - 28px));
      background: rgba(15, 23, 42, 0.96); color: #f8fafc;
      border: 1px solid #334155; border-radius: 10px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34), 0 2px 6px rgba(0, 0, 0, 0.2);
      backdrop-filter: blur(8px);
      font: 12px/1.2 system-ui, -apple-system, sans-serif;
    }
    .exact-search-bar.hidden { display: none; }
    .exact-search-bar .exact-search-icon { color: #94a3b8; font-size: 12px; padding-left: 2px; user-select: none; }
    .exact-search-bar input {
      flex: 1; min-width: 110px; height: 28px; padding: 0 8px;
      border-radius: 6px; border: 1px solid #475569; outline: none;
      background: #1e293b; color: #f8fafc; font: 12.5px system-ui, sans-serif;
    }
    .exact-search-bar input:focus { border-color: #60a5fa; box-shadow: 0 0 0 2px rgba(96, 165, 250, 0.25); }
    .exact-search-bar button {
      height: 26px; min-width: 26px; padding: 0 6px; border-radius: 6px; border: 1px solid #334155;
      background: #1e293b; color: #e2e8f0; font: 11.5px system-ui, sans-serif; cursor: pointer;
    }
    .exact-search-bar button:hover { background: #334155; color: #fff; }
    .exact-search-bar button.active { background: #2563eb; border-color: #60a5fa; color: #fff; }
    .exact-search-count {
      min-width: 40px; text-align: center; font-size: 11px;
      font-variant-numeric: tabular-nums; color: #cbd5e1; user-select: none;
    }

    .exact-body { position: relative; flex: 1; display: flex; overflow: hidden; min-height: 0; min-width: 0; max-width: 100%; }
    .exact-thumbs {
      width: 102px; overflow-y: auto; background: #dedbd3; padding: 8px 7px;
      display: flex; flex-direction: column; gap: 8px; flex-shrink: 0;
      border-right: 1px solid rgba(0, 0, 0, 0.08);
      scroll-behavior: smooth; user-select: none;
    }
    .exact-thumbs.hidden { display: none; }
    .exact-thumb {
      display: block; width: 100%; height: auto !important; flex-shrink: 0; box-sizing: border-box;
      border: 2px solid transparent; border-radius: 5px; cursor: pointer;
      background: #fff; padding: 3px !important; text-align: center;
      font: 10.5px/1.2 system-ui, sans-serif; color: #334155;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
      overflow: hidden;
      transition: border-color 0.12s ease, transform 0.1s ease, box-shadow 0.12s ease;
    }
    .exact-thumb:hover { border-color: #93c5fd; transform: translateY(-1px); }
    .exact-thumb.active { border-color: #2563eb; box-shadow: 0 2px 8px rgba(37, 99, 235, 0.28); color: #1d4ed8; font-weight: 600; }
    .exact-thumb-stage { position: relative; width: 100%; overflow: hidden; border-radius: 2px; background: #fcfaf5; }
    .exact-thumb-stage img { width: 100%; display: block; pointer-events: none; }
    .exact-thumb-overlay { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
    .exact-thumb-label { display: block; margin-top: 3px; font-variant-numeric: tabular-nums; }

    /* Viewport MUST use block + auto overflow so .exact-sizer { margin: 0 auto } NEVER clips left edge at 200% zoom */
    .exact-viewport {
      position: relative; flex: 1; overflow: auto;
      min-width: 0; max-width: 100%; box-sizing: border-box;
      display: block; padding: 12px;
      overscroll-behavior-x: contain;
      -webkit-overflow-scrolling: touch;
    }
    .exact-sizer {
      position: relative; margin: 0 auto; flex-shrink: 0;
    }
    .exact-scroll-strip {
      display: flex; flex-direction: column; align-items: center; gap: 14px;
      width: 100%; min-width: 0; box-sizing: border-box; padding-bottom: 24px;
    }
    .exact-page-slot {
      position: relative; flex-shrink: 0; margin: 0 auto;
      background: #f5f2eb; border-radius: 2px;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
    }
    .exact-page-box {
      position: absolute; left: 0; top: 0;
      background: #fcfaf5; box-shadow: 0 2px 12px rgba(0,0,0,0.18);
      transform-origin: 0 0; overflow: hidden;
      contain: layout style;
    }
    .exact-page-img {
      position: absolute; left: 0; top: 0; z-index: 1;
      display: block; width: 100%; height: 100%;
      object-fit: contain; pointer-events: none; -webkit-user-drag: none;
    }
    /* Theme filters apply STRICTLY to visual page layers — NEVER invert ink, forms, highlights, or watermark */
    .exact-kfx-svg-layer {
      position: absolute; left: 0; top: 0; width: 100%; height: 100%;
      z-index: 1; display: none; pointer-events: none; overflow: hidden;
      background: #fff;
    }
    .exact-kfx-svg-layer svg { width: 100%; height: 100%; display: block; pointer-events: none; }
    .exact-shell[data-theme="sepia"] .exact-page-img,
    .exact-shell[data-theme="sepia"] .exact-pdf-canvas,
    .exact-shell[data-theme="sepia"] .exact-kfx-svg-layer { filter: sepia(0.32) contrast(0.96) brightness(0.97); }
    .exact-shell[data-theme="dark"] .exact-page-img,
    .exact-shell[data-theme="dark"] .exact-pdf-canvas,
    .exact-shell[data-theme="dark"] .exact-kfx-svg-layer { filter: invert(0.9) hue-rotate(180deg); }
    .exact-shell[data-theme="high-contrast"] .exact-page-img,
    .exact-shell[data-theme="high-contrast"] .exact-pdf-canvas,
    .exact-shell[data-theme="high-contrast"] .exact-kfx-svg-layer { filter: contrast(1.35) grayscale(1); }

    .exact-reflow-overlay {
      display: none; max-width: 740px; margin: 0 auto;
      background: #fcfaf5; color: #18181b; border: 1px solid #d4d4d8;
      border-radius: 8px; box-shadow: 0 4px 20px rgba(0, 0, 0, 0.14);
      overflow: hidden;
    }
    .exact-reflow-overlay.open { display: block; }
    .exact-shell[data-theme="dark"] .exact-reflow-overlay { background: #1e293b; color: #f1f5f9; border-color: #334155; }
    .exact-shell[data-theme="sepia"] .exact-reflow-overlay { background: #f4ecd8; color: #3b2f1e; border-color: #d6c5a3; }
    .exact-reflow-head {
      display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
      padding: 8px 14px; border-bottom: 1px solid rgba(100, 116, 139, 0.25);
      font: 600 11.5px/1.2 system-ui, sans-serif;
    }
    .exact-reflow-head button {
      padding: 3px 9px; border-radius: 4px; border: 1px solid #94a3b8;
      background: transparent; color: inherit; cursor: pointer; font: 600 11.5px/1.2 system-ui, sans-serif;
    }
    .exact-reflow-body {
      padding: 18px 24px 24px; font-family: Georgia, "PT Serif", serif;
      user-select: text; -webkit-user-select: text;
    }
    .exact-reflow-line { margin: 0; white-space: pre-wrap; word-break: break-word; }
    .exact-sys-grid { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; font: 12px/1.35 system-ui, sans-serif; }
    .exact-sys-row {
      display: flex; justify-content: space-between; align-items: flex-start; gap: 10px;
      padding: 6px 8px; border: 1px solid #e2e8f0; border-radius: 5px; background: #f8fafc;
    }
    .exact-sys-badge { font-weight: 700; font-size: 10.5px; padding: 2px 6px; border-radius: 4px; white-space: nowrap; }
    .exact-sys-badge.on { background: #dcfce7; color: #166534; }
    .exact-sys-badge.off { background: #fee2e2; color: #991b1b; }

    .exact-hl-layer {
      position: absolute; left: 0; top: 0; width: 100%; height: 100%;
      z-index: 2; pointer-events: none; mix-blend-mode: multiply;
    }
    .exact-hl-layer:empty { mix-blend-mode: normal; }
    .exact-shell[data-theme="dark"] .exact-hl-layer { mix-blend-mode: screen; }
    /* Safari 26+ WebKit fallback: mix-blend-mode: multiply can render opaque over PDF canvas */
    .exact-shell[data-blend-fallback="alpha"] .exact-hl-layer,
    .exact-shell[data-blend-fallback="alpha"][data-theme="dark"] .exact-hl-layer {
      mix-blend-mode: normal;
    }
    .exact-shell[data-blend-fallback="alpha"] .exact-hl-rect { opacity: 0.72; }
    .exact-shell[data-blend-fallback="alpha"] .exact-hl-rect.active { opacity: 0.82; }
    .exact-hl-rect {
      position: absolute; background: rgba(250, 204, 21, 0.45);
      border-radius: 2px; pointer-events: none;
    }
    .exact-hl-rect.active {
      background: rgba(249, 115, 22, 0.58);
      outline: 2px solid #ea580c;
    }
    .exact-user-hl {
      position: absolute; border-radius: 2px; pointer-events: none;
    }
    .exact-tts-rect {
      position: absolute; background: rgba(56, 189, 248, 0.42);
      outline: 1.5px solid #0284c7; border-radius: 2px; pointer-events: none;
    }

    .exact-sel-layer {
      position: absolute; left: 0; top: 0; width: 100%; height: 100%;
      z-index: 3; pointer-events: none; opacity: 0.30;
    }
    .exact-shell[data-theme="dark"] .exact-sel-layer {
      opacity: 0.38;
    }
    .exact-sel-rect {
      position: absolute; background: #3b82f6;
      border-radius: 0; pointer-events: none;
    }
    .exact-shell[data-theme="dark"] .exact-sel-rect {
      background: #60a5fa;
    }

    .exact-interaction-layer {
      position: absolute; left: 0; top: 0; width: 100%; height: 100%;
      z-index: 4; pointer-events: none; touch-action: pan-x pan-y;
    }
    .exact-interaction-layer.active { pointer-events: auto; cursor: text; }
    .exact-interaction-layer.shape-mode { pointer-events: auto; cursor: crosshair; touch-action: none; }
    .exact-interaction-layer.eraser-mode { pointer-events: auto; cursor: cell; touch-action: none; }

    .exact-ink-wrap {
      position: absolute; left: 0; top: 0; width: 100%; height: 100%;
      z-index: 7; pointer-events: none; touch-action: auto;
    }
    .exact-ink-wrap.drawing { pointer-events: auto; touch-action: none; cursor: crosshair; }
    .exact-ink-layer { width: 100%; height: 100%; display: block; pointer-events: none; }

    .exact-form-layer {
      position: absolute; left: 0; top: 0;
      z-index: 6; pointer-events: none;
      transform-origin: 0 0;
    }
    .exact-form-item {
      position: absolute; pointer-events: auto; box-sizing: border-box;
      font-family: system-ui, sans-serif; margin: 0; padding: 0;
      display: flex; align-items: center;
    }
    .exact-form-item > input[type="checkbox"],
    .exact-form-item > input[type="radio"],
    .exact-form-item > input[type="range"],
    .exact-form-item > input[type="color"] {
      width: 100%; height: 100%; margin: 0; padding: 0;
      display: block; box-sizing: border-box;
    }
    .exact-form-item input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]),
    .exact-form-item textarea,
    .exact-form-item select {
      width: 100%; height: 100%; box-sizing: border-box; margin: 0;
      border: 1.5px solid #2563eb; border-radius: 3px;
      background: rgba(255, 255, 255, 0.94); color: #0f172a;
      font: 12px/1.25 system-ui, sans-serif; padding: 1px 5px;
    }
    .exact-form-item textarea { resize: none; }
    .exact-form-item button {
      width: 100%; height: 100%; box-sizing: border-box; margin: 0;
      border: 1px solid #1d4ed8 !important; border-radius: 4px;
      background: #2563eb !important; color: #fff !important; font: 600 10.5px/1 system-ui, sans-serif;
      cursor: pointer; padding: 0 6px; white-space: nowrap;
    }
    .exact-form-item .exact-ce {
      width: 100%; height: 100%; box-sizing: border-box; overflow: auto; margin: 0;
      border: 1.5px dashed #0284c7; border-radius: 3px;
      background: rgba(255, 255, 255, 0.94); color: #0f172a;
      font: 11px/1.25 system-ui, sans-serif; padding: 2px 5px; user-select: text;
    }
    .exact-form-item details {
      width: 100%; height: 100%; overflow: auto; box-sizing: border-box; margin: 0;
      background: #f8fafc; border: 1px solid #94a3b8;
      border-radius: 3px; padding: 1px 5px; font: 10.5px/1.25 system-ui, sans-serif; color: #0f172a;
    }
    .exact-form-item .exact-pad {
      width: 100%; height: 100%; box-sizing: border-box;
      border: 1.5px dashed rgba(71, 85, 105, 0.55); border-radius: 3px;
      background: transparent; touch-action: none; cursor: crosshair;
      position: relative;
    }
    .exact-form-item .exact-pad svg { width: 100%; height: 100%; display: block; pointer-events: none; }
    .exact-form-item.graded-pass > * { border-color: #16a34a !important; box-shadow: 0 0 0 1px #16a34a; }
    .exact-form-item.graded-fail > * { border-color: #dc2626 !important; box-shadow: 0 0 0 1px #dc2626; }
    .exact-link-hit {
      position: absolute; pointer-events: auto; display: block;
      background: transparent; border: none; border-bottom: 1.5px solid transparent;
      border-radius: 2px; cursor: pointer; z-index: 2; box-sizing: border-box; text-decoration: none;
      transition: background-color 0.12s ease, border-color 0.12s ease;
    }
    .exact-link-hit:hover, .exact-link-hit:focus-visible {
      background: rgba(37, 99, 235, 0.13);
      border-bottom-color: rgba(37, 99, 235, 0.85);
      outline: none;
    }
    .exact-form-layer.links-passthrough .exact-link-hit {
      pointer-events: none !important;
    }
    @keyframes exactAnchorPulse {
      0% { background: rgba(37, 99, 235, 0.28); outline: 2px solid rgba(37, 99, 235, 0.65); }
      70% { background: rgba(37, 99, 235, 0.14); outline: 2px solid rgba(37, 99, 235, 0.3); }
      100% { background: transparent; outline: 2px solid transparent; }
    }
    .exact-anchor-pulse {
      position: absolute; left: 2%; right: 2%; height: 32px; border-radius: 4px;
      pointer-events: none; z-index: 2;
      animation: exactAnchorPulse 1.4s ease-out forwards;
    }

    .exact-watermark {
      position: absolute; inset: 0; z-index: 8; pointer-events: none;
      display: flex; align-items: flex-end; justify-content: center;
      padding: 6px; font: 9px/1 monospace; color: rgba(30, 41, 59, 0.34);
      letter-spacing: 0.04em; overflow: hidden;
    }
    .exact-pdf-canvas {
      display: block; margin: 0 auto;
      box-shadow: 0 2px 12px rgba(0,0,0,0.18); background: #fff;
    }

    .exact-drawer {
      position: absolute; top: 0; right: 0; bottom: 0;
      width: min(300px, 92vw); z-index: 30;
      background: #ffffff; color: #0f172a;
      border-left: 1px solid #cbd5e1;
      box-shadow: -4px 0 18px rgba(0,0,0,0.12);
      display: flex; flex-direction: column; overflow: hidden;
      font: 12px/1.4 system-ui, sans-serif;
    }
    .exact-drawer.hidden { display: none; }
    .exact-drawer-head {
      display: flex; align-items: center; justify-content: space-between;
      padding: 8px 10px; background: #f8fafc; border-bottom: 1px solid #e2e8f0;
      font-weight: 600;
    }
    .exact-drawer-head button {
      border: 1px solid #cbd5e1; background: #fff; color: #334155;
      border-radius: 4px; height: 22px; padding: 0 7px; cursor: pointer; font-size: 11px;
    }
    .exact-drawer-body { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
    .exact-drawer textarea, .exact-drawer input[type="text"] {
      width: 100%; box-sizing: border-box; padding: 6px 8px;
      border: 1px solid #cbd5e1; border-radius: 4px; font: 12px system-ui, sans-serif;
    }
    .exact-card {
      border: 1px solid #e2e8f0; border-radius: 5px; padding: 7px 8px;
      background: #f8fafc; display: flex; flex-direction: column; gap: 4px;
    }
    .exact-card-meta { font-size: 10.5px; color: #64748b; display: flex; justify-content: space-between; gap: 6px; }
    .exact-btn-row { display: flex; gap: 4px; flex-wrap: wrap; }
    .exact-drawer-body button {
      padding: 4px 8px; border-radius: 4px; border: 1px solid #cbd5e1;
      background: #fff; color: #0f172a; cursor: pointer; font: 11px system-ui, sans-serif;
    }
    .exact-drawer-body button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
    .exact-drawer-body button.danger { color: #b91c1c; border-color: #fecaca; background: #fef2f2; }

    .exact-popover {
      position: absolute; top: 8px; left: 8px; max-width: min(300px, 88vw); z-index: 35;
      background: #0f172a; color: #f8fafc; border: 1px solid #334155;
      border-radius: 6px; padding: 8px 10px; box-shadow: 0 8px 24px rgba(0,0,0,0.28);
      font: 12px/1.4 system-ui, sans-serif;
    }
    .exact-popover.hidden { display: none; }
    .exact-popover-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; font-weight: 600; }
    .exact-popover button {
      border: 1px solid #475569; background: #1e293b; color: #f8fafc;
      border-radius: 4px; padding: 1px 6px; font-size: 11px; cursor: pointer;
    }

    .exact-toast {
      position: absolute; bottom: 10px; left: 50%; transform: translateX(-50%);
      background: rgba(15, 23, 42, 0.92); color: #f8fafc;
      padding: 6px 12px; border-radius: 6px; font: 11.5px system-ui, sans-serif;
      z-index: 40; pointer-events: none; max-width: 90%; text-align: center;
      box-shadow: 0 4px 14px rgba(0,0,0,0.25); transition: opacity 0.2s ease;
    }
    .exact-toast.hidden { opacity: 0; }

    .exact-sr-only {
      position: absolute; width: 1px; height: 1px; overflow: hidden;
      clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap;
    }
  `;
  document.head.appendChild(st);
}

export class ExactEpubReader {
  constructor(options = {}) {
    injectExactStyles();
    const container =
      typeof options.container === 'string'
        ? document.querySelector(options.container)
        : options.container;
    if (!(container instanceof HTMLElement)) {
      throw new Error('ExactEpubReader requires a valid container HTMLElement.');
    }

    this.container = container;
    this.width = options.width || 520;
    this.height = options.height || 680;
    this.hidpiScale = options.hidpiScale || (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
    // null = Fit mode (auto-fits narrow viewports like 390px phone cleanly)
    this.userZoom = options.zoom === null || options.zoom === 'fit' || options.zoom === undefined
      ? null
      : clamp(Number(options.zoom) || 1, 0.25, 10);
    this.zoom = this.userZoom ?? 1.0;
    this.currentScale = 1.0;
    this.paginated = options.paginated !== undefined ? Boolean(options.paginated) : true;
    this.theme = options.theme || 'light';
    this.enablePdfPreview = options.enablePdfPreview !== undefined ? Boolean(options.enablePdfPreview) : true;
    this.viewMode = ['tiles', 'pdf', 'kfx-svg', 'reflow'].includes(options.viewMode) ? options.viewMode : 'pdf';
    this.blendFallback = options.blendFallback || (this._detectSafariBlendFallback() ? 'alpha' : 'blend');
    this._pdfDocs = new Map();
    this.kfxManifests = new Map();
    this.kfxSvgCache = new Map();
    this.kfxAvailableBooks = new Set();
    this.systemStatus = null;
    this.reflowFontSize = 18;

    this.onChange = options.onChange || null;
    this.onExternalLink = options.onExternalLink || null;
    this.onSwitchMode = options.onSwitchMode || null;

    this.books = [];
    this.bookId = options.bookId || null;
    this.manifest = null;
    this.pageMap = null;
    this.currentPage = 0;
    this.scrollY = 0;
    this.documentHeight = this.height;

    this.tool = 'select'; // select|highlight|pen|underline|rect|ellipse|eraser
    this.highlightColor = 'yellow';
    this.penColor = '#1d4ed8';
    this.penWidthPx = 3;
    this.thumbsOpen = false;
    this.activeDrawer = null; // 'notes' | 'cards' | 'playlists' | 'voice' | null

    // Copy quota state (hydrated from manifest)
    this.quotaLimit = 300;
    this.quotaLeft = 300;
    this.copyStatus = '';

    // Annotations state
    this.annotations = []; // server-synced records: { id, kind, pageIndex, anchor, payload, rev, deleted }
    this.strokesByPage = new Map(); // pageIndex -> [{ id, color, widthNorm, pts }]
    this.shapesByPage = new Map(); // pageIndex -> [{ id, kind, color, widthNorm, x0, y0, x1, y1 }]
    this.highlightsByPage = new Map(); // pageIndex -> [{ id, color, rectsNorm, quote }]
    this.undoStacks = new Map(); // pageIndex -> [snapshot]
    this.redoStacks = new Map(); // pageIndex -> [snapshot]
    this.activeStroke = null;
    this.activeShape = null;

    // Selection state (cluster-based)
    this.selection = null; // { pageIndex, anchor: { wi, ci }, focus: { wi, ci } }
    this._selecting = false;
    this._lastClickMeta = { time: 0, count: 0, wi: -1 };
    this.selectedText = '';

    // Search state
    this.searchOpen = false;
    this.searchQuery = '';
    this.searchMatches = []; // [{ pageIndex, rects, snippet }]
    this.searchIndex = -1;

    // Caches & race guard
    this.textCache = new Map(); // pageIndex -> normalized textData v2
    this.textLru = [];
    this.formCache = new Map(); // pageIndex -> formsData
    this.formLru = [];
    this.formValues = {}; // fieldId -> value
    this.formGrades = {}; // fieldId -> { ok, score, maxScore }
    this._formSaveTimer = null;
    this._progressSaveTimer = null;
    this._progressSeq = 0;
    this._initialUrlHandled = false;
    this._pendingFormFields = new Set();

    // Scroll mode slots
    this._scrollSlots = new Map(); // pageIndex -> slotInfo
    this._scrollActiveOrder = []; // LRU of loaded slots (max 7)
    this._scrollObserver = null;
    this._scrollRaf = 0;
    this._suppressScrollSync = false;

    // TTS state
    this.ttsPlaying = false;
    this.ttsRate = 1;
    this.ttsWordIndex = -1;
    this._ttsTimer = null;
    this._ttsUtterance = null;

    // Voice note state
    this._recorder = null;
    this._voiceChunks = [];
    this._voiceNotes = []; // [{ id, url, createdAt, pageIndex }]

    // Flashcards & Playlists
    this.flashcards = [];
    this.playlists = [];

    // Lifecycle
    this.renderTurn = 0;
    this._refreshPromise = null;
    this._pdfDoc = null;
    this._pdfDocs.clear();
    this._pdfjsLib = null;
    this._unsubs = [];
    this._resizeObserver = null;
    this._dprMql = null;
    this._toastTimer = null;
    this._destroyed = false;
    this.currentUrl = '';

    this._buildDom();
    this._bindEvents();
    this._initResizeAndDpr();
  }

  _detectSafariBlendFallback() {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    const isSafariEngine = /AppleWebKit\//i.test(ua) && !/(Chrome|Chromium|Edg|OPR|Firefox|FxiOS)\//i.test(ua);
    if (!isSafariEngine) return false;
    const m = /Version\/(\d+)/i.exec(ua);
    // Colibrio v5 reports Safari 26 renders mix-blend-mode: multiply opaque over PDFs
    return m ? Number(m[1]) >= 26 : false;
  }

  setBlendFallback(mode) {
    this.blendFallback = mode === 'alpha' ? 'alpha' : 'blend';
    if (this.shell) {
      if (this.blendFallback === 'alpha') this.shell.dataset.blendFallback = 'alpha';
      else delete this.shell.dataset.blendFallback;
    }
  }

  _buildDom() {
    this.container.innerHTML = '';
    this.shell = document.createElement('div');
    this.shell.className = 'exact-shell';
    if (this.blendFallback === 'alpha') this.shell.dataset.blendFallback = 'alpha';
    this.shell.dataset.theme = this.theme;
    this.shell.tabIndex = -1;

    // --- Compact Wrapping Topbar ---
    this.topbar = document.createElement('div');
    this.topbar.className = 'exact-topbar';

    const mkBtn = (text, title, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      if (title) b.title = title;
      if (onClick) b.addEventListener('click', onClick);
      return b;
    };

    this.bookSelect = document.createElement('select');
    this.bookSelect.setAttribute('aria-label', 'Pre-paginated book');
    this.bookSelect.style.maxWidth = '175px';
    this.topbar.appendChild(this.bookSelect);

    this.pageJumpInput = document.createElement('input');
    this.pageJumpInput.type = 'number';
    this.pageJumpInput.min = '1';
    this.pageJumpInput.value = '1';
    this.pageJumpInput.title = 'Jump to page number';
    this.pageJumpInput.setAttribute('aria-label', 'Jump to page');
    this.topbar.appendChild(this.pageJumpInput);

    this.thumbBtn = mkBtn('Thumbs', 'Toggle page thumbnails');
    this.bookmarkBtn = mkBtn('☆', 'Bookmark this page');
    this.searchBtn = mkBtn('Search', 'Search in book (Ctrl/Cmd+F)');
    this.topbar.append(this.searchBtn);

    const sep1 = document.createElement('span');
    sep1.className = 'exact-sep';
    this.topbar.appendChild(sep1);

    this.toolButtons = {};
    const primaryTools = new Set(['select', 'highlight', 'pen']);
    const secondaryToolEls = [];
    for (const [id, label, tip] of [
      ['select', 'Select', 'Select text by cluster'],
      ['highlight', 'HL', 'Highlight selection'],
      ['pen', 'Pen', 'Freehand ink (page units)'],
      ['underline', 'Line', 'Underline shape'],
      ['rect', 'Rect', 'Rectangle shape'],
      ['ellipse', 'Oval', 'Ellipse shape'],
      ['eraser', 'Erase', 'Erase single stroke or shape'],
    ]) {
      const btn = mkBtn(label, tip, () => this.setTool(id));
      btn.dataset.tool = id;
      if (id === this.tool) btn.classList.add('active');
      this.toolButtons[id] = btn;
      if (primaryTools.has(id)) this.topbar.appendChild(btn);
      else secondaryToolEls.push(btn);
    }

    this.hlSwatches = {};
    for (const [cname, cssVal] of Object.entries(HIGHLIGHT_COLORS)) {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = `exact-swatch${cname === this.highlightColor ? ' active' : ''}`;
      sw.style.background = cssVal.replace(/0\.\d+\)$/, '0.95)');
      sw.title = `Highlight color: ${cname} (click to highlight)`;
      sw.setAttribute('aria-label', `Highlight color ${cname}`);
      sw.addEventListener('click', () => {
        this.highlightColor = cname;
        for (const [k, el] of Object.entries(this.hlSwatches)) el.classList.toggle('active', k === cname);
        if (this.selection && this.getSelectedText()) {
          this._commitHighlightFromSelection();
        } else {
          this.setTool('highlight');
          this._showToast(`Highlight (${cname}) — drag across text`);
        }
      });
      this.hlSwatches[cname] = sw;
      this.topbar.appendChild(sw);
    }

    this.undoBtn = mkBtn('Undo', 'Undo last mark', () => this.undo());
    this.redoBtn = mkBtn('Redo', 'Redo mark', () => this.redo());
    this.clearPageBtn = mkBtn('Clear', 'Clear ink & shapes on this page', () => this.clearPageMarks());
    this.topbar.append(this.undoBtn, this.redoBtn);

    const sep2 = document.createElement('span');
    sep2.className = 'exact-sep';
    this.topbar.appendChild(sep2);

    this.notesBtn = mkBtn('Notes', 'Notes & highlights drawer', () => this._toggleDrawer('notes'));
    this.ttsBtn = mkBtn('Read', 'Read aloud (TTS)', () => this.toggleReadAloud());
    this.ttsRateSelect = document.createElement('select');
    this.ttsRateSelect.setAttribute('aria-label', 'Read aloud speed');
    for (const r of [0.75, 1, 1.25, 1.5, 2]) {
      const opt = document.createElement('option');
      opt.value = String(r);
      opt.textContent = `${r}x`;
      if (r === 1) opt.selected = true;
      this.ttsRateSelect.appendChild(opt);
    }
    this.dictBtn = mkBtn('Dict', 'Look up active word', () => this.lookupDictionary());
    this.cardsBtn = mkBtn('Cards', 'Flashcards (SM-2)', () => this._toggleDrawer('cards'));
    this.voiceBtn = mkBtn('Voice', 'Voice note recording', () => this._toggleDrawer('voice'));
    this.exportBtn = mkBtn('Export', 'Export highlights & notes (Markdown)', () => this.exportNotes('md'));
    this.playlistsBtn = mkBtn('Lists', 'Learning playlists', () => this._toggleDrawer('playlists'));
    this.gradeBtn = mkBtn('Check Answers', 'Grade workbook answers', () => this.gradeForms());
    this.gradeBtn.style.display = 'none';
    this.gradeBtn.style.background = '#0f766e';
    this.gradeBtn.style.borderColor = '#14b8a6';

    this.themeSelect = document.createElement('select');
    this.themeSelect.setAttribute('aria-label', 'Display theme');
    for (const t of ['light', 'sepia', 'dark', 'high-contrast']) {
      const opt = document.createElement('option');
      opt.value = t;
      opt.textContent = t === 'high-contrast' ? 'Hi-Con' : t[0].toUpperCase() + t.slice(1);
      if (t === this.theme) opt.selected = true;
      this.themeSelect.appendChild(opt);
    }

    this.fitBtn = mkBtn('Fit', 'Fit page to viewport width', () => this.setZoom(null));
    this.moreBtn = mkBtn('Tools ▾', 'More reader tools (shapes, read aloud, flashcards, theme, etc.)', () => {
      const open = this.moreMenuEl.classList.toggle('hidden');
      this.moreBtn.classList.toggle('active', !open);
    });

    this.topbar.append(this.notesBtn, this.fitBtn, this.gradeBtn, this.moreBtn);

    // Collapsible secondary tools popover (keeps the primary bar clean & single-line)
    this.moreMenuEl = document.createElement('div');
    this.moreMenuEl.className = 'exact-more-menu hidden';
    const mkGroup = (label, els) => {
      const g = document.createElement('div');
      g.className = 'exact-more-group';
      const lbl = document.createElement('div');
      lbl.className = 'exact-more-label';
      lbl.textContent = label;
      g.append(lbl, ...els);
      return g;
    };
    this.moreMenuEl.append(
      mkGroup('Navigation', [this.thumbBtn, this.bookmarkBtn]),
      mkGroup('Draw & Edit', [...secondaryToolEls, this.clearPageBtn]),
      mkGroup('Study', [this.ttsBtn, this.ttsRateSelect, this.dictBtn, this.cardsBtn, this.voiceBtn, this.playlistsBtn, this.exportBtn]),
      mkGroup('Display', [this.themeSelect]),
    );

    // --- Intercepted Ctrl+F / Cmd+F Floating Search Bar ---
    this.searchBar = document.createElement('div');
    this.searchBar.className = 'exact-search-bar hidden';
    this.searchBar.setAttribute('role', 'search');
    const sIcon = document.createElement('span');
    sIcon.className = 'exact-search-icon';
    sIcon.textContent = '⌕';
    sIcon.setAttribute('aria-hidden', 'true');
    this.searchInput = document.createElement('input');
    this.searchInput.type = 'search';
    this.searchInput.placeholder = 'Find in book…';
    this.searchInput.setAttribute('aria-label', 'Search in book');
    this.searchCaseSensitive = false;
    this.searchCaseBtn = mkBtn('Aa', 'Match case', () => {
      this.searchCaseSensitive = !this.searchCaseSensitive;
      this.searchCaseBtn.classList.toggle('active', this.searchCaseSensitive);
      if (this.searchInput.value.trim().length >= 2) this.runSearch(this.searchInput.value);
    });
    this.searchCount = document.createElement('span');
    this.searchCount.className = 'exact-search-count';
    this.searchCount.textContent = '0/0';
    this.searchPrevBtn = mkBtn('↑', 'Previous match (Shift+Enter)', () => this._stepSearch(-1));
    this.searchNextBtn = mkBtn('↓', 'Next match (Enter)', () => this._stepSearch(1));
    this.searchCloseBtn = mkBtn('×', 'Close search (Esc)', () => this.closeSearch());
    this.searchBar.append(sIcon, this.searchInput, this.searchCaseBtn, this.searchCount, this.searchPrevBtn, this.searchNextBtn, this.searchCloseBtn);

    // --- Main Body ---
    this.body = document.createElement('div');
    this.body.className = 'exact-body';

    this.thumbsEl = document.createElement('aside');
    this.thumbsEl.className = 'exact-thumbs hidden';
    this.thumbsEl.setAttribute('aria-label', 'Page thumbnails');

    this.viewport = document.createElement('div');
    this.viewport.className = 'exact-viewport';

    // Single-page container (Paginated mode)
    this.sizer = document.createElement('div');
    this.sizer.className = 'exact-sizer';
    const pageEls = this._createPageLayers();
    this.pageBox = pageEls.pageBox;
    this.pageImg = pageEls.pageImg;
    this.pdfCanvas = pageEls.pdfCanvas;
    this.hlLayer = pageEls.hlLayer;
    this.selLayer = pageEls.selLayer;
    this.srLayer = pageEls.srLayer;
    this.interactionLayer = pageEls.interactionLayer;
    this.inkWrap = pageEls.inkWrap;
    this.inkSvg = pageEls.inkSvg;
    this.formLayer = pageEls.formLayer;
    this.watermarkEl = pageEls.watermarkEl;
    this.sizer.appendChild(this.pageBox);

    // Scroll mode container
    this.scrollStrip = document.createElement('div');
    this.scrollStrip.className = 'exact-scroll-strip';
    this.scrollStrip.style.display = 'none';

    this.kfxSvgLayer = document.createElement('div');
    this.kfxSvgLayer.className = 'exact-kfx-svg-layer';
    this.pageBox.insertBefore(this.kfxSvgLayer, this.hlLayer);

    this.reflowOverlay = document.createElement('section');
    this.reflowOverlay.className = 'exact-reflow-overlay';
    this.reflowOverlay.setAttribute('aria-label', 'Live Parley Reflow');
    this.reflowOverlay.innerHTML = '';
    const rfHead = document.createElement('div');
    rfHead.className = 'exact-reflow-head';
    this.reflowMetaEl = document.createElement('span');
    this.reflowMetaEl.textContent = 'Parley 0.14 + HarfRust • Loading…';
    const rfControls = document.createElement('div');
    rfControls.style.cssText = 'display:flex;align-items:center;gap:6px;';
    const rfMinus = mkBtn('A−', 'Decrease reflow font size', () => {
      this.reflowFontSize = Math.max(12, this.reflowFontSize - 2);
      if (this.viewMode === 'reflow') this.render();
    });
    this.reflowSizeEl = document.createElement('span');
    this.reflowSizeEl.textContent = `${this.reflowFontSize}px`;
    const rfPlus = mkBtn('A+', 'Increase reflow font size', () => {
      this.reflowFontSize = Math.min(36, this.reflowFontSize + 2);
      if (this.viewMode === 'reflow') this.render();
    });
    const rfBack = mkBtn('Back to Page', 'Return to exact fixed layout', () => this.setEngineMode('pdf'));
    rfControls.append(rfMinus, this.reflowSizeEl, rfPlus, rfBack);
    rfHead.append(this.reflowMetaEl, rfControls);
    this.reflowBodyEl = document.createElement('div');
    this.reflowBodyEl.className = 'exact-reflow-body';
    this.reflowOverlay.append(rfHead, this.reflowBodyEl);

    this.drawerEl = document.createElement('aside');
    this.drawerEl.className = 'exact-drawer hidden';
    this.drawerEl.setAttribute('aria-label', 'Reader tools drawer');

    this.popoverEl = document.createElement('div');
    this.popoverEl.className = 'exact-popover hidden';
    this.popoverEl.setAttribute('role', 'dialog');

    this.toastEl = document.createElement('div');
    this.toastEl.className = 'exact-toast hidden';
    this.toastEl.setAttribute('role', 'status');

    this.announcer = document.createElement('div');
    this.announcer.className = 'exact-sr-only';
    this.announcer.setAttribute('aria-live', 'polite');

    this.viewport.append(this.sizer, this.scrollStrip, this.reflowOverlay);
    this.body.append(this.thumbsEl, this.viewport, this.drawerEl, this.popoverEl);
    this.shell.append(this.topbar, this.moreMenuEl, this.searchBar, this.body, this.toastEl, this.announcer);
    this.container.appendChild(this.shell);
  }

  _createPageLayers() {
    const pageBox = document.createElement('div');
    pageBox.className = 'exact-page-box';

    const pageImg = document.createElement('img');
    pageImg.className = 'exact-page-img';
    pageImg.decoding = 'async';
    pageImg.draggable = false;

    const pdfCanvas = document.createElement('canvas');
    pdfCanvas.className = 'exact-pdf-canvas';
    pdfCanvas.width = 0;
    pdfCanvas.height = 0;
    pdfCanvas.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;z-index:1;display:none;pointer-events:none;';

    const hlLayer = document.createElement('div');
    hlLayer.className = 'exact-hl-layer';

    const selLayer = document.createElement('div');
    selLayer.className = 'exact-sel-layer';

    const srLayer = document.createElement('div');
    srLayer.className = 'exact-sr-layer exact-sr-only';

    const interactionLayer = document.createElement('div');
    interactionLayer.className = 'exact-interaction-layer';

    const inkWrap = document.createElement('div');
    inkWrap.className = 'exact-ink-wrap';
    const inkSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    inkSvg.setAttribute('class', 'exact-ink-layer');
    inkSvg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    inkWrap.appendChild(inkSvg);

    const formLayer = document.createElement('div');
    formLayer.className = 'exact-form-layer';

    const watermarkEl = document.createElement('div');
    watermarkEl.className = 'exact-watermark';

    pageBox.append(pageImg, pdfCanvas, hlLayer, selLayer, srLayer, interactionLayer, inkWrap, formLayer, watermarkEl);
    return { pageBox, pageImg, pdfCanvas, hlLayer, selLayer, srLayer, interactionLayer, inkWrap, inkSvg, formLayer, watermarkEl };
  }

  _bindEvents() {
    const on = (el, type, fn, opts) => {
      el.addEventListener(type, fn, opts);
      this._unsubs.push(() => el.removeEventListener(type, fn, opts));
    };

    on(this.bookSelect, 'change', async () => {
      if (this.bookSelect.value) await this.loadBook(this.bookSelect.value);
    });
    on(this.pageJumpInput, 'change', () => {
      const n = parseInt(this.pageJumpInput.value, 10);
      if (Number.isFinite(n)) this.goToPage(n - 1);
    });
    on(this.pageJumpInput, 'keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        const n = parseInt(this.pageJumpInput.value, 10);
        if (Number.isFinite(n)) this.goToPage(n - 1);
      }
    });

    on(this.thumbBtn, 'click', () => {
      this.thumbsOpen = !this.thumbsOpen;
      this.thumbsEl.classList.toggle('hidden', !this.thumbsOpen);
      this.thumbBtn.classList.toggle('active', this.thumbsOpen);
      if (this.thumbsOpen) this._populateThumbs();
    });
    on(this.bookmarkBtn, 'click', () => this.toggleBookmark());
    on(this.searchBtn, 'click', () => this.openSearch());
    on(this.themeSelect, 'change', () => this.setDisplayPrefs({ theme: this.themeSelect.value }));
    on(this.ttsRateSelect, 'change', () => {
      this.ttsRate = Number(this.ttsRateSelect.value) || 1;
    });

    if (this.pdfBtn) {
      on(this.pdfBtn, 'click', async () => {
        await this.setEngineMode(this.viewMode === 'tiles' ? 'pdf' : 'tiles');
      });
    }

    // Search bar events
    on(this.searchInput, 'keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) this._stepSearch(-1);
        else if (this.searchQuery === this.searchInput.value.trim() && this.searchMatches.length) this._stepSearch(1);
        else this.runSearch(this.searchInput.value);
      } else if (e.key === 'Escape') {
        this.closeSearch();
      }
    });
    on(this.searchInput, 'input', () => {
      const q = this.searchInput.value.trim();
      clearTimeout(this._searchDebounceTimer);
      if (!q) {
        this.searchQuery = '';
        this.searchMatches = [];
        this.searchIndex = -1;
        this.searchCount.textContent = '0/0';
        this._refreshVisibleHighlights();
        return;
      }
      if (q.length >= 2) {
        this._searchDebounceTimer = setTimeout(() => {
          if (!this._destroyed && this.searchOpen && this.searchInput.value.trim() === q) {
            this.runSearch(q);
          }
        }, 180);
      }
    });

    // Capture-phase Ctrl/Cmd+F interceptor: ALWAYS focuses our custom search bar (never native browser find!)
    const onCtrlF = (e) => {
      if (this._destroyed || !this.shell.isConnected) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        e.stopPropagation();
        const selSeed = this.getSelectedText().trim().slice(0, 60);
        this.openSearch(selSeed || '');
      }
    };
    window.addEventListener('keydown', onCtrlF, true);
    this._unsubs.push(() => window.removeEventListener('keydown', onCtrlF, true));

    // Global key handling: Shift+Arrow selection extend, Escape clear
    on(window, 'keydown', (e) => {
      if (this._destroyed || !this.shell.isConnected) return;
      if (isEditableTarget(document.activeElement)) return;
      if (e.key === 'Escape') {
        if (this.moreMenuEl && !this.moreMenuEl.classList.contains('hidden')) {
          this.moreMenuEl.classList.add('hidden');
          this.moreBtn?.classList.remove('active');
        } else if (!this.popoverEl.classList.contains('hidden')) {
          this.popoverEl.classList.add('hidden');
        } else if (this.searchOpen) {
          this.closeSearch();
        } else if (this.selection) {
          this.clearSelection();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
        const text = this.getSelectedText();
        if (text && this.bookId && !(window.getSelection()?.toString())) {
          // Track whether the browser dispatches a synchronous `copy` event; only fall back if it does not.
          this._copyEventFired = false;
          setTimeout(() => {
            if (!this._copyEventFired && !this._destroyed) {
              this.copySelection().catch(() => {});
            }
          }, 0);
        }
      }
      if (e.shiftKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') && this.selection) {
        e.preventDefault();
        this._extendSelectionByCluster(e.key === 'ArrowRight' ? 1 : -1);
      }
    });

    // Synchronous Ctrl+C copy quota handler on document (catches copy even when focus is on <body>!)
    on(document, 'copy', (e) => {
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      const text = this.getSelectedText();
      if (!text || !this.bookId) return;
      this._copyEventFired = true;
      e.preventDefault();
      if (text.length > this.quotaLeft) {
        this.copyStatus = `Copy blocked (quota: ${this.quotaLeft} left, need ${text.length})`;
        this._showToast(this.copyStatus);
        this._emitChange();
        return;
      }
      if (e.clipboardData) {
        e.clipboardData.setData('text/plain', text);
      }
      this.quotaLeft = Math.max(0, this.quotaLeft - text.length);
      this.copyStatus = `Copied ${text.length} chars (${this.quotaLeft} left)`;
      this._showToast(this.copyStatus);
      this._emitChange();
      // Reconcile asynchronously with server quota
      this._checkCopyQuota(text.length).catch(() => {});
    });

    // Single-page image 403 one-shot refresh retry
    this._bindImageRetry(this.pageImg, () => this.currentPage);

    // Single-page layer pointer events
    this._bindLayerPointerEvents(
      { interactionLayer: this.interactionLayer, inkWrap: this.inkWrap, pageBox: this.pageBox },
      () => this.currentPage,
    );

    // Back/Forward browser history navigation for real hyperlink jumps inside Original Pages (Mode 2)
    on(window, 'popstate', () => {
      if (this._destroyed || !this.manifest) return;
      try {
        const sp = new URLSearchParams(window.location.search);
        const urlBook = sp.get('book');
        if (urlBook && urlBook !== this.bookId) return;
        const rawPage = parseInt(sp.get('page') || '', 10);
        if (Number.isFinite(rawPage) && rawPage >= 1) {
          this.goToPage(rawPage - 1);
          const sec = (sp.get('section') || '').trim();
          if (sec) this._pendingAnchorHighlight = sec;
        }
      } catch { /* ignore */ }
    });

    // Viewport scroll listener for Scroll mode + tiled high-zoom Vector PDF re-rendering
    on(this.viewport, 'scroll', () => {
      if (this.paginated) {
        if (this.viewMode === 'pdf' && this._pdfTiledMode) {
          clearTimeout(this._pdfTileScrollTimer);
          this._pdfTileScrollTimer = setTimeout(() => {
            if (!this._destroyed && this.paginated && this.manifest?.pages?.[this.currentPage]) {
              this._renderPdfPage(this.manifest.pages[this.currentPage], this.renderTurn).catch(() => {});
            }
          }, 90);
        }
        return;
      }
      if (this._suppressScrollSync || this._scrollRaf) return;
      this._scrollRaf = requestAnimationFrame(() => {
        this._scrollRaf = 0;
        if (!this._suppressScrollSync) this._onScrollUpdate();
      });
    }, { passive: true });

    // Close Tools popover on outside click
    on(document, 'pointerdown', (e) => {
      if (!this.moreMenuEl || this.moreMenuEl.classList.contains('hidden')) return;
      if (this.moreMenuEl.contains(e.target) || this.moreBtn.contains(e.target)) return;
      this.moreMenuEl.classList.add('hidden');
      this.moreBtn.classList.remove('active');
    });

    // Two-finger trackpad pinch-to-zoom (Ctrl/Meta + wheel) & Safari gesture zoom, anchored AT the cursor!
    // Works cleanly in BOTH Paginated mode and Scroll mode without switching modes or resetting page!
    const applyPinchZoom = (nextZoom, clientX, clientY) => {
      const clamped = clamp(nextZoom, 0.25, 10);
      const oldScale = Math.max(0.05, this.currentScale || 1);
      if (Math.abs(clamped - oldScale) < 0.002) return;
      const vpRect = this.viewport.getBoundingClientRect();
      const cx = clientX - vpRect.left;
      const cy = clientY - vpRect.top;

      if (this.paginated) {
        const sizerRect = this.sizer.getBoundingClientRect();
        const docX = (clientX - sizerRect.left) / oldScale;
        const docY = (clientY - sizerRect.top) / oldScale;

        this.userZoom = clamped;
        this._applyScale();

        const newScale = Math.max(0.05, this.currentScale || clamped);
        const newSizerRect = this.sizer.getBoundingClientRect();
        const desiredLeft = newSizerRect.left + docX * newScale - vpRect.left;
        const desiredTop = newSizerRect.top + docY * newScale - vpRect.top;
        this.viewport.scrollLeft += desiredLeft - cx;
        this.viewport.scrollTop += desiredTop - cy;
      } else {
        // Scroll mode: anchor to the exact slot under cursor (fallback: currentPage slot)
        const anchorSlot = this._scrollSlots.get(this.currentPage);
        let targetEl = anchorSlot?.el || null;
        for (const slot of this._scrollSlots.values()) {
          const r = slot.el.getBoundingClientRect();
          if (clientY >= r.top && clientY <= r.bottom) { targetEl = slot.el; break; }
        }
        const prevRect = targetEl ? targetEl.getBoundingClientRect() : null;
        const relX = prevRect && prevRect.width > 0 ? (clientX - prevRect.left) / prevRect.width : 0.5;
        const relY = prevRect && prevRect.height > 0 ? (clientY - prevRect.top) / prevRect.height : 0;

        this._suppressScrollSync = true;
        this.userZoom = clamped;
        this._applyScale();

        if (targetEl) {
          const nextRect = targetEl.getBoundingClientRect();
          const desiredLeft = nextRect.left + relX * nextRect.width - vpRect.left;
          const desiredTop = nextRect.top + relY * nextRect.height - vpRect.top;
          this.viewport.scrollLeft += desiredLeft - cx;
          this.viewport.scrollTop += desiredTop - cy;
        }
        requestAnimationFrame(() => { this._suppressScrollSync = false; });
      }

      this._emitChange();
      clearTimeout(this._pinchRenderTimer);
      this._pinchRenderTimer = setTimeout(() => {
        if (this._destroyed) return;
        const curMeta = this.manifest?.pages?.[this.currentPage];
        const canPdf = Boolean(this._hasPagePdf(curMeta));
        if (!this.paginated || this.viewMode === 'tiles') {
          this._updateTileResolution();
        } else if (this.viewMode === 'pdf' && canPdf && curMeta) {
          this._renderPdfPage(curMeta, this.renderTurn).catch(() => {});
        }
      }, 65);
    };

    on(this.viewport, 'wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      const factor = Math.exp(-e.deltaY * 0.008);
      applyPinchZoom((this.currentScale || 1) * factor, e.clientX, e.clientY);
    }, { passive: false });

    // Safari / macOS WebKit native trackpad gesture pinch
    let gestureBaseZoom = 1;
    let gesturePt = { x: 0, y: 0 };
    on(this.viewport, 'gesturestart', (e) => {
      e.preventDefault();
      gestureBaseZoom = this.currentScale || 1;
      gesturePt = { x: e.clientX || (this.viewport.getBoundingClientRect().left + this.viewport.clientWidth / 2), y: e.clientY || (this.viewport.getBoundingClientRect().top + this.viewport.clientHeight / 2) };
    }, { passive: false });
    on(this.viewport, 'gesturechange', (e) => {
      e.preventDefault();
      applyPinchZoom(gestureBaseZoom * (e.scale || 1), gesturePt.x, gesturePt.y);
    }, { passive: false });
    on(this.viewport, 'gestureend', (e) => {
      e.preventDefault();
    }, { passive: false });
  }

  _bindImageRetry(img, getPageIdx) {
    img.addEventListener('error', async () => {
      if (this._destroyed || img.dataset.retried === '1' || !this.bookId) return;
      if (!img.getAttribute('src')) return;
      img.dataset.retried = '1';
      try {
        const pageIdx = getPageIdx();
        const pm0 = this.manifest?.pages?.[pageIdx];
        if (pm0 && !this._getTileUrl(pm0, this.currentScale) && this._hasPagePdf(pm0)) {
          if (this.paginated) await this._renderPdfPage(pm0, this.renderTurn);
          else await this._renderScrollSlotPdf(pageIdx);
          return;
        }
        await this._refreshManifest();
        const pm = this.manifest?.pages?.[pageIdx];
        if (pm) {
          const url = this._getTileUrl(pm, this.currentScale);
          if (url) img.src = url;
          else if (this._hasPagePdf(pm)) {
            if (this.paginated) await this._renderPdfPage(pm, this.renderTurn);
            else await this._renderScrollSlotPdf(pageIdx);
          }
        }
      } catch {
        // leave failed
      }
    });
    img.addEventListener('load', () => {
      delete img.dataset.retried;
    });
  }

  _bindLayerPointerEvents(els, getPageIdx) {
    const { interactionLayer, inkWrap, pageBox } = els;

    const toPagePt = (e) => {
      const pi = getPageIdx();
      const { width: W, height: H } = this._getPageSize(pi);
      const r = pageBox.getBoundingClientRect();
      const x = clamp(((e.clientX - r.left) / Math.max(1, r.width)) * W, 0, W);
      const y = clamp(((e.clientY - r.top) / Math.max(1, r.height)) * H, 0, H);
      const p = typeof e.pressure === 'number' && e.pressure > 0 ? +e.pressure.toFixed(3) : 0.5;
      return { x, y, u: +(x / W).toFixed(5), v: +(y / H).toFixed(5), p, W, H };
    };

    // Interaction layer: text selection, shapes, eraser
    interactionLayer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const pi = getPageIdx();
      const td = this.textCache.get(pi);
      const pt = toPagePt(e);

      if (this.tool === 'select' || this.tool === 'highlight') {
        if (!td || !td.words.length) return;
        e.preventDefault();
        // Clear any stray native browser selection so custom backwards/forward selection never fights it
        try { window.getSelection()?.removeAllRanges?.(); } catch { /* ignore */ }
        interactionLayer.setPointerCapture?.(e.pointerId);
        const pos = this._hitTestCluster(pt.x, pt.y, td);
        if (!pos) return;

        // Double/triple click detection (works for both mouse & synthetic pointer events)
        const now = Date.now();
        let clicks = e.detail || 1;
        if (clicks <= 1) {
          if (now - this._lastClickMeta.time < 420 && this._lastClickMeta.wi === pos.wi) {
            clicks = this._lastClickMeta.count + 1;
          } else {
            clicks = 1;
          }
        }
        this._lastClickMeta = { time: now, count: clicks, wi: pos.wi };

        if (clicks >= 3) {
          const line = td.lines.find((ln) => pos.wi >= ln.words[0] && pos.wi < ln.words[1]);
          if (line && line.words[1] > line.words[0]) {
            const endWi = Math.min(td.words.length - 1, line.words[1] - 1);
            this.selection = {
              pageIndex: pi,
              anchor: { wi: line.words[0], ci: 0 },
              focus: { wi: endWi, ci: td.words[endWi].clusters.length },
            };
          }
          this._selecting = false;
        } else if (clicks === 2) {
          this.selection = {
            pageIndex: pi,
            anchor: { wi: pos.wi, ci: 0 },
            focus: { wi: pos.wi, ci: td.words[pos.wi].clusters.length },
          };
          this._selecting = false;
        } else {
          this.selection = { pageIndex: pi, anchor: pos, focus: pos };
          this._selecting = true;
        }
        this._syncSelectionText();
        this._refreshVisibleSelections();
        this._emitChange();
        return;
      }

      if (this.tool === 'underline' || this.tool === 'rect' || this.tool === 'ellipse') {
        e.preventDefault();
        interactionLayer.setPointerCapture?.(e.pointerId);
        this._pushUndo(pi);
        this.activeShape = {
          id: uid('shp'),
          kind: this.tool,
          color: this.tool === 'underline' ? '#e11d48' : '#2563eb',
          widthNorm: +(2.2 / pt.W).toFixed(5),
          x0: pt.u,
          y0: pt.v,
          x1: pt.u,
          y1: pt.v,
        };
        const list = this.shapesByPage.get(pi) || [];
        list.push(this.activeShape);
        this.shapesByPage.set(pi, list);
        this._renderInkOnPage(pi);
        return;
      }

      if (this.tool === 'eraser') {
        e.preventDefault();
        interactionLayer.setPointerCapture?.(e.pointerId);
        this._erasing = true;
        this._eraseAt(pi, pt.x, pt.y, pt.W, pt.H);
      }
    });

    interactionLayer.addEventListener('pointermove', (e) => {
      const pi = getPageIdx();
      if (this._selecting && (this.tool === 'select' || this.tool === 'highlight')) {
        const td = this.textCache.get(pi);
        if (!td || !this.selection || this.selection.pageIndex !== pi) return;
        const pt = toPagePt(e);
        const pos = this._hitTestCluster(pt.x, pt.y, td);
        if (pos) {
          const prev = this.selection.focus;
          if (!prev || prev.wi !== pos.wi || prev.ci !== pos.ci) {
            this.selection.focus = pos;
            if (!this._selRaf) {
              this._selRaf = requestAnimationFrame(() => {
                this._selRaf = 0;
                this._syncSelectionText();
                this._refreshVisibleSelections();
              });
            }
          }
        }
        return;
      }
      if (this.activeShape) {
        const pt = toPagePt(e);
        this.activeShape.x1 = pt.u;
        this.activeShape.y1 = this.activeShape.kind === 'underline' ? this.activeShape.y0 : pt.v;
        // O(1) in-place SVG attribute update (never destroys/rebuilds the whole SVG during drag!)
        if (!this._shapeRaf) {
          this._shapeRaf = requestAnimationFrame(() => {
            this._shapeRaf = 0;
            if (!this.activeShape) return;
            const el = this.activeShapeEl;
            if (el) {
              const { width: W, height: H } = this._getPageSize(pi);
              const x0 = this.activeShape.x0 * W;
              const y0 = this.activeShape.y0 * H;
              const x1 = this.activeShape.x1 * W;
              const y1 = this.activeShape.y1 * H;
              if (this.activeShape.kind === 'underline') {
                el.setAttribute('x2', String(x1));
                el.setAttribute('y2', String(y1));
              } else if (this.activeShape.kind === 'rect') {
                el.setAttribute('x', String(Math.min(x0, x1)));
                el.setAttribute('y', String(Math.min(y0, y1)));
                el.setAttribute('width', String(Math.abs(x1 - x0)));
                el.setAttribute('height', String(Math.abs(y1 - y0)));
              } else if (this.activeShape.kind === 'ellipse') {
                el.setAttribute('cx', String((x0 + x1) / 2));
                el.setAttribute('cy', String((y0 + y1) / 2));
                el.setAttribute('rx', String(Math.abs(x1 - x0) / 2));
                el.setAttribute('ry', String(Math.abs(y1 - y0) / 2));
              }
            } else {
              this._renderInkOnPage(pi);
            }
          });
        }
        return;
      }
      if (this._erasing && this.tool === 'eraser') {
        const pt = toPagePt(e);
        this._eraseAt(pi, pt.x, pt.y, pt.W, pt.H);
      }
    });

    const endInteraction = (e) => {
      const pi = getPageIdx();
      if (this._selecting) {
        if (this._selRaf) {
          cancelAnimationFrame(this._selRaf);
          this._selRaf = 0;
        }
        this._selecting = false;
        this._syncSelectionText();
        this._refreshVisibleSelections();
        if (this.tool === 'highlight' && this.getSelectedText()) {
          this._commitHighlightFromSelection();
        } else {
          this._emitChange();
        }
      }
      if (this.activeShape) {
        if (this._shapeRaf) { cancelAnimationFrame(this._shapeRaf); this._shapeRaf = 0; }
        const shape = this.activeShape;
        if (e?.type === 'pointerup') {
          const pt = toPagePt(e);
          shape.x1 = pt.u;
          shape.y1 = shape.kind === 'underline' ? shape.y0 : pt.v;
        }
        this.activeShape = null;
        this.activeShapeEl = null;
        this._renderInkOnPage(pi);
        this._refreshThumbOverlay(pi);
        this._persistAnnotationsLocal();
        this._saveAnnotationServer('shape', pi, {}, shape);
        this._emitChange();
      }
      this._erasing = false;
    };
    interactionLayer.addEventListener('pointerup', endInteraction);
    interactionLayer.addEventListener('pointercancel', endInteraction);

    // Ink wrap: freehand pen using coalesced pointer events in page units + O(1) rAF path updates
    // Capture-time micro-jitter filter keeps preview & committed stroke 100% identical (no post-confirm reshaping!).
    const appendStrokePt = (stroke, pt, carryPressure = false) => {
      const pts = stroke.pts;
      const prev = pts[pts.length - 1];
      const nextP = carryPressure && prev ? prev[2] : pt.p;
      if (prev && Math.hypot(pt.u - prev[0], pt.v - prev[1]) < 0.0002 && Math.abs(nextP - prev[2]) <= 0.05) {
        return false;
      }
      pts.push([pt.u, pt.v, nextP]);
      return true;
    };

    inkWrap.addEventListener('pointerdown', (e) => {
      if (this.tool !== 'pen') return;
      e.preventDefault();
      inkWrap.setPointerCapture?.(e.pointerId);
      const pi = getPageIdx();
      const pt = toPagePt(e);
      this._pushUndo(pi);
      this.activeStroke = {
        id: uid('ink'),
        color: this.penColor,
        widthNorm: +(this.penWidthPx / pt.W).toFixed(5),
        pts: [[pt.u, pt.v, pt.p]],
      };
      const list = this.strokesByPage.get(pi) || [];
      list.push(this.activeStroke);
      this.strokesByPage.set(pi, list);
      this._renderInkOnPage(pi);
    });
    inkWrap.addEventListener('pointermove', (e) => {
      if (!this.activeStroke || this.tool !== 'pen') return;
      const pi = getPageIdx();
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      let added = false;
      for (const ev of events) {
        if (appendStrokePt(this.activeStroke, toPagePt(ev), false)) added = true;
      }
      if (!added) return;
      // Invalidate active stroke cache and update ONLY that single <path> inside rAF (60fps!)
      this.activeStroke._cachedD = '';
      if (!this._inkRaf) {
        this._inkRaf = requestAnimationFrame(() => {
          this._inkRaf = 0;
          if (!this.activeStroke) return;
          const pathEl = this.activeStrokeEl;
          if (pathEl) {
            const { width: W, height: H } = this._getPageSize(pi);
            pathEl.setAttribute('d', computeInkPathD(this.activeStroke, W, H));
          } else {
            this._renderInkOnPage(pi);
          }
        });
      }
    });
    const endStroke = (e) => {
      if (!this.activeStroke) return;
      if (this._inkRaf) { cancelAnimationFrame(this._inkRaf); this._inkRaf = 0; }
      const pi = getPageIdx();
      const stroke = this.activeStroke;
      // Include final pointerup position without adding a pressure-release blob on styluses.
      if (e?.type === 'pointerup') {
        const carryPressure = !(typeof e.pressure === 'number' && e.pressure > 0);
        appendStrokePt(stroke, toPagePt(e), carryPressure);
      }
      this.activeStroke = null;
      this.activeStrokeEl = null;
      // Do NOT run post-confirm RDP simplification on stroke.pts: removing control points
      // changes perfect-freehand's streamline/smoothing curve immediately after release.
      // Lock the exact SVG path computed from the raw captured points so preview === commit === zoom === reload.
      const { width: W, height: H } = this._getPageSize(pi);
      stroke._cachedD = computeInkPathD(stroke, W, H);
      stroke._cachedW = W;
      stroke._cachedH = H;
      this._renderInkOnPage(pi);
      this._refreshThumbOverlay(pi);
      this._persistAnnotationsLocal();
      this._saveAnnotationServer('ink', pi, {}, serializeStroke(stroke));
      this._emitChange();
    };
    inkWrap.addEventListener('pointerup', endStroke);
    inkWrap.addEventListener('pointercancel', endStroke);
  }

  _initResizeAndDpr() {
    if (typeof ResizeObserver === 'function') {
      this._resizeObserver = new ResizeObserver(() => {
        if (this._destroyed) return;
        this._applyScale();
        if (this.viewMode === 'tiles') this._updateTileResolution();
      });
      this._resizeObserver.observe(this.viewport);
    }
    this._watchDpr();
  }

  _watchDpr() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const dpr = window.devicePixelRatio || 1;
    this.hidpiScale = dpr;
    try {
      this._dprMql = window.matchMedia(`(resolution: ${dpr}dppx)`);
      const onChange = () => {
        if (this._destroyed) return;
        this.hidpiScale = window.devicePixelRatio || 1;
        this._updateTileResolution();
        this._watchDpr();
      };
      this._dprMql.addEventListener('change', onChange, { once: true });
    } catch {
      // older browsers
    }
  }

  _getPageSize(pageIndex = this.currentPage) {
    const p = this.manifest?.pages?.[pageIndex] || this.manifest?.pages?.[0];
    return {
      width: p?.widthPx || this.width || 520,
      height: p?.heightPx || this.height || 680,
    };
  }

  _computeScale(pageW) {
    const availW = Math.max(180, (this.viewport.clientWidth || this.width) - 24);
    if (_rustWasmMod && typeof _rustWasmMod.mode2_compute_view_scale === 'function') {
      try {
        const res = _rustWasmMod.mode2_compute_view_scale(
          pageW,
          this.height || 680,
          availW,
          this.userZoom === null ? 0 : this.userZoom,
          this.hidpiScale || 1,
        );
        if (res && Number.isFinite(res.scale)) return res.scale;
      } catch {
        // fall back
      }
    }
    if (this.userZoom === null) {
      return Math.min(1, availW / Math.max(1, pageW));
    }
    return this.userZoom;
  }

  _hasPngTiles(manifest = this.manifest) {
    const pages = manifest?.pages;
    if (!Array.isArray(pages) || !pages.length) return false;
    return pages.some((p) => Boolean(p?.tile1xUrl || p?.webp1xUrl || p?.tile2xUrl || p?.webp2xUrl || p?.tile3xUrl || p?.tile4xUrl));
  }

  _hasPagePdf(pageMeta, manifest = this.manifest) {
    if (!pageMeta && !manifest) return false;
    const allowPdf = this.enablePdfPreview || !this._hasPngTiles(manifest);
    return Boolean(allowPdf && (pageMeta?.pagePdfUrl || pageMeta?.chapterPdfUrl || manifest?.pdfUrl));
  }

  _syncPdfToggleAvailability() {
    if (!this.pdfBtn) return;
    const hasPng = this._hasPngTiles(this.manifest);
    if (this.manifest && !hasPng) {
      this.pdfBtn.disabled = true;
      this.pdfBtn.setAttribute('aria-disabled', 'true');
      this.pdfBtn.title = 'Slim PDF-only book — PNG tiles not generated';
      this.pdfBtn.classList.add('active');
    } else {
      this.pdfBtn.disabled = false;
      this.pdfBtn.removeAttribute('aria-disabled');
      this.pdfBtn.title = 'Switch between raster tiles and true vector PDF.js rendering';
      this.pdfBtn.classList.toggle('active', this.viewMode === 'pdf');
    }
  }

  _getTileUrl(pageMeta, scale) {
    if (!pageMeta) return '';
    const dpr = this.hidpiScale || 1;
    let tier = '2x';
    if (_rustWasmMod && typeof _rustWasmMod.mode2_compute_view_scale === 'function') {
      try {
        const res = _rustWasmMod.mode2_compute_view_scale(
          pageMeta.widthPx || 520,
          pageMeta.heightPx || 680,
          pageMeta.widthPx || 520,
          scale,
          dpr,
        );
        if (res?.tileTier) tier = res.tileTier;
      } catch {
        // fall back
      }
    } else {
      const eff = scale * dpr;
      tier = eff <= 1.02 ? '1x' : eff <= 2.02 ? '2x' : eff <= 3.02 ? '3x' : '4x';
    }
    const u4 = pageMeta.tile4xUrl;
    const u3 = pageMeta.tile3xUrl;
    const u2 = pageMeta.tile2xUrl || pageMeta.webp2xUrl;
    const u1 = pageMeta.tile1xUrl || pageMeta.webp1xUrl;
    if (tier === '4x') return u4 || u3 || u2 || u1 || '';
    if (tier === '3x') return u3 || u4 || u2 || u1 || '';
    if (tier === '2x') return u2 || u3 || u4 || u1 || '';
    return u1 || u2 || u3 || u4 || '';
  }

  _syncFormLayerScale(formLayer, pageW, pageH, cssW, cssH) {
    if (!formLayer) return;
    const w = Math.max(1, pageW);
    const h = Math.max(1, pageH);
    const sx = cssW / w;
    const sy = cssH / h;
    formLayer.style.width = `${w}px`;
    formLayer.style.height = `${h}px`;
    formLayer.style.transformOrigin = '0 0';
    formLayer.style.transform = (Math.abs(sx - 1) < 0.001 && Math.abs(sy - 1) < 0.001)
      ? 'none'
      : `scale(${sx}, ${sy})`;
  }

  _getMaxPageWidth() {
    const pages = this.manifest?.pages;
    if (!Array.isArray(pages) || !pages.length) return this.width || 520;
    let maxW = 0;
    for (const p of pages) {
      const w = Number(p?.widthPx || 0);
      if (Number.isFinite(w) && w > maxW) maxW = w;
    }
    return maxW > 0 ? maxW : (this.width || 520);
  }

  _computeScaleForSlot(pageW) {
    if (this.paginated) return this._computeScale(pageW);
    const maxW = this._getMaxPageWidth();
    const availW = Math.max(180, (this.viewport.clientWidth || this.width) - 24);
    const fitMax = Math.min(1, availW / Math.max(1, maxW));
    const targetW = maxW * (this.userZoom === null ? fitMax : this.userZoom);
    return targetW / Math.max(1, pageW);
  }

  _applyScale() {
    const { width: pageW, height: pageH } = this._getPageSize(this.currentPage);
    const scale = this._computeScaleForSlot(pageW);
    this.currentScale = scale;
    this.zoom = scale;

    if (this.paginated) {
      // Size pageBox directly to scaled CSS pixels (NO transform: scale() on PDF/image!)
      // while keeping .exact-form-layer in native W×H units scaled proportionally so
      // inputs, checkboxes, radios, range sliders, color pickers, buttons & fonts NEVER overflow or shrink!
      const sW = Math.round(pageW * scale);
      const sH = Math.round(pageH * scale);
      this.pageBox.style.width = `${sW}px`;
      this.pageBox.style.height = `${sH}px`;
      this.pageBox.style.transform = 'none';
      this.sizer.style.width = `${sW}px`;
      this.sizer.style.height = `${sH}px`;
      this._syncFormLayerScale(this.formLayer, pageW, pageH, sW, sH);
    } else {
      for (const [idx, slot] of this._scrollSlots.entries()) {
        const sz = this._getPageSize(idx);
        const s = this._computeScaleForSlot(sz.width);
        const sW = Math.round(sz.width * s);
        const sH = Math.round(sz.height * s);
        slot.el.style.width = `${sW}px`;
        slot.el.style.height = `${sH}px`;
        if (slot.els) {
          slot.els.pageBox.style.width = `${sW}px`;
          slot.els.pageBox.style.height = `${sH}px`;
          slot.els.pageBox.style.transform = 'none';
          this._syncFormLayerScale(slot.els.formLayer, sz.width, sz.height, sW, sH);
        }
      }
      this.documentHeight = this.scrollStrip.scrollHeight || this.documentHeight;
    }
  }

  _updateTileResolution() {
    if (!this.manifest) return;
    if (this.paginated) {
      const pm = this.manifest.pages[this.currentPage];
      const nextUrl = this._getTileUrl(pm, this.currentScale);
      if (this.viewMode === 'pdf' && this._hasPagePdf(pm)) return;
      if (nextUrl && this.pageImg.src !== new URL(nextUrl, window.location.href).href) {
        this.pageImg.src = nextUrl;
      } else if (!nextUrl && this._hasPagePdf(pm)) {
        this._renderPdfPage(pm, this.renderTurn).catch(() => {});
      }
    } else {
      const dpr = this.hidpiScale || 1;
      for (const [idx, slot] of this._scrollSlots.entries()) {
        if (!slot.loaded || !slot.els) continue;
        const pm = this.manifest.pages[idx];
        const sz = this._getPageSize(idx);
        const s = this._computeScaleForSlot(sz.width);
        const nextUrl = this._getTileUrl(pm, s);
        if (nextUrl) {
          if (slot.els.pdfCanvas) slot.els.pdfCanvas.style.display = 'none';
          slot.els.pageImg.style.display = 'block';
          slot.els.pageImg.style.opacity = '';
          if (slot.els.pageImg.src !== new URL(nextUrl, window.location.href).href) {
            slot.els.pageImg.src = nextUrl;
          }
        } else if (this._hasPagePdf(pm)) {
          const scaleDelta = Math.abs((slot.renderedScale || 0) - s);
          const dprDelta = Math.abs((slot.renderedDpr || 0) - dpr);
          if (!slot.els.pdfCanvas?.width || scaleDelta > 0.04 || dprDelta > 0.05) {
            this._renderScrollSlotPdf(idx).catch(() => {});
          }
        }
      }
    }
  }

  _showToast(msg, ms = 2600) {
    this.toastEl.textContent = msg;
    this.toastEl.classList.remove('hidden');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this.toastEl.classList.add('hidden');
    }, ms);
  }

  _updateToolClasses() {
    const apply = (els) => {
      if (!els) return;
      els.interactionLayer.classList.toggle('active', this.tool === 'select' || this.tool === 'highlight');
      els.interactionLayer.classList.toggle('shape-mode', this.tool === 'underline' || this.tool === 'rect' || this.tool === 'ellipse');
      els.interactionLayer.classList.toggle('eraser-mode', this.tool === 'eraser');
      els.inkWrap.classList.toggle('drawing', this.tool === 'pen');
      // When drawing shapes (underline/rect/ellipse) or erasing, put interactionLayer ABOVE formLayer
    // so dragging across inputs draws the shape cleanly instead of focusing inputs!
    if (this.tool === 'underline' || this.tool === 'rect' || this.tool === 'ellipse' || this.tool === 'eraser') {
      els.interactionLayer.style.zIndex = '7';
    } else {
      els.interactionLayer.style.zIndex = '4';
    }
      if (els.formLayer) els.formLayer.classList.toggle('links-passthrough', this.tool !== 'select');
    };
    apply({ interactionLayer: this.interactionLayer, inkWrap: this.inkWrap, formLayer: this.formLayer });
    for (const slot of this._scrollSlots.values()) {
      if (slot.els) apply(slot.els);
    }
  }

  setTool(tool) {
    this.tool = tool;
    for (const [k, btn] of Object.entries(this.toolButtons)) {
      btn.classList.toggle('active', k === tool);
    }
    this._updateToolClasses();
    if (tool === 'highlight' && this.selection && this.getSelectedText()) {
      this._commitHighlightFromSelection();
    }
  }

  setDisplayPrefs(prefs = {}) {
    if (prefs.theme && ['light', 'sepia', 'dark', 'high-contrast'].includes(prefs.theme)) {
      this.theme = prefs.theme;
      this.shell.dataset.theme = this.theme;
      if (this.themeSelect) this.themeSelect.value = this.theme;
    }
    this._emitChange();
  }

  // --- Network helpers: Single-refresh 403 retry ---
  async _refreshManifest() {
    if (!this.bookId) throw new Error('No book loaded');
    if (this._refreshPromise) return this._refreshPromise;
    this._refreshPromise = (async () => {
      const url = `/api/books/${encodeURIComponent(this.bookId)}/manifest`;
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Manifest refresh failed: HTTP ${r.status}`);
      const m = await r.json();
      this.manifest = m;
      this.quotaLimit = Number(m.quotaLimit ?? this.quotaLimit ?? 300);
      this.quotaLeft = Number(m.quotaLeft ?? this.quotaLimit);
      return m;
    })();
    try {
      return await this._refreshPromise;
    } finally {
      this._refreshPromise = null;
    }
  }

  async _fetchWithRefresh(url, init, pageIndex = -1, urlKind = '') {
    let resp = await fetch(url, init);
    if (resp.status === 403 && this.bookId) {
      await this._refreshManifest();
      let retryUrl = url;
      if (pageIndex >= 0 && urlKind && this.manifest?.pages?.[pageIndex]?.[urlKind]) {
        retryUrl = this.manifest.pages[pageIndex][urlKind];
      }
      resp = await fetch(retryUrl, init);
    }
    return resp;
  }

  async _checkCopyQuota(charLen) {
    if (!this.bookId) return false;
    try {
      const resp = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/events/copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chars: charLen }),
      });
      const j = await resp.json().catch(() => ({}));
      if (typeof j.remaining === 'number') this.quotaLeft = j.remaining;
      if (typeof j.limit === 'number') this.quotaLimit = j.limit;
      if (!resp.ok) {
        this.copyStatus = `Copy blocked (quota ${j.used || 0}/${j.limit || 0} chars)`;
        this._showToast(this.copyStatus);
        this._emitChange();
        return false;
      }
      this.copyStatus = `Copied (${this.quotaLeft}/${this.quotaLimit} chars left)`;
      this._emitChange();
      return true;
    } catch {
      return false;
    }
  }

  async copySelection() {
    const text = this.getSelectedText();
    if (!text) return false;
    if (text.length > this.quotaLeft) {
      this.copyStatus = `Copy blocked (quota: ${this.quotaLeft} left, need ${text.length})`;
      this._showToast(this.copyStatus);
      this._emitChange();
      return false;
    }
    this.quotaLeft = Math.max(0, this.quotaLeft - text.length);
    this.copyStatus = `Copied ${text.length} chars (${this.quotaLeft} left)`;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    } catch {
      // clipboard permission may deny in background; still track quota
    }
    this._showToast(this.copyStatus);
    this._emitChange();
    return this._checkCopyQuota(text.length);
  }

  // --- Initialization & Book Loading ---
  async init() {
    this._loadSystemStatus().catch(() => {});
    try {
      const r = await fetch('/api/books');
      if (r.ok) {
        const j = await r.json();
        this.books = j.books || [];
      }
    } catch {
      this.books = [];
    }
    this.bookSelect.innerHTML = '';
    for (const b of this.books) {
      const opt = document.createElement('option');
      opt.value = b.bookId;
      opt.textContent = `${b.title && b.title !== b.bookId ? b.title : b.bookId} (${b.pageCount}p)`;
      this.bookSelect.appendChild(opt);
    }
    const initial = this.bookId || (this.books[0] && this.books[0].bookId);
    if (initial) {
      this.bookSelect.value = initial;
      await this.loadBook(initial);
    }
  }

  _clearVisualSurface() {
    if (this._activePdfRenderTask) {
      try { this._activePdfRenderTask.cancel(); } catch { /* ignore */ }
      this._activePdfRenderTask = null;
    }
    this._exitScrollMode();
    if (this.pdfCanvas) {
      this.pdfCanvas.width = 0;
      this.pdfCanvas.height = 0;
      this.pdfCanvas.style.display = 'none';
    }
    if (this.pageImg) {
      this.pageImg.removeAttribute('src');
      this.pageImg.style.display = 'none';
      this.pageImg.style.opacity = '';
    }
    if (this.kfxSvgLayer) {
      this.kfxSvgLayer.innerHTML = '';
      this.kfxSvgLayer.style.display = 'none';
    }
    this.reflowOverlay?.classList.remove('open');
    if (this.hlLayer) this.hlLayer.innerHTML = '';
    if (this.selLayer) this.selLayer.innerHTML = '';
    if (this.srLayer) this.srLayer.innerHTML = '';
    if (this.formLayer) this.formLayer.innerHTML = '';
    if (this.inkSvg) {
      while (this.inkSvg.firstChild) this.inkSvg.removeChild(this.inkSvg.firstChild);
    }
    if (this.watermarkEl) this.watermarkEl.textContent = '';
  }

  async loadBook(bookId) {
    const loadTurn = ++this.renderTurn;
    clearTimeout(this._progressSaveTimer);
    this._progressSaveTimer = null;
    this._progressSeq++;
    this.stopReadAloud();
    this.bookId = bookId;
    this.currentUrl = `/api/books/${encodeURIComponent(bookId)}/manifest`;
    const r = await fetch(this.currentUrl);
    if (!r.ok) {
      if (loadTurn === this.renderTurn && !this._destroyed) {
        this.manifest = null;
        this.pageMap = null;
        this._clearVisualSurface();
        this._syncPdfToggleAvailability();
        this._showToast(`Failed loading "${bookId}" (HTTP ${r.status})`);
      }
      throw new Error(`Failed loading Mode 2 manifest for ${bookId}: HTTP ${r.status}`);
    }
    if (loadTurn !== this.renderTurn || this._destroyed) return;
    this.manifest = await r.json();
    this.quotaLimit = Number(this.manifest.quotaLimit ?? 300);
    this.quotaLeft = Number(this.manifest.quotaLeft ?? this.quotaLimit);
    if (!this._hasPngTiles(this.manifest) && this.viewMode === 'tiles') {
      this.viewMode = 'pdf';
    }
    this._syncPdfToggleAvailability();

    this.textCache.clear();
    this.textLru = [];
    this.formCache.clear();
    this.formLru = [];
    this.formValues = {};
    this.formGrades = {};
    this._pendingFormFields.clear();
    this.gradeBtn.style.display = 'none';
    this.selection = null;
    this.selectedText = '';
    this.searchMatches = [];
    this.searchIndex = -1;
    this._pdfDoc = null;
    this._pdfDocs.clear();
    this.currentPage = 0;

    try {
      const pmUrl = this.manifest.pageMapUrl;
      if (pmUrl) {
        const pm = await this._fetchWithRefresh(pmUrl);
        this.pageMap = pm.ok ? await pm.json() : null;
      } else {
        this.pageMap = null;
      }
    } catch {
      this.pageMap = null;
    }

    // Honor explicit URL ?page=N or ?section=ID on initial load instead of letting _loadProgress() override it
    let explicitPage = null;
    if (!this._initialUrlHandled && typeof window !== 'undefined') {
      this._initialUrlHandled = true;
      try {
        const sp = new URLSearchParams(window.location.search);
        const urlBook = sp.get('book');
        if (!urlBook || urlBook === bookId) {
          const rawPage = sp.get('page');
          if (rawPage !== null && rawPage !== '') {
            const pNum = parseInt(rawPage, 10);
            if (Number.isFinite(pNum) && pNum >= 1) {
              explicitPage = clamp(pNum - 1, 0, Math.max(0, (this.manifest?.pageCount || 1) - 1));
            }
          }
          const urlSec = (sp.get('section') || '').trim();
          if (explicitPage === null && urlSec && this.pageMap?.pages) {
            const hit = this.pageMap.pages.find((p) => p.sectionId === urlSec || (Array.isArray(p.elementIds) && p.elementIds.includes(urlSec)));
            if (hit && Number.isInteger(hit.pageIndex)) explicitPage = hit.pageIndex;
          }
        }
      } catch {
        // ignore URL parse error
      }
    }

    await Promise.all([
      this._loadAnnotations(),
      this._loadResponses(),
      explicitPage !== null ? Promise.resolve() : this._loadProgress(),
    ]);
    if (loadTurn !== this.renderTurn || this._destroyed) return;
    if (explicitPage !== null) this.currentPage = explicitPage;

    this.pageJumpInput.max = String(this.manifest.pageCount || 1);
    if (this.thumbsOpen) this._populateThumbs();

    if (this.paginated) {
      this._exitScrollMode();
      await this.render();
    } else {
      await this._enterScrollMode();
    }
    this._updateBookmarkButton();
    this._emitChange();
  }

  async loadUrl(_url) {
    if (!this.manifest) await this.init();
  }

  async loadSource(_content, _opts) {
    if (!this.manifest) await this.init();
  }

  // --- Progress Persistence ---
  async _loadProgress() {
    if (!this.bookId) return;
    const seqAtStart = this._progressSeq;
    const bookAtStart = this.bookId;
    try {
      const r = await fetch(`/api/books/${encodeURIComponent(bookAtStart)}/progress`);
      if (!r.ok) return;
      const p = await r.json();
      // Ignore stale response if user already navigated or switched books
      if (seqAtStart !== this._progressSeq || this.bookId !== bookAtStart || this._destroyed) return;
      if (typeof p.pageIndex === 'number' && p.pageIndex >= 0 && p.pageIndex < (this.manifest?.pageCount || 1)) {
        this.currentPage = p.pageIndex;
      }
    } catch {
      // ignore offline
    }
  }

  _scheduleSaveProgress() {
    if (!this.bookId) return;
    clearTimeout(this._progressSaveTimer);
    const seq = ++this._progressSeq;
    const targetBook = this.bookId;
    const targetPage = this.currentPage;
    const targetMode = this.paginated ? 'paginated' : 'scroll';
    this._progressSaveTimer = setTimeout(async () => {
      if (this._destroyed || seq !== this._progressSeq || this.bookId !== targetBook) return;
      try {
        const anchor = this.getCurrentAnchor();
        await fetch(`/api/books/${encodeURIComponent(targetBook)}/progress`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pageIndex: targetPage,
            mode: targetMode,
            spineHref: anchor.spineHref || '',
          }),
        });
      } catch {
        // ignore offline
      }
    }, 500);
  }

  // --- Text Data v2 + v1 Fallback Normalization ---
  _normalizeTextData(raw, pageMeta) {
    if (!raw) return null;
    const W = Array.isArray(raw.size) && raw.size.length === 2 ? raw.size[0] : (pageMeta?.widthPx || this.width);
    const H = Array.isArray(raw.size) && raw.size.length === 2 ? raw.size[1] : (pageMeta?.heightPx || this.height);
    const dir = raw.dir || pageMeta?.dir || 'ltr';
    const figures = raw.figures || [];
    const words = [];

    if (Array.isArray(raw.words) && raw.words.length > 0) {
      if (typeof raw.words[0] === 'object' && !Array.isArray(raw.words[0])) {
        // v2 format
        for (const w of raw.words) {
          const text = String(w.t ?? '');
          const r = Array.isArray(w.r) ? w.r : [0, 0, 0, 0];
          let clusters = [];
          if (Array.isArray(w.clusters) && w.clusters.length > 0) {
            clusters = w.clusters.map((c) => [Number(c[0] || 0), Number(c[1] || r[0]), Number(c[2] || 0)]);
          } else {
            const gs = splitGraphemes(text, w.lang);
            const step = gs.length ? r[2] / gs.length : 0;
            clusters = gs.map((g, i) => [g.offset, r[0] + i * step, step]);
          }
          words.push({
            t: text,
            u16: Array.isArray(w.u16) ? w.u16 : [0, text.length],
            r,
            lang: w.lang || '',
            sp: w.sp === 0 ? 0 : 1,
            wm: w.wm || 'horizontal-tb',
            clusters,
          });
        }
      } else {
        // v1 tuple fallback: [x, y, bw, bh, str, u16Start, u16End, nodeId]
        const isNorm = raw.coordSpace === 'normalized-0-1' || raw.words.every((t) => t[0] <= 1.01 && t[1] <= 1.01);
        for (let i = 0; i < raw.words.length; i++) {
          const tup = raw.words[i];
          const x = isNorm ? tup[0] * W : tup[0];
          const y = isNorm ? tup[1] * H : tup[1];
          const bw = isNorm ? tup[2] * W : tup[2];
          const bh = isNorm ? tup[3] * H : tup[3];
          const str = String(tup[4] ?? '');
          const gs = splitGraphemes(str, '');
          const step = gs.length ? bw / gs.length : 0;
          const clusters = gs.map((g, gi) => [g.offset, x + gi * step, step]);
          words.push({
            t: str,
            u16: [Number(tup[5] || 0), Number(tup[6] || str.length)],
            r: [x, y, bw, bh],
            lang: '',
            sp: 1,
            clusters,
          });
        }
      }
    }

    let lines = [];
    if (Array.isArray(raw.lines) && raw.lines.length > 0) {
      lines = raw.lines;
    } else if (words.length > 0) {
      // Synthesize visual lines (half-open [start, endExclusive]) matching text.json v2
      let start = 0;
      let lastCy = words[0].r[1] + words[0].r[3] / 2;
      let lastH = Math.max(8, words[0].r[3]);
      for (let i = 1; i < words.length; i++) {
        const cy = words[i].r[1] + words[i].r[3] / 2;
        if (Math.abs(cy - lastCy) > lastH * 0.65) {
          lines.push({ id: lines.length, dir, words: [start, i] });
          start = i;
          lastCy = cy;
          lastH = Math.max(8, words[i].r[3]);
        }
      }
      lines.push({ id: lines.length, dir, words: [start, words.length] });
    }

    return { size: [W, H], dir, words, lines, figures };
  }

  async _fetchTextData(pageIndex) {
    if (this.textCache.has(pageIndex)) {
      this.textLru = [pageIndex, ...this.textLru.filter((i) => i !== pageIndex)];
      return this.textCache.get(pageIndex);
    }
    const pm = this.manifest?.pages?.[pageIndex];
    if (!pm?.textUrl) return null;
    try {
      const r = await this._fetchWithRefresh(pm.textUrl, undefined, pageIndex, 'textUrl');
      if (!r.ok) return null;
      const raw = await r.json();
      const norm = this._normalizeTextData(raw, pm);
      this.textCache.set(pageIndex, norm);
      this.textLru = [pageIndex, ...this.textLru.filter((i) => i !== pageIndex)];
      while (this.textLru.length > MAX_TEXT_LRU) {
        const ev = this.textLru.pop();
        if (ev !== this.currentPage) this.textCache.delete(ev);
      }
      return norm;
    } catch {
      return null;
    }
  }

  async _fetchFormData(pageIndex) {
    if (this.formCache.has(pageIndex)) {
      this.formLru = [pageIndex, ...this.formLru.filter((i) => i !== pageIndex)];
      return this.formCache.get(pageIndex);
    }
    const pm = this.manifest?.pages?.[pageIndex];
    if (!pm?.formsUrl) return null;
    try {
      const r = await this._fetchWithRefresh(pm.formsUrl, undefined, pageIndex, 'formsUrl');
      if (!r.ok) return null;
      const data = await r.json();
      this.formCache.set(pageIndex, data);
      this.formLru = [pageIndex, ...this.formLru.filter((i) => i !== pageIndex)];
      while (this.formLru.length > MAX_FORM_LRU) {
        const ev = this.formLru.pop();
        if (ev !== this.currentPage) this.formCache.delete(ev);
      }
      return data;
    } catch {
      return null;
    }
  }

  // --- Cluster Hit-Testing & Selection ---
  _hitTestCluster(x, y, td) {
    if (!td || !td.words.length) return null;
    // Direct word hit first
    for (let wi = 0; wi < td.words.length; wi++) {
      const w = td.words[wi];
      const [rx, ry, rw, rh] = w.r;
      if (x >= rx - 3 && x <= rx + rw + 3 && y >= ry - 3 && y <= ry + rh + 3) {
        const ci = this._nearestClusterInWord(x, y, w);
        return { wi, ci };
      }
    }
    // Nearest word fallback (axis-aware for vertical-rl / vertical-lr columns)
    let bestWi = 0;
    let bestDist = Infinity;
    for (let wi = 0; wi < td.words.length; wi++) {
      const w = td.words[wi];
      const [rx, ry, rw, rh] = w.r;
      const cx = clamp(x, rx, rx + rw);
      const cy = clamp(y, ry, ry + rh);
      const isVert = w.wm && w.wm.startsWith('vertical');
      const d = isVert
        ? Math.hypot((x - cx) * 2.2, y - cy)
        : Math.hypot(x - cx, (y - cy) * 2.2);
      if (d < bestDist) {
        bestDist = d;
        bestWi = wi;
      }
    }
    return { wi: bestWi, ci: this._nearestClusterInWord(x, y, td.words[bestWi]) };
  }

  _nearestClusterInWord(x, y, word) {
    const cs = word.clusters || [];
    if (!cs.length) return 0;
    const isVert = word.wm && word.wm.startsWith('vertical');
    if (isVert) {
      const [, ry, , rh] = word.r || [0, 0, 0, 0];
      const frac = clamp((y - ry) / Math.max(1, rh), 0, 1);
      return Math.round(frac * cs.length);
    }
    const isRtl = word.dir === 'rtl';
    const [rx, , rw] = word.r || [0, 0, 0, 0];
    if (isRtl) {
      if (x >= rx + rw) return 0;
      if (x <= rx) return cs.length;
      let best = 0;
      let bestD = Infinity;
      for (let i = 0; i <= cs.length; i++) {
        const edgeX = i < cs.length ? (cs[i][1] + cs[i][2]) : cs[cs.length - 1][1];
        const d = Math.abs(x - edgeX);
        if (d < bestD) { bestD = d; best = i; }
      }
      return best;
    }
    // LTR: snap cleanly to nearest inter-cluster boundary (works identically forward & backward!)
    if (x <= rx) return 0;
    if (x >= rx + rw) return cs.length;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i <= cs.length; i++) {
      const edgeX = i < cs.length ? cs[i][1] : (cs[cs.length - 1][1] + cs[cs.length - 1][2]);
      const d = Math.abs(x - edgeX);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  _orderedSelection() {
    if (!this.selection) return null;
    const { anchor, focus, pageIndex } = this.selection;
    if (anchor.wi < focus.wi || (anchor.wi === focus.wi && anchor.ci <= focus.ci)) {
      return { pageIndex, start: anchor, end: focus };
    }
    return { pageIndex, start: focus, end: anchor };
  }

  _extendSelectionByCluster(dir) {
    if (!this.selection) return;
    const td = this.textCache.get(this.selection.pageIndex);
    if (!td || !td.words.length) return;
    let { wi, ci } = this.selection.focus;
    if (dir > 0) {
      const maxCi = td.words[wi].clusters.length;
      if (ci < maxCi) ci++;
      else if (wi + 1 < td.words.length) { wi++; ci = Math.min(1, td.words[wi].clusters.length); }
    } else {
      if (ci > 0) ci--;
      else if (wi > 0) { wi--; ci = Math.max(0, td.words[wi].clusters.length - 1); }
    }
    this.selection.focus = { wi, ci };
    this._syncSelectionText();
    this._refreshVisibleSelections();
    this._emitChange();
  }

  _collectSandwichedBidiWords(td, ord) {
    // Generalized fix for mixed LTR+RTL lines (e.g. Hindi + Arabic + '|', English + Hebrew)
    // where extractors emit separate bidi runs in lines[] out of visual x order.
    const extra = new Set();
    if (!td?.words?.length || !ord) return extra;
    const baselines = [];
    for (let wi = ord.start.wi; wi <= ord.end.wi; wi++) {
      const w = td.words[wi];
      if (!w?.r) continue;
      const [x, y, ww, h] = w.r;
      const cy = y + h * 0.5;
      let b = baselines.find((g) => Math.abs(cy - (g.minY + g.maxY) * 0.5) <= Math.min(h, g.maxY - g.minY) * 0.35);
      if (!b) {
        b = { minY: y, maxY: y + h, minX: x, maxX: x + ww };
        baselines.push(b);
      } else {
        b.minY = Math.min(b.minY, y);
        b.maxY = Math.max(b.maxY, y + h);
        b.minX = Math.min(b.minX, x);
        b.maxX = Math.max(b.maxX, x + ww);
      }
    }
    if (!baselines.length) return extra;
    for (let wi = 0; wi < td.words.length; wi++) {
      if (wi >= ord.start.wi && wi <= ord.end.wi) continue;
      const w = td.words[wi];
      if (!w?.r) continue;
      const [x, y, ww, h] = w.r;
      const cx = x + ww * 0.5;
      const cy = y + h * 0.5;
      const hit = baselines.some((b) => {
        const bH = b.maxY - b.minY;
        const bCy = (b.minY + b.maxY) * 0.5;
        return Math.abs(cy - bCy) <= Math.min(h, bH) * 0.35 && cx >= b.minX && cx <= b.maxX;
      });
      if (hit) extra.add(wi);
    }
    return extra;
  }

  _syncSelectionText() {
    const ord = this._orderedSelection();
    if (!ord) {
      this.selectedText = '';
      return;
    }
    const td = this.textCache.get(ord.pageIndex);
    if (!td) {
      this.selectedText = '';
      return;
    }
    const extraBidi = this._collectSandwichedBidiWords(td, ord);
    const wordList = [];
    for (let wi = ord.start.wi; wi <= ord.end.wi; wi++) wordList.push(wi);
    for (const wi of extraBidi) wordList.push(wi);
    if (extraBidi.size) {
      const lineDirOf = (wi) => {
        const ln = td.lines?.find((l) => wi >= l.words[0] && wi < l.words[1]);
        return ln?.dir || '';
      };
      wordList.sort((a, b) => {
        const ra = td.words[a]?.r;
        const rb = td.words[b]?.r;
        if (!ra || !rb) return a - b;
        const cya = ra[1] + ra[3] * 0.5;
        const cyb = rb[1] + rb[3] * 0.5;
        if (Math.abs(cya - cyb) <= Math.min(ra[3], rb[3]) * 0.35) {
          // Within the same RTL run, preserve native right-to-left logical reading order
          if (lineDirOf(a) === 'rtl' && lineDirOf(b) === 'rtl') return rb[0] - ra[0];
          return ra[0] - rb[0];
        }
        return a - b;
      });
    }
    const parts = [];
    let lastDupKey = '';
    for (let idx = 0; idx < wordList.length; idx++) {
      const wi = wordList[idx];
      const w = td.words[wi];
      if (!w) continue;
      const cs = w.clusters || [];
      const isExtra = extraBidi.has(wi);
      const cStart = !isExtra && wi === ord.start.wi ? ord.start.ci : 0;
      const cEnd = !isExtra && wi === ord.end.wi ? ord.end.ci : cs.length;
      if (cStart >= cEnd) continue;
      const u0 = cs[cStart] ? cs[cStart][0] : 0;
      const u1 = cs[cEnd] ? cs[cEnd][0] : w.t.length;
      // Defensive dedupe: if an older artifact split one kerned/small-caps word into multiple
      // entries with the exact same (t, u16) range, keep it once (and still respect trailing space).
      const dupKey = `${w.t}|${w.u16?.[0] ?? 0}|${w.u16?.[1] ?? 0}`;
      const prevWi = idx > 0 ? wordList[idx - 1] : -1;
      const isWholeWordDup = dupKey === lastDupKey && cStart === 0 && w.r && prevWi >= 0
        && Math.abs((td.words[prevWi]?.r?.[1] ?? -999) - w.r[1]) <= Math.max(4, w.r[3] * 0.5);
      if (isWholeWordDup) {
        if (idx < wordList.length - 1 && w.sp === 1 && parts[parts.length - 1] !== ' ') parts.push(' ');
        continue;
      }
      lastDupKey = dupKey;
      const slice = w.t.slice(u0, u1);
      if (slice) {
        parts.push(slice);
        if (idx < wordList.length - 1) {
          const nextWi = wordList[idx + 1];
          const nextW = td.words[nextWi];
          if (w.sp === 1 || extraBidi.size) {
            if (nextW && !/^[,.;:!?)]$/.test(nextW.t)) parts.push(' ');
          } else {
            const isCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(slice.slice(-1));
            const curLine = td.lines?.length ? td.lines.findIndex((ln) => wi >= ln.words[0] && wi < ln.words[1]) : -1;
            const nxtLine = nextW && td.lines?.length ? td.lines.findIndex((ln) => nextWi >= ln.words[0] && nextWi < ln.words[1]) : -1;
            if (!isCjk && nextW && curLine >= 0 && nxtLine >= 0 && curLine !== nxtLine && !/[-‐‑–—]$/.test(slice)) {
              parts.push(' ');
            }
          }
        }
      }
    }
    this.selectedText = parts.join('');
  }

  _getSelectionRectsPage(pageIndex) {
    const ord = this._orderedSelection();
    if (!ord || ord.pageIndex !== pageIndex) return [];
    const td = this.textCache.get(pageIndex);
    if (!td) return [];

    // Collect raw word/cluster rects tagged with their visual line index
    const extraBidi = this._collectSandwichedBidiWords(td, ord);
    const allWis = [];
    for (let wi = ord.start.wi; wi <= ord.end.wi; wi++) allWis.push(wi);
    for (const wi of extraBidi) allWis.push(wi);

    const raw = [];
    for (const wi of allWis) {
      const w = td.words[wi];
      if (!w) continue;
      const cs = w.clusters || [];
      const isExtra = extraBidi.has(wi);
      const cStart = !isExtra && wi === ord.start.wi ? ord.start.ci : 0;
      const cEnd = !isExtra && wi === ord.end.wi ? ord.end.ci : cs.length;
      if (cStart >= cEnd) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      for (let ci = cStart; ci < cEnd; ci++) {
        const c = cs[ci];
        if (!c) continue;
        minX = Math.min(minX, c[1]);
        maxX = Math.max(maxX, c[1] + Math.max(0.5, c[2]));
      }
      if (!Number.isFinite(minX)) {
        minX = w.r[0];
        maxX = w.r[0] + w.r[2];
      }
      const lineIdx = td.lines?.length
        ? td.lines.findIndex((ln) => wi >= ln.words[0] && wi < ln.words[1])
        : -1;
      raw.push([minX, w.r[1], Math.max(1, maxX - minX), Math.max(2, w.r[3]), lineIdx]);
    }
    if (!raw.length) return [];

    // Merge words on the same visual line into ONE continuous, seam-free bar (like native browser selection)
    const groups = [];
    for (const seg of raw) {
      const [x, y, w, h, lineIdx] = seg;
      const cy = y + h * 0.5;
      let g = groups.find((grp) => {
        if (lineIdx >= 0 && grp.lineIdx === lineIdx) return true;
        const gH = grp.maxY - grp.minY;
        const gCy = grp.minY + gH * 0.5;
        // Same-baseline merge even when bidi runs (e.g. LTR Devanagari + RTL Arabic + '|') split lines[]
        if (Math.abs(cy - gCy) <= Math.min(h, gH) * 0.35) return true;
        if (lineIdx >= 0 && grp.lineIdx >= 0) return false;
        return Math.abs(cy - gCy) <= Math.max(h, gH) * 0.55;
      });
      if (!g) {
        g = { lineIdx, minY: y, maxY: y + h, segs: [] };
        groups.push(g);
      } else {
        g.minY = Math.min(g.minY, y);
        g.maxY = Math.max(g.maxY, y + h);
      }
      g.segs.push([x, x + w]);
    }

    const merged = [];
    for (const g of groups) {
      const lineH = Math.max(2, g.maxY - g.minY);
      const maxGap = Math.max(36, lineH * 3.2); // bridge word spaces; split only across huge column gutters
      g.segs.sort((a, b) => a[0] - b[0]);
      let [curL, curR] = g.segs[0];
      for (let i = 1; i < g.segs.length; i++) {
        const [nl, nr] = g.segs[i];
        if (nl - curR <= maxGap) {
          curR = Math.max(curR, nr);
        } else {
          const pad = Math.min(1.5, lineH * 0.08);
          merged.push([curL, Math.max(0, g.minY - pad), Math.max(1, curR - curL), lineH + pad * 2]);
          curL = nl;
          curR = nr;
        }
      }
      const pad = Math.min(1.5, lineH * 0.08);
      merged.push([curL, Math.max(0, g.minY - pad), Math.max(1, curR - curL), lineH + pad * 2]);
    }

    // Snap vertically adjacent line bars in the same column to their midpoint:
    // removes both double-alpha overlaps AND tiny 1px white leading hairlines (like native browser selection)
    merged.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    for (let i = 1; i < merged.length; i++) {
      const prev = merged[i - 1];
      const cur = merged[i];
      const hOverlap = Math.min(prev[0] + prev[2], cur[0] + cur[2]) - Math.max(prev[0], cur[0]);
      if (hOverlap <= 0) continue;
      const gap = cur[1] - (prev[1] + prev[3]);
      const avgH = (prev[3] + cur[3]) * 0.5;
      if (gap < 0 || gap <= avgH * 0.45) {
        const mid = (prev[1] + prev[3] + cur[1]) * 0.5;
        prev[3] = Math.max(1, mid - prev[1]);
        const curBottom = cur[1] + cur[3];
        cur[1] = mid;
        cur[3] = Math.max(1, curBottom - mid);
      }
    }
    return merged;
  }

  _renderSelectionOnLayer(selLayer, pageIndex) {
    if (!selLayer) return;
    selLayer.innerHTML = '';
    const rects = this._getSelectionRectsPage(pageIndex);
    if (!rects.length) return;
    const { width: W, height: H } = this._getPageSize(pageIndex);
    const frag = document.createDocumentFragment();
    for (const [x, y, w, h] of rects) {
      const d = document.createElement('div');
      d.className = 'exact-sel-rect';
      d.style.left = `${(x / W) * 100}%`;
      d.style.top = `${(y / H) * 100}%`;
      d.style.width = `${(w / W) * 100}%`;
      d.style.height = `${(h / H) * 100}%`;
      frag.appendChild(d);
    }
    selLayer.appendChild(frag);
  }

  _refreshVisibleSelections() {
    if (this.paginated) {
      this._renderSelectionOnLayer(this.selLayer, this.currentPage);
    } else {
      for (const [idx, slot] of this._scrollSlots.entries()) {
        if (slot.loaded && slot.els) this._renderSelectionOnLayer(slot.els.selLayer, idx);
      }
    }
  }

  _renderSrLayer(srLayer, td) {
    if (!srLayer) return;
    srLayer.innerHTML = '';
    if (!td) return;
    srLayer.dir = td.dir || 'ltr';
    const p = document.createElement('p');
    const txt = [];
    for (let i = 0; i < td.words.length; i++) {
      txt.push(td.words[i].t);
      if (i < td.words.length - 1 && td.words[i].sp === 1) txt.push(' ');
    }
    p.textContent = txt.join('');
    srLayer.appendChild(p);
    for (const fig of td.figures || []) {
      if (!fig.alt) continue;
      const sp = document.createElement('span');
      sp.setAttribute('role', 'img');
      sp.setAttribute('aria-label', fig.alt);
      sp.textContent = fig.alt;
      srLayer.appendChild(sp);
    }
  }

  // --- Highlights (User + Search + TTS) ---
  _renderHighlightsOnLayer(hlLayer, pageIndex) {
    if (!hlLayer) return;
    hlLayer.innerHTML = '';
    const { width: W, height: H } = this._getPageSize(pageIndex);
    const frag = document.createDocumentFragment();

    // Persistent user highlights
    for (const hl of this.highlightsByPage.get(pageIndex) || []) {
      const bg = HIGHLIGHT_COLORS[hl.color] || HIGHLIGHT_COLORS.yellow;
      for (const r of hl.rectsNorm || []) {
        const [x, y, w, h] = rectNormToPage(r, W, H);
        const d = document.createElement('div');
        d.className = 'exact-user-hl';
        d.style.left = `${(x / W) * 100}%`;
        d.style.top = `${(y / H) * 100}%`;
        d.style.width = `${(w / W) * 100}%`;
        d.style.height = `${(h / H) * 100}%`;
        d.style.background = bg;
        frag.appendChild(d);
      }
    }

    // Search match highlights
    for (let i = 0; i < this.searchMatches.length; i++) {
      const m = this.searchMatches[i];
      if (m.pageIndex !== pageIndex) continue;
      const isActive = i === this.searchIndex;
      for (const r of m.rects || []) {
        const [x, y, w, h] = rectNormToPage(r, W, H);
        const d = document.createElement('div');
        d.className = `exact-hl-rect${isActive ? ' active' : ''}`;
        d.style.left = `${(x / W) * 100}%`;
        d.style.top = `${(y / H) * 100}%`;
        d.style.width = `${(Math.max(2, w) / W) * 100}%`;
        d.style.height = `${(Math.max(2, h) / H) * 100}%`;
        frag.appendChild(d);
      }
    }

    // TTS active word highlight
    if (this.ttsPlaying && pageIndex === this.currentPage && this.ttsWordIndex >= 0) {
      const td = this.textCache.get(pageIndex);
      const w = td?.words?.[this.ttsWordIndex];
      if (w) {
        const d = document.createElement('div');
        d.className = 'exact-tts-rect';
        d.style.left = `${((w.r[0] - 1) / W) * 100}%`;
        d.style.top = `${((w.r[1] - 1) / H) * 100}%`;
        d.style.width = `${(Math.max(4, w.r[2] + 2) / W) * 100}%`;
        d.style.height = `${(Math.max(4, w.r[3] + 2) / H) * 100}%`;
        frag.appendChild(d);
      }
    }

    hlLayer.appendChild(frag);
  }

  _refreshVisibleHighlights() {
    if (this.paginated) {
      this._renderHighlightsOnLayer(this.hlLayer, this.currentPage);
    } else {
      for (const [idx, slot] of this._scrollSlots.entries()) {
        if (slot.loaded && slot.els) this._renderHighlightsOnLayer(slot.els.hlLayer, idx);
      }
    }
  }

  // --- Ink (Page Units via perfect-freehand) & Shapes (SVG viewBox="0 0 W H") ---
  _renderInkOnSvg(inkSvg, pageIndex, isLiveOverlay = true) {
    if (!inkSvg) return;
    const { width: W, height: H } = this._getPageSize(pageIndex);
    inkSvg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    inkSvg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    while (inkSvg.firstChild) inkSvg.removeChild(inkSvg.firstChild);
    if (isLiveOverlay) {
      this.activeShapeEl = null;
      this.activeStrokeEl = null;
    }

    // Shapes first
    for (const sh of this.shapesByPage.get(pageIndex) || []) {
      const x0 = sh.x0 * W;
      const y0 = sh.y0 * H;
      const x1 = sh.x1 * W;
      const y1 = sh.y1 * H;
      const sw = Math.max(1.5, (sh.widthNorm || 0.004) * W);
      let el = null;
      if (sh.kind === 'underline') {
        el = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        el.setAttribute('x1', String(x0));
        el.setAttribute('y1', String(y0));
        el.setAttribute('x2', String(x1));
        el.setAttribute('y2', String(y1));
        el.setAttribute('stroke', sh.color || '#e11d48');
        el.setAttribute('stroke-width', String(sw * 1.2));
        el.setAttribute('stroke-linecap', 'round');
      } else if (sh.kind === 'rect') {
        el = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        el.setAttribute('x', String(Math.min(x0, x1)));
        el.setAttribute('y', String(Math.min(y0, y1)));
        el.setAttribute('width', String(Math.abs(x1 - x0)));
        el.setAttribute('height', String(Math.abs(y1 - y0)));
        el.setAttribute('fill', 'none');
        el.setAttribute('stroke', sh.color || '#2563eb');
        el.setAttribute('stroke-width', String(sw));
      } else if (sh.kind === 'ellipse') {
        el = document.createElementNS('http://www.w3.org/2000/svg', 'ellipse');
        el.setAttribute('cx', String((x0 + x1) / 2));
        el.setAttribute('cy', String((y0 + y1) / 2));
        el.setAttribute('rx', String(Math.abs(x1 - x0) / 2));
        el.setAttribute('ry', String(Math.abs(y1 - y0) / 2));
        el.setAttribute('fill', 'none');
        el.setAttribute('stroke', sh.color || '#2563eb');
        el.setAttribute('stroke-width', String(sw));
      }
      if (el) {
        if (isLiveOverlay && sh === this.activeShape) this.activeShapeEl = el;
        inkSvg.appendChild(el);
      }
    }

    // Freehand ink computed ONCE in PAGE UNITS (W×H) & cached for instant O(1) zoom redraws!
    for (const s of this.strokesByPage.get(pageIndex) || []) {
      if (!s.pts || !s.pts.length) continue;
      let d = s._cachedD;
      if (!d || s._cachedW !== W || s._cachedH !== H) {
        d = computeInkPathD(s, W, H);
        if (s !== this.activeStroke) {
          s._cachedD = d;
          s._cachedW = W;
          s._cachedH = H;
        }
      }
      const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      pathEl.setAttribute('d', d);
      pathEl.setAttribute('fill', s.color || '#1d4ed8');
      pathEl.setAttribute('fill-opacity', '0.88');
      if (isLiveOverlay && s === this.activeStroke) this.activeStrokeEl = pathEl;
      inkSvg.appendChild(pathEl);
    }
  }

  _renderInkOnPage(pageIndex) {
    if (this.paginated) {
      if (pageIndex === this.currentPage) this._renderInkOnSvg(this.inkSvg, pageIndex);
    } else {
      const slot = this._scrollSlots.get(pageIndex);
      if (slot?.loaded && slot.els) this._renderInkOnSvg(slot.els.inkSvg, pageIndex);
    }
  }

  _snapshotPage(pageIndex) {
    return {
      strokes: JSON.parse(JSON.stringify(this.strokesByPage.get(pageIndex) || [])),
      shapes: JSON.parse(JSON.stringify(this.shapesByPage.get(pageIndex) || [])),
      highlights: JSON.parse(JSON.stringify(this.highlightsByPage.get(pageIndex) || [])),
    };
  }

  _pushUndo(pageIndex) {
    const stack = this.undoStacks.get(pageIndex) || [];
    stack.push(this._snapshotPage(pageIndex));
    if (stack.length > 40) stack.shift();
    this.undoStacks.set(pageIndex, stack);
    this.redoStacks.set(pageIndex, []);
  }

  undo() {
    const pi = this.currentPage;
    const stack = this.undoStacks.get(pi) || [];
    if (!stack.length) return;
    const redo = this.redoStacks.get(pi) || [];
    redo.push(this._snapshotPage(pi));
    this.redoStacks.set(pi, redo);
    const snap = stack.pop();
    this.strokesByPage.set(pi, snap.strokes);
    this.shapesByPage.set(pi, snap.shapes);
    this.highlightsByPage.set(pi, snap.highlights);
    this._renderInkOnPage(pi);
    this._refreshVisibleHighlights();
    this._refreshThumbOverlay(pi);
    this._persistAnnotationsLocal();
    this._emitChange();
  }

  redo() {
    const pi = this.currentPage;
    const redo = this.redoStacks.get(pi) || [];
    if (!redo.length) return;
    const undo = this.undoStacks.get(pi) || [];
    undo.push(this._snapshotPage(pi));
    this.undoStacks.set(pi, undo);
    const snap = redo.pop();
    this.strokesByPage.set(pi, snap.strokes);
    this.shapesByPage.set(pi, snap.shapes);
    this.highlightsByPage.set(pi, snap.highlights);
    this._renderInkOnPage(pi);
    this._refreshVisibleHighlights();
    this._refreshThumbOverlay(pi);
    this._persistAnnotationsLocal();
    this._emitChange();
  }

  clearPageMarks() {
    const pi = this.currentPage;
    const hasMarks = (this.strokesByPage.get(pi)?.length || 0) + (this.shapesByPage.get(pi)?.length || 0) > 0;
    if (!hasMarks) return;
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      if (!window.confirm('Clear all ink strokes and shapes on this page?')) return;
    }
    this._pushUndo(pi);
    const removedIds = [
      ...(this.strokesByPage.get(pi) || []).map((s) => s.id),
      ...(this.shapesByPage.get(pi) || []).map((s) => s.id),
    ];
    this.strokesByPage.delete(pi);
    this.shapesByPage.delete(pi);
    this._renderInkOnPage(pi);
    this._refreshThumbOverlay(pi);
    this._persistAnnotationsLocal();
    for (const id of removedIds) {
      if (id) this._deleteAnnotationServer(id);
    }
    this._emitChange();
  }

  _eraseAt(pi, px, py, W, H) {
    const tol = 12;
    const strokes = this.strokesByPage.get(pi) || [];
    for (let i = strokes.length - 1; i >= 0; i--) {
      const pts = strokes[i].pts || [];
      let hit = false;
      if (_rustWasmMod && typeof _rustWasmMod.mode2_hit_test_stroke_eraser === 'function' && pts.length) {
        const uv = new Float64Array(pts.length * 2);
        for (let j = 0; j < pts.length; j++) {
          uv[j * 2] = pts[j][0];
          uv[j * 2 + 1] = pts[j][1];
        }
        hit = _rustWasmMod.mode2_hit_test_stroke_eraser(px, py, tol, uv, W, H);
      } else {
        for (let j = 0; j < pts.length; j++) {
          const x0 = pts[j][0] * W;
          const y0 = pts[j][1] * H;
          if (Math.hypot(px - x0, py - y0) <= tol) { hit = true; break; }
          if (j + 1 < pts.length) {
            const x1 = pts[j + 1][0] * W;
            const y1 = pts[j + 1][1] * H;
            if (distPointToSeg(px, py, x0, y0, x1, y1) <= tol) { hit = true; break; }
          }
        }
      }
      if (hit) {
        this._pushUndo(pi);
        const [removed] = strokes.splice(i, 1);
        this.strokesByPage.set(pi, strokes);
        this._renderInkOnPage(pi);
        this._persistAnnotationsLocal();
        if (removed?.id) this._deleteAnnotationServer(removed.id);
        this._emitChange();
        return true;
      }
    }

    const shapes = this.shapesByPage.get(pi) || [];
    for (let i = shapes.length - 1; i >= 0; i--) {
      const sh = shapes[i];
      let hit = false;
      if (_rustWasmMod && typeof _rustWasmMod.mode2_hit_test_shape_eraser === 'function') {
        hit = _rustWasmMod.mode2_hit_test_shape_eraser(px, py, tol, sh.kind, sh.x0, sh.y0, sh.x1, sh.y1, W, H);
      } else {
        const x0 = sh.x0 * W;
        const y0 = sh.y0 * H;
        const x1 = sh.x1 * W;
        const y1 = sh.y1 * H;
        if (sh.kind === 'underline') {
          hit = distPointToSeg(px, py, x0, y0, x1, y1) <= tol;
        } else {
          const minX = Math.min(x0, x1);
          const maxX = Math.max(x0, x1);
          const minY = Math.min(y0, y1);
          const maxY = Math.max(y0, y1);
          hit = px >= minX - tol && px <= maxX + tol && py >= minY - tol && py <= maxY + tol &&
            (Math.abs(px - minX) <= tol || Math.abs(px - maxX) <= tol || Math.abs(py - minY) <= tol || Math.abs(py - maxY) <= tol);
        }
      }
      if (hit) {
        this._pushUndo(pi);
        const [removed] = shapes.splice(i, 1);
        this.shapesByPage.set(pi, shapes);
        this._renderInkOnPage(pi);
        this._persistAnnotationsLocal();
        if (removed?.id) this._deleteAnnotationServer(removed.id);
        this._emitChange();
        return true;
      }
    }
    return false;
  }

  _commitHighlightFromSelection() {
    if (!this.selection) return;
    const pi = this.selection.pageIndex;
    const quote = this.getSelectedText().trim();
    const rectsPx = this._getSelectionRectsPage(pi);
    if (!quote || !rectsPx.length) return;
    const { width: W, height: H } = this._getPageSize(pi);
    const rectsNorm = rectsPx.map(([x, y, w, h]) => [
      +(x / W).toFixed(5),
      +(y / H).toFixed(5),
      +(w / W).toFixed(5),
      +(h / H).toFixed(5),
    ]);
    this._pushUndo(pi);
    const hl = { id: uid('hl'), color: this.highlightColor, rectsNorm, quote };
    const list = this.highlightsByPage.get(pi) || [];
    list.push(hl);
    this.highlightsByPage.set(pi, list);
    this.annotations.push({
      id: hl.id,
      kind: 'highlight',
      anchor: { pageIndex: pi, quote },
      payload: { color: hl.color, rectsNorm },
      rev: 1,
      deleted: false,
    });
    this._persistAnnotationsLocal();
    this._saveAnnotationServer('highlight', pi, { quote }, { color: hl.color, rectsNorm }, hl.id);
    this._refreshVisibleHighlights();
    this._refreshThumbOverlay(pi);
    this.clearSelection();
    this._showToast(`Highlighted (${hl.color})`);
  }

  // --- Annotations Persistence (Server + localStorage fallback) ---
  _storageKey() {
    return `mode2-ann:${this.bookId || 'default'}`;
  }

  _persistAnnotationsLocal() {
    try {
      const obj = { strokes: {}, shapes: {}, highlights: {}, notes: [], bookmarks: [] };
      for (const [pg, s] of this.strokesByPage.entries()) {
        obj.strokes[pg] = s.map(serializeStroke);
      }
      for (const [pg, s] of this.shapesByPage.entries()) obj.shapes[pg] = s;
      for (const [pg, h] of this.highlightsByPage.entries()) obj.highlights[pg] = h;
      obj.notes = this.annotations.filter((a) => !a.deleted && a.kind === 'note');
      obj.bookmarks = this.annotations.filter((a) => !a.deleted && a.kind === 'bookmark');
      localStorage.setItem(this._storageKey(), JSON.stringify(obj));
    } catch {
      // ignore storage errors
    }
  }

  _hydrateAnnotationsFromRecords(records) {
    this.strokesByPage.clear();
    this.shapesByPage.clear();
    this.highlightsByPage.clear();
    this.annotations = (records || []).filter((a) => a && !a.deleted);
    for (const a of this.annotations) {
      const pi = Number(a.anchor?.pageIndex ?? a.payload?.pageIndex ?? 0);
      if (a.kind === 'ink' && a.payload?.pts) {
        const list = this.strokesByPage.get(pi) || [];
        list.push({ id: a.id, ...a.payload });
        this.strokesByPage.set(pi, list);
      } else if (a.kind === 'shape' && a.payload?.kind) {
        const list = this.shapesByPage.get(pi) || [];
        list.push({ id: a.id, ...a.payload });
        this.shapesByPage.set(pi, list);
      } else if (a.kind === 'highlight' && a.payload?.rectsNorm) {
        const list = this.highlightsByPage.get(pi) || [];
        list.push({ id: a.id, color: a.payload.color || 'yellow', rectsNorm: a.payload.rectsNorm, quote: a.anchor?.quote || '' });
        this.highlightsByPage.set(pi, list);
      }
    }
  }

  async _loadAnnotations() {
    this.strokesByPage.clear();
    this.shapesByPage.clear();
    this.highlightsByPage.clear();
    this.annotations = [];
    if (this.bookId) {
      try {
        const r = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/annotations`);
        if (r.ok) {
          const j = await r.json();
          const list = Array.isArray(j) ? j : (j.annotations || []);
          this._hydrateAnnotationsFromRecords(list);
          this._persistAnnotationsLocal();
          return;
        }
      } catch {
        // fallback to localStorage
      }
    }
    try {
      const raw = localStorage.getItem(this._storageKey());
      if (!raw) return;
      const obj = JSON.parse(raw);
      for (const [pg, s] of Object.entries(obj.strokes || {})) this.strokesByPage.set(Number(pg), s);
      for (const [pg, s] of Object.entries(obj.shapes || {})) this.shapesByPage.set(Number(pg), s);
      for (const [pg, h] of Object.entries(obj.highlights || {})) this.highlightsByPage.set(Number(pg), h);
      this.annotations = [...(obj.notes || []), ...(obj.bookmarks || [])];
    } catch {
      // ignore
    }
  }

  async _saveAnnotationServer(kind, pageIndex, anchorExtra = {}, payload = {}, id = undefined) {
    if (!this.bookId) return null;
    try {
      const body = {
        id: id || payload.id || uid(kind),
        kind,
        anchor: { pageIndex, ...anchorExtra },
        payload,
      };
      const r = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (r.ok) return await r.json();
    } catch {
      // offline fallback kept in localStorage
    }
    return null;
  }

  async _deleteAnnotationServer(annId) {
    if (!this.bookId || !annId) return;
    try {
      await fetch(`/api/books/${encodeURIComponent(this.bookId)}/annotations/${encodeURIComponent(annId)}`, {
        method: 'DELETE',
      });
    } catch {
      // ignore offline
    }
  }

  // --- Bookmarks ---
  _isBookmarked(pageIndex = this.currentPage) {
    return this.annotations.some((a) => !a.deleted && a.kind === 'bookmark' && Number(a.anchor?.pageIndex) === pageIndex);
  }

  _updateBookmarkButton() {
    const bm = this._isBookmarked(this.currentPage);
    this.bookmarkBtn.textContent = bm ? '★' : '☆';
    this.bookmarkBtn.classList.toggle('active', bm);
  }

  async toggleBookmark() {
    const existing = this.annotations.find((a) => !a.deleted && a.kind === 'bookmark' && Number(a.anchor?.pageIndex) === this.currentPage);
    if (existing) {
      existing.deleted = true;
      this.annotations = this.annotations.filter((a) => a.id !== existing.id);
      this._deleteAnnotationServer(existing.id);
      this._showToast(`Removed bookmark on page ${this.currentPage + 1}`);
    } else {
      const rec = {
        id: uid('bm'),
        kind: 'bookmark',
        anchor: { pageIndex: this.currentPage },
        payload: { label: `Page ${this.currentPage + 1}` },
        rev: 1,
        deleted: false,
      };
      this.annotations.push(rec);
      this._saveAnnotationServer('bookmark', this.currentPage, {}, rec.payload, rec.id);
      this._showToast(`Bookmarked page ${this.currentPage + 1}`);
    }
    this._persistAnnotationsLocal();
    this._updateBookmarkButton();
  }

  // --- Search (Ctrl+F / Cmd+F) ---
  openSearch(initialQuery = '') {
    this.searchOpen = true;
    this.searchBar.classList.remove('hidden');
    if (initialQuery) this.searchInput.value = initialQuery;
    this.searchInput.focus();
    this.searchInput.select();
    if (initialQuery) this.runSearch(initialQuery);
  }

  closeSearch() {
    this.searchOpen = false;
    this.searchBar.classList.add('hidden');
    this.searchMatches = [];
    this.searchIndex = -1;
    this.searchCount.textContent = '0/0';
    this._refreshVisibleHighlights();
  }

  async runSearch(q) {
    const query = String(q ?? '').trim();
    this.searchQuery = query;
    if (!this.bookId || query.length < 2) {
      this.searchMatches = [];
      this.searchIndex = -1;
      this.searchCount.textContent = '0/0';
      this._refreshVisibleHighlights();
      return;
    }
    try {
      const csFlag = this.searchCaseSensitive ? '&caseSensitive=1' : '';
      const r = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/search?q=${encodeURIComponent(query)}${csFlag}`);
      if (!r.ok) {
        this._showToast(`Search unavailable (HTTP ${r.status})`);
        return;
      }
      const data = await r.json();
      this.searchMatches = Array.isArray(data.matches) ? data.matches : [];
      this.searchIndex = this.searchMatches.length ? 0 : -1;
      this.searchCount.textContent = this.searchMatches.length ? `1/${this.searchMatches.length}` : '0/0';
      if (this.searchIndex >= 0) this._focusSearchMatch(0);
      else this._refreshVisibleHighlights();
    } catch {
      this._showToast('Search failed (network error)');
    }
  }

  _stepSearch(delta) {
    if (!this.searchMatches.length) return;
    const n = this.searchMatches.length;
    this.searchIndex = (this.searchIndex + delta + n) % n;
    this._focusSearchMatch(this.searchIndex);
  }

  _focusSearchMatch(idx) {
    const m = this.searchMatches[idx];
    if (!m) return;
    this.searchCount.textContent = `${idx + 1}/${this.searchMatches.length}`;
    if (m.pageIndex !== this.currentPage) {
      this.goToPage(m.pageIndex);
    } else {
      this._refreshVisibleHighlights();
    }
    requestAnimationFrame(() => {
      const active = this.viewport.querySelector('.exact-hl-rect.active');
      active?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    });
  }

  // --- Workbook Interactive Form Layer ---
  async _loadResponses() {
    if (!this.bookId) return;
    try {
      const r = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/responses`);
      if (r.ok) {
        const j = await r.json();
        this.formValues = j.values || {};
        this.formGrades = j.grades?.results || j.grades || {};
      }
    } catch {
      // ignore offline
    }
  }

  _scheduleSaveResponses() {
    if (!this.bookId) return;
    clearTimeout(this._formSaveTimer);
    this._formSaveTimer = setTimeout(async () => {
      try {
        await fetch(`/api/books/${encodeURIComponent(this.bookId)}/responses`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ values: this.formValues }),
        });
      } catch {
        // ignore offline
      }
    }, 350);
  }

  async gradeForms() {
    if (!this.bookId) return;
    try {
      // Capture live DOM values for any pre-selected/pre-checked controls the user kept as default
      const liveLayer = this.paginated ? this.formLayer : this.viewport;
      for (const wrap of liveLayer?.querySelectorAll?.('.exact-form-item[data-field-id]') || []) {
        const fid = wrap.dataset.fieldId;
        if (!fid || Object.prototype.hasOwnProperty.call(this.formValues, fid)) continue;
        const sel = wrap.querySelector('select');
        const chk = wrap.querySelector('input[type="checkbox"], input[type="radio"]');
        const inp = wrap.querySelector('input:not([type="checkbox"]):not([type="radio"]), textarea');
        if (sel) this.formValues[fid] = sel.value;
        else if (chk) this.formValues[fid] = chk.checked;
        else if (inp && inp.value !== '') this.formValues[fid] = inp.value;
      }
      // Flush pending save first
      await fetch(`/api/books/${encodeURIComponent(this.bookId)}/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: this.formValues }),
      });
      const r = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/responses/grade`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: this.formValues }),
      });
      if (r.status === 404) {
        this._showToast('No answer key configured for this book.');
        return;
      }
      if (!r.ok) {
        this._showToast(`Grading failed (HTTP ${r.status})`);
        return;
      }
      const res = await r.json();
      this.formGrades = res.results || {};
      this._showToast(`Score: ${res.totalScore ?? 0} / ${res.maxScore ?? 0} (attempt ${res.attempts ?? 1})`, 4000);
      this._refreshVisibleForms();
    } catch {
      this._showToast('Could not reach grading server.');
    }
  }

  _isolateFormEvent(el) {
    el.addEventListener('keydown', (e) => {
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', ' ', 'Backspace', 'Enter', 'PageUp', 'PageDown'].includes(e.key)) {
        e.stopPropagation();
      }
    });
    el.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
    el.addEventListener('copy', (e) => e.stopPropagation());
  }

  _renderFormLayer(formLayer, formsData, pageIndex) {
    if (!formLayer) return;
    formLayer.innerHTML = '';
    const fields = formsData?.fields || formsData?.controls || [];
    const links = formsData?.links || [];
    if (!fields.length && !links.length) {
      this.gradeBtn.style.display = 'none';
      return;
    }

    if (fields.length && this.manifest?.hasAnswerKey) {
      this.gradeBtn.style.display = 'inline-block';
    } else {
      this.gradeBtn.style.display = 'none';
    }
    const { width: W, height: H } = this._getPageSize(pageIndex);
    const fW = Array.isArray(formsData.size) ? formsData.size[0] : W;
    const fH = Array.isArray(formsData.size) ? formsData.size[1] : H;
    // Ensure formLayer is always in native W×H units scaled proportionally to the rendered pageBox
    const boxRect = formLayer.parentElement ? {
      w: parseFloat(formLayer.parentElement.style.width) || (W * this.currentScale),
      h: parseFloat(formLayer.parentElement.style.height) || (H * this.currentScale),
    } : { w: W * this.currentScale, h: H * this.currentScale };
    this._syncFormLayerScale(formLayer, W, H, boxRect.w, boxRect.h);
    const frag = document.createDocumentFragment();

    // Render generalized clickable EPUB hyperlinks from forms.json (works across ALL EPUBs, with or without forms!)
    for (let li = 0; li < links.length; li++) {
      const lk = links[li];
      const href = String(lk.href || '').trim();
      if (!href || /^(javascript|vbscript|data):/i.test(href)) continue;
      const rawBox = lk.bbox || lk.r || lk.rect;
      if (!Array.isArray(rawBox) || rawBox.length !== 4) continue;
      const isNorm = rawBox.every((v) => Math.abs(v) <= 1.01);
      const x = isNorm ? rawBox[0] * W : (rawBox[0] / fW) * W;
      const y = isNorm ? rawBox[1] * H : (rawBox[1] / fH) * H;
      const w = isNorm ? rawBox[2] * W : (rawBox[2] / fW) * W;
      const h = isNorm ? rawBox[3] * H : (rawBox[3] / fH) * H;
      const a = document.createElement('a');
      a.className = 'exact-link-hit';
      a.dataset.linkHref = href;
      a.title = lk.text ? `${lk.text} (${href})` : href;
      a.setAttribute('aria-label', lk.text || href);
      a.style.left = `${(x / W) * 100}%`;
      a.style.top = `${(y / H) * 100}%`;
      a.style.width = `${(Math.max(4, w) / W) * 100}%`;
      a.style.height = `${(Math.max(8, h) / H) * 100}%`;
      // Track drag distance so dragging across link text selects cleanly instead of navigating!
      let downPt = null;
      a.addEventListener('pointerdown', (ev) => {
        downPt = { x: ev.clientX, y: ev.clientY };
      });
      if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
        a.href = href;
        if (/^https?:\/\//i.test(href)) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        a.addEventListener('click', (ev) => {
          if (downPt && Math.hypot(ev.clientX - downPt.x, ev.clientY - downPt.y) > 5) {
            ev.preventDefault();
            ev.stopPropagation();
          }
          downPt = null;
        });
      } else {
        a.href = `#${href.replace(/^#/, '')}`;
        a.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (downPt && Math.hypot(e.clientX - downPt.x, e.clientY - downPt.y) > 5) {
            downPt = null;
            return;
          }
          downPt = null;
          this._navigateInBookLink(href);
        });
      }
      frag.appendChild(a);
    }

    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      const fieldId = String(f.domId || f.id || f.name || `f-${pageIndex}-${i}`);
      this._pendingFormFields.add(fieldId);
      const rawBox = f.bbox || f.r || f.rect || [0, 0, 0.1, 0.04];
      const isNorm = rawBox.every((v) => Math.abs(v) <= 1.01);
      const x = isNorm ? rawBox[0] * W : (rawBox[0] / fW) * W;
      const y = isNorm ? rawBox[1] * H : (rawBox[1] / fH) * H;
      const w = isNorm ? rawBox[2] * W : (rawBox[2] / fW) * W;
      const h = isNorm ? rawBox[3] * H : (rawBox[3] / fH) * H;

      const wrap = document.createElement('div');
      wrap.className = 'exact-form-item';
      wrap.dataset.fieldId = fieldId;
      // Native page-unit pixel coordinates (formLayer itself scales proportionally via CSS transform!)
      wrap.style.left = `${x}px`;
      wrap.style.top = `${y}px`;
      wrap.style.width = `${Math.max(10, w)}px`;
      wrap.style.height = `${Math.max(10, h)}px`;

      const grade = this.formGrades?.[fieldId];
      const passed = typeof grade?.correct === 'boolean' ? grade.correct : grade?.ok;
      if (typeof passed === 'boolean') {
        wrap.classList.add(passed ? 'graded-pass' : 'graded-fail');
      }

      const kind = (f.kind || f.tag || 'input').toLowerCase();
      const val = Object.prototype.hasOwnProperty.call(this.formValues, fieldId)
        ? this.formValues[fieldId]
        : (f.defaultValue ?? f.value ?? '');

      if (kind === 'textarea') {
        const el = document.createElement('textarea');
        el.value = String(val ?? '');
        if (f.placeholder) el.placeholder = f.placeholder;
        if (f.label) el.setAttribute('aria-label', f.label);
        el.addEventListener('input', () => { this.formValues[fieldId] = el.value; this._scheduleSaveResponses(); });
        this._isolateFormEvent(el);
        wrap.appendChild(el);
      } else if (kind === 'select') {
        const el = document.createElement('select');
        if (f.label) el.setAttribute('aria-label', f.label);
        const groups = new Map();
        for (const optDef of f.options || []) {
          const opt = document.createElement('option');
          opt.value = String(optDef.value ?? optDef.label ?? '');
          opt.textContent = String(optDef.label ?? optDef.value ?? '');
          if (val !== '' ? opt.value === String(val) : Boolean(optDef.selected)) opt.selected = true;
          if (optDef.group) {
            if (!groups.has(optDef.group)) {
              const og = document.createElement('optgroup');
              og.label = optDef.group;
              groups.set(optDef.group, og);
              el.appendChild(og);
            }
            groups.get(optDef.group).appendChild(opt);
          } else {
            el.appendChild(opt);
          }
        }
        el.addEventListener('change', () => { this.formValues[fieldId] = el.value; this._scheduleSaveResponses(); });
        this._isolateFormEvent(el);
        wrap.appendChild(el);
      } else if (kind === 'button') {
        const el = document.createElement('button');
        el.type = 'button';
        el.textContent = f.label || f.text || 'Action';
        el.addEventListener('click', () => {
          if (/check|grade|submit/i.test(el.textContent)) this.gradeForms();
          else this._showToast(`Clicked: ${el.textContent}`);
        });
        wrap.appendChild(el);
      } else if (kind === 'richtext' || kind === 'contenteditable') {
        const el = document.createElement('div');
        el.className = 'exact-ce';
        el.contentEditable = 'plaintext-only';
        // Older Firefox (<136) and legacy WebViews reject 'plaintext-only' and leave isContentEditable false
        if (!el.isContentEditable) {
          el.contentEditable = 'true';
          el.addEventListener('paste', (ev) => {
            ev.preventDefault();
            const txt = ev.clipboardData?.getData('text/plain') || '';
            try { document.execCommand('insertText', false, txt); } catch { el.textContent += txt; }
          });
        }
        el.textContent = String(val ?? '');
        if (f.label) el.setAttribute('aria-label', f.label);
        el.addEventListener('input', () => { this.formValues[fieldId] = el.textContent; this._scheduleSaveResponses(); });
        this._isolateFormEvent(el);
        wrap.appendChild(el);
      } else if (kind === 'disclosure' || kind === 'details') {
        const el = document.createElement('details');
        if (f.open) el.open = true;
        const sm = document.createElement('summary');
        sm.textContent = f.summaryText || f.label || 'Details';
        const body = document.createElement('div');
        body.textContent = f.bodyText || '';
        el.append(sm, body);
        this._isolateFormEvent(el);
        wrap.appendChild(el);
      } else if (kind === 'canvas-pad' || kind === 'canvas') {
        const pad = document.createElement('div');
        pad.className = 'exact-pad';
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', `0 0 ${Math.max(20, w)} ${Math.max(20, h)}`);
        pad.appendChild(svg);
        const padStrokes = Array.isArray(val) ? val : [];
        const redraw = () => {
          while (svg.firstChild) svg.removeChild(svg.firstChild);
          for (const st of padStrokes) {
            if (!st.length) continue;
            const out = getStroke(st, { size: 3, thinning: 0.4, smoothing: 0.5 });
            const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            p.setAttribute('d', getSvgPathFromStroke(out));
            p.setAttribute('fill', '#0f172a');
            svg.appendChild(p);
          }
        };
        redraw();
        let active = null;
        const ptPad = (ev) => {
          const r = pad.getBoundingClientRect();
          return [
            ((ev.clientX - r.left) / Math.max(1, r.width)) * Math.max(20, w),
            ((ev.clientY - r.top) / Math.max(1, r.height)) * Math.max(20, h),
            ev.pressure || 0.5,
          ];
        };
        pad.addEventListener('pointerdown', (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          pad.setPointerCapture?.(ev.pointerId);
          active = [ptPad(ev)];
          padStrokes.push(active);
          redraw();
        });
        pad.addEventListener('pointermove', (ev) => {
          if (!active) return;
          active.push(ptPad(ev));
          redraw();
        });
        pad.addEventListener('pointerup', () => {
          if (!active) return;
          active = null;
          this.formValues[fieldId] = padStrokes;
          this._scheduleSaveResponses();
        });
        wrap.appendChild(pad);
      } else if (kind === 'media' || kind === 'audio' || kind === 'video') {
        const rawSrc = f.signedSrc || f.src || '';
        const src = safeMediaUrl(rawSrc, this.manifest?.sourceBaseUrl);
        if (!src) {
          const empty = document.createElement('div');
          empty.className = 'exact-media-empty';
          empty.style.cssText = 'width:100%;height:100%;display:flex;align-items:center;justify-content:center;padding:4px 8px;box-sizing:border-box;border:1px dashed #94a3b8;border-radius:4px;background:rgba(248,250,252,0.92);color:#475569;font:11px/1.25 system-ui,sans-serif;text-align:center;';
          empty.textContent = f.label ? `${f.label} — No media source bundled` : 'No media source bundled';
          this._isolateFormEvent(empty);
          wrap.appendChild(empty);
        } else {
          const isVideo = kind === 'video' || (f.tag || '').toLowerCase() === 'video' || /\.(mp4|m4v|webm|ogv)(\?|$)/i.test(rawSrc);
          const el = document.createElement(isVideo ? 'video' : 'audio');
          el.controls = true;
          el.preload = 'metadata';
          el.style.width = '100%';
          el.style.height = '100%';
          if (f.label) el.setAttribute('aria-label', f.label);
          el.src = src;
          if (Array.isArray(f.tracks)) {
            for (const tr of f.tracks) {
              const tSrc = safeMediaUrl(tr.signedSrc || tr.src || '', this.manifest?.sourceBaseUrl);
              if (!tSrc) continue;
              const trackEl = document.createElement('track');
              trackEl.src = tSrc;
              if (tr.kind) trackEl.kind = tr.kind;
              if (tr.srclang) trackEl.srclang = tr.srclang;
              if (tr.label) trackEl.label = tr.label;
              el.appendChild(trackEl);
            }
          }
          el.addEventListener('pointerdown', (ev) => ev.stopPropagation());
          this._isolateFormEvent(el);
          wrap.appendChild(el);
        }
      } else {
        const t = (f.type || 'text').toLowerCase();
        const el = document.createElement('input');
        el.type = t;
        if (f.label) el.setAttribute('aria-label', f.label);
        if (f.placeholder) el.placeholder = f.placeholder;
        if (f.min !== undefined) el.min = String(f.min);
        if (f.max !== undefined) el.max = String(f.max);
        if (f.step !== undefined) el.step = String(f.step);
        if (t === 'checkbox' || t === 'radio') {
          if (t === 'radio' && f.name) el.name = `${pageIndex}:${f.name}`;
          el.checked = Object.prototype.hasOwnProperty.call(this.formValues, fieldId)
            ? Boolean(this.formValues[fieldId])
            : Boolean(f.checked);
          el.addEventListener('change', () => {
            if (t === 'radio' && f.name) {
              const groupName = `${pageIndex}:${f.name}`;
              const safeName = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
                ? CSS.escape(groupName)
                : groupName.replace(/["\\]/g, '\\$&');
              for (const other of formLayer.querySelectorAll(`input[type="radio"][name="${safeName}"]`)) {
                const otherWrap = other.closest('[data-field-id]');
                if (otherWrap && otherWrap.dataset.fieldId !== fieldId) {
                  this.formValues[otherWrap.dataset.fieldId] = false;
                }
              }
            }
            this.formValues[fieldId] = el.checked;
            this._scheduleSaveResponses();
          });
        } else {
          el.value = String(val ?? '');
          el.addEventListener('input', () => { this.formValues[fieldId] = el.value; this._scheduleSaveResponses(); });
        }
        this._isolateFormEvent(el);
        wrap.appendChild(el);
      }
      frag.appendChild(wrap);
    }
    formLayer.appendChild(frag);
  }

  _resolveRelativeSpineHref(baseSpine, targetFile) {
    if (!targetFile) return baseSpine || '';
    const cleanTarget = targetFile.split('?')[0].replace(/^\/+/, '');
    if (!baseSpine) return cleanTarget;
    const parts = baseSpine.split('/');
    parts.pop();
    for (const seg of cleanTarget.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    return parts.join('/');
  }

  _pulseAnchorOnPage(secId) {
    if (!secId || !this.pageBox || !this.paginated) return;
    const pm = this.pageMap?.pages?.[this.currentPage];
    const normY = pm?.anchorY?.[secId];
    const prev = this.pageBox.querySelector('.exact-anchor-pulse');
    if (prev) prev.remove();
    if (typeof normY !== 'number' || !Number.isFinite(normY)) return;
    const pulse = document.createElement('div');
    pulse.className = 'exact-anchor-pulse';
    pulse.style.top = `${clamp(normY * 100 - 0.5, 0, 96)}%`;
    this.pageBox.appendChild(pulse);
    setTimeout(() => pulse.remove(), 1500);
    // Scroll viewport cleanly to that anchor if zoomed in
    requestAnimationFrame(() => {
      try { pulse.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' }); } catch { /* ignore */ }
    });
  }

  _navigateInBookLink(rawHref) {
    const href = String(rawHref || '').trim();
    if (!href) return;
    const [rawFilePart, rawFrag = ''] = href.split('#');
    const filePart = decodeURIComponent((rawFilePart || '').trim());
    const secId = decodeURIComponent((rawFrag || '').trim());
    const pages = this.pageMap?.pages || [];
    const curSpine = pages[this.currentPage]?.spineHref || '';
    const resolvedPath = filePart ? this._resolveRelativeSpineHref(curSpine, filePart) : curSpine;
    const resolvedLower = resolvedPath.toLowerCase();
    const baseNameLower = (filePart || resolvedPath).split('/').pop()?.toLowerCase() || '';

    const matchesFile = (p) => {
      const ps = String(p.spineHref || '');
      const psLower = ps.toLowerCase();
      if (!filePart) return !curSpine || psLower === curSpine.toLowerCase();
      return psLower === resolvedLower
        || psLower === filePart.toLowerCase()
        || (baseNameLower && psLower.endsWith('/' + baseNameLower))
        || (baseNameLower && psLower === baseNameLower);
    };
    const matchesId = (p) => Boolean(secId && (p.sectionId === secId || (Array.isArray(p.elementIds) && p.elementIds.includes(secId))));

    let hit = null;
    if (secId) hit = pages.find((p) => matchesFile(p) && matchesId(p)) || pages.find(matchesId);
    if (!hit && filePart) hit = pages.find(matchesFile);
    if (hit && Number.isInteger(hit.pageIndex)) {
      const targetPage = hit.pageIndex;
      try {
        const u = new URL(window.location.href);
        u.searchParams.set('backend', 'exact');
        if (this.bookId) u.searchParams.set('book', this.bookId);
        u.searchParams.set('page', String(targetPage + 1));
        if (secId) u.searchParams.set('section', secId);
        else u.searchParams.delete('section');
        window.history.pushState({ bookId: this.bookId, pageIndex: targetPage, sectionId: secId }, '', u.href);
      } catch { /* ignore */ }
      if (targetPage === this.currentPage) {
        if (secId) this._pulseAnchorOnPage(secId);
      } else {
        this._pendingAnchorHighlight = secId || '';
        this.goToPage(targetPage);
      }
      this._showToast(`Page ${targetPage + 1}${secId ? ` • #${secId}` : ''}`);
    } else {
      this._showToast(`Link target is outside the rendered preview (${href})`);
    }
  }

  _refreshVisibleForms() {
    if (this.paginated) {
      const fd = this.formCache.get(this.currentPage);
      if (fd) this._renderFormLayer(this.formLayer, fd, this.currentPage);
    } else {
      for (const [idx, slot] of this._scrollSlots.entries()) {
        const fd = this.formCache.get(idx);
        if (slot.loaded && slot.els && fd) this._renderFormLayer(slot.els.formLayer, fd, idx);
      }
    }
  }

  // --- Read Aloud (TTS) — NEVER calls /events/copy ---
  toggleReadAloud() {
    if (this.ttsPlaying) this.stopReadAloud();
    else this.startReadAloud();
  }

  startReadAloud() {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      this._showToast('Speech synthesis not supported in this browser.');
      return;
    }
    const td = this.textCache.get(this.currentPage);
    if (!td || !td.words.length) {
      this._showToast('No text available on this page to read.');
      return;
    }
    this.stopReadAloud();
    this.ttsPlaying = true;
    this.ttsBtn.classList.add('active');
    this.ttsBtn.textContent = 'Stop';

    const spans = [];
    let full = '';
    for (let i = 0; i < td.words.length; i++) {
      const start = full.length;
      const w = td.words[i];
      full += w.t;
      spans.push({ wi: i, start, end: full.length });
      if (i < td.words.length - 1) {
        if (w.sp === 1) {
          full += ' ';
        } else {
          const curLn = td.lines?.length ? td.lines.findIndex((ln) => i >= ln.words[0] && i < ln.words[1]) : -1;
          const nxtLn = td.lines?.length ? td.lines.findIndex((ln) => i + 1 >= ln.words[0] && i + 1 < ln.words[1]) : -1;
          if (curLn >= 0 && nxtLn >= 0 && curLn !== nxtLn) full += ' ';
        }
      }
    }

    const utt = new SpeechSynthesisUtterance(full);
    utt.rate = this.ttsRate;
    if (this.manifest?.language) utt.lang = this.manifest.language;
    this._ttsUtterance = utt;

    let sawBoundary = false;
    const setWord = (wi) => {
      if (!this.ttsPlaying || wi === this.ttsWordIndex) return;
      this.ttsWordIndex = wi;
      this._refreshVisibleHighlights();
    };
    setWord(0);

    utt.onboundary = (e) => {
      if (e.name && e.name !== 'word') return;
      sawBoundary = true;
      const idx = e.charIndex || 0;
      const hit = spans.find((s) => idx >= s.start && idx <= s.end) || spans.find((s) => s.start >= idx);
      if (hit) setWord(hit.wi);
    };

    // Timer fallback for browsers where onboundary doesn't fire
    const avgMsPerWord = Math.round(310 / Math.max(0.5, this.ttsRate));
    let timerWi = 0;
    this._ttsTimer = setInterval(() => {
      if (!this.ttsPlaying || sawBoundary) return;
      timerWi++;
      if (timerWi < td.words.length) setWord(timerWi);
    }, avgMsPerWord);

    utt.onend = () => {
      clearInterval(this._ttsTimer);
      this._ttsTimer = null;
      if (!this.ttsPlaying) return;
      if (this.currentPage + 1 < (this.manifest?.pageCount || 1)) {
        const nextIdx = this.currentPage + 1;
        this.goToPage(nextIdx);
        this._fetchTextData(nextIdx).then(() => {
          if (this.ttsPlaying && this.currentPage === nextIdx) this.startReadAloud();
        }).catch(() => this.stopReadAloud());
      } else {
        this.stopReadAloud();
      }
    };
    utt.onerror = () => this.stopReadAloud();
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utt);
  }

  stopReadAloud() {
    this.ttsPlaying = false;
    this.ttsWordIndex = -1;
    clearInterval(this._ttsTimer);
    this._ttsTimer = null;
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    if (this.ttsBtn) {
      this.ttsBtn.classList.remove('active');
      this.ttsBtn.textContent = 'Read';
    }
    this._refreshVisibleHighlights();
  }

  // --- Dictionary Popover ---
  async lookupDictionary(wordOverride) {
    let word = (wordOverride || this.getSelectedText() || '').trim().split(/\s+/)[0] || '';
    word = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (!word) {
      const prompted = typeof window.prompt === 'function' ? window.prompt('Look up word:') : '';
      word = (prompted || '').trim();
    }
    if (!word || !this.bookId) return;
    try {
      const r = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/dictionary?word=${encodeURIComponent(word)}`);
      const j = r.ok ? await r.json() : { word, found: false, def: '' };
      this._showPopover(
        `Dictionary: ${j.word || word}`,
        j.found
          ? `<div><strong>${escapeHtml(j.pos || '')}</strong></div><div>${escapeHtml(j.def || '')}</div>`
          : '<div>No offline definition found for this word.</div>',
      );
    } catch {
      this._showPopover('Dictionary', '<div>Dictionary lookup failed.</div>');
    }
  }

  _showPopover(title, safeBodyHtml) {
    this.popoverEl.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'exact-popover-head';
    const t = document.createElement('span');
    t.textContent = title;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.addEventListener('click', () => this.popoverEl.classList.add('hidden'));
    head.append(t, close);
    const body = document.createElement('div');
    body.innerHTML = safeBodyHtml;
    this.popoverEl.append(head, body);
    this.popoverEl.classList.remove('hidden');
  }

  // --- Drawers: Notes, Flashcards (SM-2), Voice Notes, Playlists ---
  _toggleDrawer(name) {
    if (this.activeDrawer === name) {
      this.activeDrawer = null;
      this.drawerEl.classList.add('hidden');
      this._syncDrawerButtons();
      return;
    }
    this.activeDrawer = name;
    this.drawerEl.classList.remove('hidden');
    this._syncDrawerButtons();
    if (name === 'notes') this._renderNotesDrawer();
    else if (name === 'cards') this._renderCardsDrawer();
    else if (name === 'voice') this._renderVoiceDrawer();
    else if (name === 'playlists') this._renderPlaylistsDrawer();
  }

  _syncDrawerButtons() {
    this.notesBtn.classList.toggle('active', this.activeDrawer === 'notes');
    this.cardsBtn.classList.toggle('active', this.activeDrawer === 'cards');
    this.voiceBtn.classList.toggle('active', this.activeDrawer === 'voice');
    this.playlistsBtn.classList.toggle('active', this.activeDrawer === 'playlists');
  }

  _drawerShell(title) {
    this.drawerEl.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'exact-drawer-head';
    const sp = document.createElement('span');
    sp.textContent = title;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.addEventListener('click', () => this._toggleDrawer(this.activeDrawer));
    head.append(sp, close);
    const body = document.createElement('div');
    body.className = 'exact-drawer-body';
    this.drawerEl.append(head, body);
    return body;
  }

  _renderNotesDrawer() {
    const body = this._drawerShell('Notes & Highlights');
    const selQuote = this.getSelectedText().trim();
    const ta = document.createElement('textarea');
    ta.rows = 3;
    ta.placeholder = selQuote ? `Note for "${selQuote.slice(0, 40)}…"` : `Write a note for page ${this.currentPage + 1}…`;
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'primary';
    addBtn.textContent = 'Add Note';
    addBtn.addEventListener('click', () => {
      const text = ta.value.trim();
      if (!text) return;
      const rec = {
        id: uid('note'),
        kind: 'note',
        anchor: { pageIndex: this.currentPage, quote: selQuote },
        payload: { text },
        rev: 1,
        deleted: false,
      };
      this.annotations.push(rec);
      this._persistAnnotationsLocal();
      this._saveAnnotationServer('note', this.currentPage, { quote: selQuote }, { text }, rec.id);
      this._renderNotesDrawer();
    });
    body.append(ta, addBtn);

    const items = this.annotations.filter((a) => !a.deleted && (a.kind === 'note' || a.kind === 'highlight'));
    if (!items.length) {
      const empty = document.createElement('div');
      empty.style.color = '#64748b';
      empty.textContent = 'No notes or highlights yet.';
      body.appendChild(empty);
      return;
    }
    for (const a of items) {
      const card = document.createElement('div');
      card.className = 'exact-card';
      const meta = document.createElement('div');
      meta.className = 'exact-card-meta';
      const pgBtn = document.createElement('button');
      pgBtn.type = 'button';
      pgBtn.textContent = `p.${(a.anchor?.pageIndex ?? 0) + 1} • ${a.kind}`;
      pgBtn.addEventListener('click', () => this.goToPage(a.anchor?.pageIndex ?? 0));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'danger';
      del.textContent = 'Delete';
      del.addEventListener('click', () => {
        a.deleted = true;
        this.annotations = this.annotations.filter((x) => x.id !== a.id);
        if (a.kind === 'highlight') {
          const pi = a.anchor?.pageIndex ?? 0;
          this.highlightsByPage.set(pi, (this.highlightsByPage.get(pi) || []).filter((h) => h.id !== a.id));
          this._refreshVisibleHighlights();
        }
        this._persistAnnotationsLocal();
        this._deleteAnnotationServer(a.id);
        this._renderNotesDrawer();
      });
      meta.append(pgBtn, del);
      card.appendChild(meta);
      if (a.anchor?.quote) {
        const q = document.createElement('div');
        q.style.fontStyle = 'italic';
        q.style.color = '#475569';
        q.textContent = `"${a.anchor.quote}"`;
        card.appendChild(q);
      }
      if (a.payload?.text) {
        const content = document.createElement('div');
        content.innerHTML = sanitizeRichText(a.payload.text);
        card.appendChild(content);
      }
      body.appendChild(card);
    }
  }

  async _renderCardsDrawer() {
    const body = this._drawerShell('Flashcards (SM-2)');
    const front = document.createElement('input');
    front.type = 'text';
    front.placeholder = 'Front (question / selection)';
    front.value = this.getSelectedText().trim().slice(0, 120);
    const back = document.createElement('textarea');
    back.rows = 2;
    back.placeholder = 'Back (answer)';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'primary';
    addBtn.textContent = 'Create Flashcard';
    addBtn.addEventListener('click', async () => {
      if (!front.value.trim() || !back.value.trim() || !this.bookId) return;
      try {
        await fetch(`/api/books/${encodeURIComponent(this.bookId)}/flashcards`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ front: front.value.trim(), back: back.value.trim(), pageIndex: this.currentPage }),
        });
        front.value = '';
        back.value = '';
        this._renderCardsDrawer();
      } catch {
        this._showToast('Could not save flashcard.');
      }
    });
    body.append(front, back, addBtn);

    if (this.bookId) {
      try {
        const r = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/flashcards`);
        if (r.ok) {
          const j = await r.json();
          this.flashcards = Array.isArray(j) ? j : (j.cards || j.flashcards || []);
        }
      } catch {
        // offline
      }
    }

    for (const c of this.flashcards) {
      const card = document.createElement('div');
      card.className = 'exact-card';
      const f = document.createElement('div');
      f.style.fontWeight = '600';
      f.textContent = c.front || '';
      const b = document.createElement('div');
      b.style.color = '#334155';
      b.textContent = c.back || '';
      const row = document.createElement('div');
      row.className = 'exact-btn-row';
      for (const rating of ['again', 'hard', 'good', 'easy']) {
        const rb = document.createElement('button');
        rb.type = 'button';
        rb.textContent = rating[0].toUpperCase() + rating.slice(1);
        rb.addEventListener('click', async () => {
          try {
            const rr = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/flashcards/${encodeURIComponent(c.id)}/review`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ rating }),
            });
            if (rr.ok) {
              this._showToast(`Reviewed (${rating})`);
              this._renderCardsDrawer();
            }
          } catch {
            // ignore
          }
        });
        row.appendChild(rb);
      }
      const meta = document.createElement('div');
      meta.className = 'exact-card-meta';
      meta.textContent = `Interval: ${c.interval ?? 0}d • Ease: ${Number(c.ease ?? 2.5).toFixed(2)}`;
      card.append(f, b, meta, row);
      body.appendChild(card);
    }
  }

  _renderVoiceDrawer() {
    const body = this._drawerShell('Voice Notes');
    const isRec = this._recorder && this._recorder.state === 'recording';
    const recBtn = document.createElement('button');
    recBtn.type = 'button';
    recBtn.className = isRec ? 'danger' : 'primary';
    recBtn.textContent = isRec ? 'Stop Recording' : 'Start Recording';
    recBtn.addEventListener('click', async () => {
      if (this._recorder && this._recorder.state === 'recording') {
        this._recorder.stop();
        return;
      }
      if (typeof window.confirm === 'function' && !window.confirm('Record audio using your microphone? Recordings stay local to this browser session.')) {
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        this._showToast('Audio recording is not supported in this browser.');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const mimeCandidates = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', ''];
        const mimeType = mimeCandidates.find((m) => !m || MediaRecorder.isTypeSupported(m)) || '';
        this._voiceChunks = [];
        const mr = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        this._recorder = mr;
        mr.ondataavailable = (e) => { if (e.data?.size) this._voiceChunks.push(e.data); };
        mr.onstop = () => {
          stream.getTracks().forEach((t) => t.stop());
          const blob = new Blob(this._voiceChunks, { type: mr.mimeType || 'audio/webm' });
          const url = URL.createObjectURL(blob);
          this._voiceNotes.unshift({ id: uid('vn'), url, pageIndex: this.currentPage, createdAt: new Date().toLocaleTimeString() });
          this._recorder = null;
          this._renderVoiceDrawer();
        };
        mr.start();
        this._renderVoiceDrawer();
      } catch {
        this._showToast('Microphone access denied or unavailable.');
      }
    });
    body.appendChild(recBtn);

    for (const vn of this._voiceNotes) {
      const card = document.createElement('div');
      card.className = 'exact-card';
      const meta = document.createElement('div');
      meta.className = 'exact-card-meta';
      meta.textContent = `Page ${vn.pageIndex + 1} • ${vn.createdAt}`;
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.src = vn.url;
      audio.style.width = '100%';
      card.append(meta, audio);
      body.appendChild(card);
    }
  }

  async _renderPlaylistsDrawer() {
    const body = this._drawerShell('Playlists');
    const nameIn = document.createElement('input');
    nameIn.type = 'text';
    nameIn.placeholder = 'New playlist title…';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'primary';
    addBtn.textContent = 'Create Playlist';
    addBtn.addEventListener('click', async () => {
      const name = nameIn.value.trim();
      if (!name) return;
      try {
        await fetch('/api/playlists', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: name, name, items: this.bookId ? [{ bookId: this.bookId }] : [] }),
        });
        this._renderPlaylistsDrawer();
      } catch {
        this._showToast('Could not create playlist.');
      }
    });
    body.append(nameIn, addBtn);

    try {
      const r = await fetch('/api/playlists');
      if (r.ok) {
        const j = await r.json();
        this.playlists = Array.isArray(j) ? j : (j.playlists || []);
      }
    } catch {
      // ignore offline
    }
    for (const pl of this.playlists) {
      const card = document.createElement('div');
      card.className = 'exact-card';
      const meta = document.createElement('div');
      meta.className = 'exact-card-meta';
      const title = document.createElement('strong');
      title.textContent = pl.name || pl.title || 'Untitled';
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'danger';
      del.textContent = 'Delete';
      del.addEventListener('click', async () => {
        try {
          await fetch(`/api/playlists/${encodeURIComponent(pl.id)}`, { method: 'DELETE' });
          this._renderPlaylistsDrawer();
        } catch {
          // ignore
        }
      });
      meta.append(title, del);
      const list = document.createElement('div');
      list.style.fontSize = '11px';
      list.style.color = '#475569';
      list.textContent = (pl.items || []).map((it) => `${it.bookId || it}${it.entitled === false ? ' (locked)' : ''}`).join(', ') || '(empty)';
      card.append(meta, list);
      body.appendChild(card);
    }
  }

  // --- Export Notes (Quota-Aware) ---
  async exportNotes(format = 'md') {
    if (!this.bookId) return;
    try {
      const r = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/export?format=${encodeURIComponent(format)}`);
      if (r.status === 403) {
        const j = await r.json().catch(() => ({}));
        this._showToast(`Export blocked by copy quota (${j.used || 0}/${j.limit || 0} chars)`);
        return;
      }
      if (!r.ok) {
        this._showToast(`Export failed (HTTP ${r.status})`);
        return;
      }
      const text = await r.text();
      const blob = new Blob([text], { type: format === 'json' ? 'application/json' : 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${this.bookId}-notes.${format}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      this._showToast('Exported notes.');
    } catch {
      this._showToast('Export failed (network error).');
    }
  }

  // --- Thumbnails (with live miniature SVG overlay of highlights, shapes & ink + smooth auto-scroll!) ---
  _refreshThumbOverlay(pageIndex) {
    if (!this.thumbsEl) return;
    const svg = this.thumbsEl.querySelector(`.exact-thumb[data-page="${pageIndex}"] .exact-thumb-overlay`);
    if (!svg) return;
    const { width: W, height: H } = this._getPageSize(pageIndex);
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    // Miniature highlights
    for (const hl of this.highlightsByPage.get(pageIndex) || []) {
      const bg = HIGHLIGHT_COLORS[hl.color] || HIGHLIGHT_COLORS.yellow;
      for (const r of hl.rectsNorm || []) {
        const [x, y, w, h] = rectNormToPage(r, W, H);
        const el = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        el.setAttribute('x', String(x));
        el.setAttribute('y', String(y));
        el.setAttribute('width', String(w));
        el.setAttribute('height', String(h));
        el.setAttribute('fill', bg);
        svg.appendChild(el);
      }
    }
    // Miniature shapes & freehand ink (reusing cached paths!)
    const tmp = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this._renderInkOnSvg(tmp, pageIndex, false);
    while (tmp.firstChild) svg.appendChild(tmp.firstChild);
  }

  _populateThumbs() {
    if (!this.manifest) return;
    this.thumbsEl.innerHTML = '';
    for (const p of this.manifest.pages) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.page = String(p.index);
      btn.className = `exact-thumb${p.index === this.currentPage ? ' active' : ''}`;
      if (p.index === this.currentPage) btn.setAttribute('aria-current', 'page');
      const stage = document.createElement('div');
      stage.className = 'exact-thumb-stage';
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = `Page ${p.index + 1}`;
      img.src = p.thumbUrl;
      const ov = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      ov.setAttribute('class', 'exact-thumb-overlay');
      stage.append(img, ov);
      const lbl = document.createElement('span');
      lbl.className = 'exact-thumb-label';
      lbl.textContent = p.printLabel || String(p.index + 1);
      btn.append(stage, lbl);
      btn.addEventListener('click', () => {
        this.goToPage(p.index);
        btn.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });
      this.thumbsEl.appendChild(btn);
      this._refreshThumbOverlay(p.index);
    }
    const activeBtn = this.thumbsEl.querySelector(`.exact-thumb[data-page="${this.currentPage}"]`);
    activeBtn?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // --- Vector PDF.js Rendering (Industry Standard — infinite sharpness, multi-chapter, overlays intact!) ---
  async _getPdfDocForPage(pageMeta) {
    const pdfUrl = pageMeta?.pagePdfUrl || pageMeta?.chapterPdfUrl || this.manifest?.pdfUrl;
    if (!pdfUrl) return null;
    const pdfCacheKey = pdfUrl.split('?')[0];
    let pdfDoc = this._pdfDocs.get(pdfCacheKey);
    if (!pdfDoc) {
      if (!this._pdfjsLib) {
        const pdfjsLib = await import('../../mode2-poc/node_modules/pdfjs-dist/build/pdf.min.mjs');
        pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
          '../../mode2-poc/node_modules/pdfjs-dist/build/pdf.worker.min.mjs',
          import.meta.url,
        ).href;
        this._pdfjsLib = pdfjsLib;
      }
      pdfDoc = await this._pdfjsLib.getDocument({
        url: pdfUrl,
        disableStream: false,
        disableAutoFetch: true,
      }).promise;
      this._pdfDocs.set(pdfCacheKey, pdfDoc);
    }
    return pdfDoc;
  }

  async _renderPdfPage(pageMeta, turn) {
    // Never hijack Scroll mode back into Paginated mode!
    if (!this.paginated || this._destroyed || !pageMeta) return;
    this.scrollStrip.style.display = 'none';
    this.sizer.style.display = 'block';
    this.pageImg.style.display = 'none';
    this.pdfCanvas.style.display = 'block';

    const pdfDoc = await this._getPdfDocForPage(pageMeta);
    if (!pdfDoc) return;
    if (turn !== this.renderTurn || this._destroyed) return;
    const targetNum = pageMeta.pagePdfUrl ? 1 : (pageMeta.chapterPdfPage || (pageMeta.index + 1));
    const pdfNum = Math.min(pdfDoc.numPages, Math.max(1, targetNum));
    const page = await pdfDoc.getPage(pdfNum);
    if (turn !== this.renderTurn || this._destroyed) return;
    const baseVp = page.getViewport({ scale: 1.0 });
    const scale = this._computeScale(pageMeta.widthPx);
    const targetCssW = pageMeta.widthPx * scale;
    const targetCssH = baseVp.height * (targetCssW / baseVp.width);
    const dpr = Math.max(1, Math.min(this.hidpiScale || 1, 4.0));
    const fullPhysW = Math.max(1, Math.round(targetCssW * dpr));
    const fullPhysH = Math.max(1, Math.round(targetCssH * dpr));
    const exactCssW = fullPhysW / dpr;
    const exactCssH = fullPhysH / dpr;
    this.pageBox.style.width = `${exactCssW}px`;
    this.pageBox.style.height = `${exactCssH}px`;
    this.pageBox.style.transform = 'none';
    this.sizer.style.width = `${exactCssW}px`;
    this.sizer.style.height = `${exactCssH}px`;
    this._syncFormLayerScale(this.formLayer, pageMeta.widthPx, pageMeta.heightPx || this.height, exactCssW, exactCssH);
    this.watermarkEl.textContent = '';

    // Infinite-sharp Vector PDF:
    // - Up to 16.7M physical pixels: render the whole page 1:1 on LCD pixels.
    // - Above 16.7M pixels (deep zoom 300%-1000%!): render ONLY the visible viewport slice + 128px overscan
    //   at FULL native DPR so zoom NEVER down-clamps or blurs!
    const MAX_CANVAS_AREA = 16_777_216;
    const fullVp = page.getViewport({ scale: fullPhysW / baseVp.width });
    let renderX = 0;
    let renderY = 0;
    let canvasW = fullPhysW;
    let canvasH = fullPhysH;
    let transform = null;

    if (fullPhysW * fullPhysH > MAX_CANVAS_AREA) {
      this._pdfTiledMode = true;
      const vpW = Math.max(200, this.viewport.clientWidth || exactCssW);
      const vpH = Math.max(200, this.viewport.clientHeight || exactCssH);
      const sizerRect = this.sizer.getBoundingClientRect();
      const vpRect = this.viewport.getBoundingClientRect();
      const visLeftCss = Math.max(0, vpRect.left - sizerRect.left);
      const visTopCss = Math.max(0, vpRect.top - sizerRect.top);
      const padCss = 128;
      const x0Css = Math.max(0, visLeftCss - padCss);
      const y0Css = Math.max(0, visTopCss - padCss);
      const x1Css = Math.min(exactCssW, visLeftCss + vpW + padCss);
      const y1Css = Math.min(exactCssH, visTopCss + vpH + padCss);
      renderX = Math.floor(x0Css * dpr);
      renderY = Math.floor(y0Css * dpr);
      canvasW = Math.max(1, Math.min(fullPhysW - renderX, Math.ceil((x1Css - x0Css) * dpr)));
      canvasH = Math.max(1, Math.min(fullPhysH - renderY, Math.ceil((y1Css - y0Css) * dpr)));
      if (canvasW * canvasH > MAX_CANVAS_AREA) {
        const shrink = Math.sqrt(MAX_CANVAS_AREA / (canvasW * canvasH));
        canvasW = Math.max(1, Math.floor(canvasW * shrink));
        canvasH = Math.max(1, Math.floor(canvasH * shrink));
      }
      transform = [1, 0, 0, 1, -renderX, -renderY];
    } else {
      this._pdfTiledMode = false;
    }

    // Double-buffered offscreen render so zoom-in/out NEVER flashes blank white!
    const offscreen = document.createElement('canvas');
    offscreen.width = canvasW;
    offscreen.height = canvasH;
    const offCtx = offscreen.getContext('2d', { alpha: false });
    offCtx.imageSmoothingEnabled = true;
    offCtx.imageSmoothingQuality = 'high';
    offCtx.fillStyle = '#ffffff';
    offCtx.fillRect(0, 0, canvasW, canvasH);
    if (this._activePdfRenderTask) {
      try { this._activePdfRenderTask.cancel(); } catch { /* ignore */ }
      this._activePdfRenderTask = null;
    }
    const renderParams = transform
      ? { canvasContext: offCtx, viewport: fullVp, transform }
      : { canvasContext: offCtx, viewport: fullVp };
    const task = page.render(renderParams);
    this._activePdfRenderTask = task;
    try {
      await task.promise;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') throw err;
      return;
    } finally {
      if (this._activePdfRenderTask === task) this._activePdfRenderTask = null;
    }
    if (turn !== this.renderTurn || this._destroyed) return;
    // Atomic single-frame swap onto the visible canvas (zero flash!)
    this.pdfCanvas.width = canvasW;
    this.pdfCanvas.height = canvasH;
    const ctx2d = this.pdfCanvas.getContext('2d', { alpha: false });
    ctx2d.drawImage(offscreen, 0, 0);
    if (this._pdfTiledMode) {
      this.pdfCanvas.style.left = `${renderX / dpr}px`;
      this.pdfCanvas.style.top = `${renderY / dpr}px`;
      this.pdfCanvas.style.width = `${canvasW / dpr}px`;
      this.pdfCanvas.style.height = `${canvasH / dpr}px`;
    } else {
      this.pdfCanvas.style.left = '0px';
      this.pdfCanvas.style.top = '0px';
      this.pdfCanvas.style.width = '100%';
      this.pdfCanvas.style.height = '100%';
    }
    this._renderInkOnPage(pageMeta.index);
  }

  // --- Scroll Mode (IntersectionObserver, max 7 active loaded slots) ---
  async _enterScrollMode() {
    if (!this.manifest) return;
    const targetPage = clamp(this.currentPage, 0, Math.max(0, this.manifest.pageCount - 1));
    this._suppressScrollSync = true;
    this.sizer.style.display = 'none';
    this.pdfCanvas.style.display = 'none';
    if (this.kfxSvgLayer) this.kfxSvgLayer.style.display = 'none';
    this.reflowOverlay?.classList.remove('open');
    this.scrollStrip.style.display = 'flex';
    this.scrollStrip.innerHTML = '';
    this._scrollSlots.clear();
    this._scrollActiveOrder = [];
    this._scrollObserver?.disconnect();

    for (const pm of this.manifest.pages) {
      const sz = this._getPageSize(pm.index);
      const s = this._computeScaleForSlot(sz.width);
      const el = document.createElement('div');
      el.className = 'exact-page-slot';
      el.dataset.page = String(pm.index);
      el.style.width = `${Math.round(sz.width * s)}px`;
      el.style.height = `${Math.round(sz.height * s)}px`;
      this.scrollStrip.appendChild(el);
      this._scrollSlots.set(pm.index, { el, loaded: false, els: null });
    }

    // Jump straight to targetPage BEFORE observing / syncing scroll so page NEVER resets to 1!
    const curSlot = this._scrollSlots.get(targetPage);
    if (curSlot) {
      this.viewport.scrollTop = Math.max(0, curSlot.el.offsetTop - 8);
    }
    await this._mountScrollSlot(targetPage);
    this.documentHeight = this.scrollStrip.scrollHeight || 0;
    if (curSlot) {
      this.viewport.scrollTop = Math.max(0, curSlot.el.offsetTop - 8);
    }
    this.currentPage = targetPage;
    this.pageJumpInput.value = String(targetPage + 1);
    this._updateBookmarkButton();
    for (const [idx, el] of Array.from(this.thumbsEl.children).entries()) {
      el.classList.toggle('active', idx === targetPage);
      if (idx === targetPage) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    }

    this._scrollObserver = new IntersectionObserver(
      (entries) => {
        for (const ent of entries) {
          const idx = Number(ent.target.dataset.page);
          if (ent.isIntersecting) this._mountScrollSlot(idx);
        }
      },
      { root: this.viewport, rootMargin: '500px 0px', threshold: 0.01 },
    );
    for (const slot of this._scrollSlots.values()) {
      this._scrollObserver.observe(slot.el);
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => { this._suppressScrollSync = false; });
    });
    this._updateToolClasses();
  }

  _disposeScrollSlot(slot) {
    if (!slot) return;
    slot.pdfTurn = (slot.pdfTurn || 0) + 1;
    if (slot.pdfTask) {
      try { slot.pdfTask.cancel(); } catch { /* ignore */ }
      slot.pdfTask = null;
    }
    if (slot.els?.pdfCanvas) {
      slot.els.pdfCanvas.width = 0;
      slot.els.pdfCanvas.height = 0;
    }
    if (slot.els?.pageImg) {
      slot.els.pageImg.removeAttribute('src');
    }
    slot.loaded = false;
    slot.renderedScale = 0;
    slot.renderedDpr = 0;
    slot.els = null;
    slot.el.innerHTML = '';
  }

  async _renderScrollSlotPdf(pageIndex) {
    const slot = this._scrollSlots.get(pageIndex);
    const pm = this.manifest?.pages?.[pageIndex];
    if (!slot || !slot.loaded || !slot.els || !pm || this._destroyed || this.paginated) return false;
    if (!this._hasPagePdf(pm)) return false;

    const myTurn = (slot.pdfTurn = (slot.pdfTurn || 0) + 1);
    if (slot.pdfTask) {
      try { slot.pdfTask.cancel(); } catch { /* ignore */ }
      slot.pdfTask = null;
    }

    // Instant thumbUrl background placeholder while PDF.js rasterizes crisp vector canvas
    const els = slot.els;
    if (pm.thumbUrl && !els.pdfCanvas.width) {
      els.pageImg.style.display = 'block';
      els.pageImg.style.opacity = '0.72';
      if (els.pageImg.src !== new URL(pm.thumbUrl, window.location.href).href) {
        els.pageImg.src = pm.thumbUrl;
      }
    }

    let pdfDoc;
    try {
      pdfDoc = await this._getPdfDocForPage(pm);
    } catch (err) {
      console.error(`[exact] scroll PDF load failed (p${pageIndex}):`, err?.message || err);
      return false;
    }
    if (!pdfDoc || myTurn !== slot.pdfTurn || !slot.loaded || !slot.els || this._destroyed || this.paginated) return false;

    const targetNum = pm.pagePdfUrl ? 1 : (pm.chapterPdfPage || (pm.index + 1));
    const pdfNum = Math.min(pdfDoc.numPages, Math.max(1, targetNum));
    const page = await pdfDoc.getPage(pdfNum);
    if (myTurn !== slot.pdfTurn || !slot.loaded || !slot.els || this._destroyed || this.paginated) return false;

    const { width: pageW, height: pageH } = this._getPageSize(pageIndex);
    const scale = this._computeScaleForSlot(pageW);
    const baseVp = page.getViewport({ scale: 1.0 });
    const cssW = Math.max(1, pageW * scale);
    const cssH = Math.max(1, baseVp.height * (cssW / baseVp.width));
    const rawDpr = Math.max(1, Math.min(this.hidpiScale || 1, 2.5));
    const MAX_SCROLL_CANVAS_AREA = 16_777_216;
    let physW = Math.max(1, Math.round(cssW * rawDpr));
    let physH = Math.max(1, Math.round(cssH * rawDpr));
    if (physW * physH > MAX_SCROLL_CANVAS_AREA) {
      const shrink = Math.sqrt(MAX_SCROLL_CANVAS_AREA / (physW * physH));
      physW = Math.max(1, Math.floor(physW * shrink));
      physH = Math.max(1, Math.floor(physH * shrink));
    }

    const vp = page.getViewport({ scale: physW / baseVp.width });
    const offscreen = document.createElement('canvas');
    offscreen.width = physW;
    offscreen.height = physH;
    const offCtx = offscreen.getContext('2d', { alpha: false });
    offCtx.imageSmoothingEnabled = true;
    offCtx.imageSmoothingQuality = 'high';
    offCtx.fillStyle = '#ffffff';
    offCtx.fillRect(0, 0, physW, physH);

    const task = page.render({ canvasContext: offCtx, viewport: vp });
    slot.pdfTask = task;
    try {
      await task.promise;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') {
        console.error(`[exact] scroll PDF render failed (p${pageIndex}):`, err?.message || err);
      }
      return false;
    } finally {
      if (slot.pdfTask === task) slot.pdfTask = null;
    }
    if (myTurn !== slot.pdfTurn || !slot.loaded || !slot.els || this._destroyed || this.paginated) return false;

    const sW = Math.round(pageW * scale);
    const sH = Math.round(cssH);
    slot.el.style.width = `${sW}px`;
    slot.el.style.height = `${sH}px`;
    els.pageBox.style.width = `${sW}px`;
    els.pageBox.style.height = `${sH}px`;
    els.pageBox.style.transform = 'none';
    this._syncFormLayerScale(els.formLayer, pageW, pageH, sW, sH);

    els.pdfCanvas.width = physW;
    els.pdfCanvas.height = physH;
    els.pdfCanvas.style.left = '0px';
    els.pdfCanvas.style.top = '0px';
    els.pdfCanvas.style.width = '100%';
    els.pdfCanvas.style.height = '100%';
    els.pdfCanvas.style.display = 'block';
    const ctx2d = els.pdfCanvas.getContext('2d', { alpha: false });
    ctx2d.drawImage(offscreen, 0, 0);

    els.pageImg.style.display = 'none';
    els.pageImg.style.opacity = '';
    slot.renderedScale = scale;
    slot.renderedDpr = rawDpr;
    this._renderInkOnSvg(els.inkSvg, pageIndex);
    return true;
  }

  _exitScrollMode() {
    this._scrollObserver?.disconnect();
    this._scrollObserver = null;
    for (const slot of this._scrollSlots.values()) {
      this._disposeScrollSlot(slot);
    }
    this._scrollSlots.clear();
    this._scrollActiveOrder = [];
    this.scrollStrip.innerHTML = '';
    this.scrollStrip.style.display = 'none';
    this.sizer.style.display = 'block';
    this.scrollY = 0;
  }

  async _mountScrollSlot(pageIndex) {
    const slot = this._scrollSlots.get(pageIndex);
    const pm = this.manifest?.pages?.[pageIndex];
    if (!slot || !pm) return;
    if (slot.loaded) {
      this._scrollActiveOrder = [pageIndex, ...this._scrollActiveOrder.filter((i) => i !== pageIndex)];
      return;
    }
    slot.loaded = true;
    const els = this._createPageLayers();
    slot.els = els;
    const { width: W, height: H } = this._getPageSize(pageIndex);
    const s = this._computeScaleForSlot(W);
    const sW = Math.round(W * s);
    const sH = Math.round(H * s);
    els.pageBox.style.width = `${sW}px`;
    els.pageBox.style.height = `${sH}px`;
    els.pageBox.style.transform = 'none';
    this._syncFormLayerScale(els.formLayer, W, H, sW, sH);
    const tileUrl = this._getTileUrl(pm, s);
    if (tileUrl) {
      els.pdfCanvas.style.display = 'none';
      els.pageImg.style.display = 'block';
      els.pageImg.style.opacity = '';
      els.pageImg.src = tileUrl;
    } else if (pm.thumbUrl) {
      els.pageImg.style.display = 'block';
      els.pageImg.style.opacity = '0.72';
      els.pageImg.src = pm.thumbUrl;
    } else {
      els.pageImg.removeAttribute('src');
      els.pageImg.style.display = 'none';
    }
    els.pageImg.alt = `${this.manifest.title} page ${pageIndex + 1}`;
    els.watermarkEl.textContent = '';
    slot.el.innerHTML = '';
    slot.el.appendChild(els.pageBox);

    this._bindImageRetry(els.pageImg, () => pageIndex);
    this._bindLayerPointerEvents(els, () => pageIndex);
    this._updateToolClasses();

    this._scrollActiveOrder = [pageIndex, ...this._scrollActiveOrder.filter((i) => i !== pageIndex)];
    while (this._scrollActiveOrder.length > MAX_SCROLL_ACTIVE_SLOTS) {
      const evictIdx = this._scrollActiveOrder.pop();
      if (evictIdx === this.currentPage) continue;
      const ev = this._scrollSlots.get(evictIdx);
      if (ev) this._disposeScrollSlot(ev);
    }

    const pdfPromise = (!tileUrl && this._hasPagePdf(pm))
      ? this._renderScrollSlotPdf(pageIndex)
      : Promise.resolve(false);
    const [td, fd] = await Promise.all([
      this._fetchTextData(pageIndex),
      pm.formsUrl ? this._fetchFormData(pageIndex) : Promise.resolve(null),
      pdfPromise,
    ]);
    if (!slot.loaded || !slot.els || this._destroyed) return;
    this._renderSrLayer(els.srLayer, td);
    this._renderHighlightsOnLayer(els.hlLayer, pageIndex);
    this._renderSelectionOnLayer(els.selLayer, pageIndex);
    this._renderInkOnSvg(els.inkSvg, pageIndex);
    if (fd) this._renderFormLayer(els.formLayer, fd, pageIndex);
  }

  _onScrollUpdate() {
    this.scrollY = this.viewport.scrollTop;
    this.documentHeight = this.scrollStrip.scrollHeight || this.documentHeight;
    const vpTop = this.viewport.getBoundingClientRect().top + 48;
    let bestPage = this.currentPage;
    let bestDist = Infinity;
    for (const [idx, slot] of this._scrollSlots.entries()) {
      const r = slot.el.getBoundingClientRect();
      const d = Math.abs(r.top - vpTop);
      if (d < bestDist) {
        bestDist = d;
        bestPage = idx;
      }
    }
    if (bestPage !== this.currentPage) {
      this.currentPage = bestPage;
      this.pageJumpInput.value = String(bestPage + 1);
      this._updateBookmarkButton();
      this._scheduleSaveProgress();
      for (const [idx, el] of Array.from(this.thumbsEl.children).entries()) {
        el.classList.toggle('active', idx === this.currentPage);
      }
    }
    this._emitChange();
  }

  // --- Unified System Bridge: Mode 2 PDF + Open-KFX Protected SVG + Parley Reflow + Plan D A11y ---
  async _loadSystemStatus() {
    try {
      const r = await fetch('/api/system/status');
      if (!r.ok) return null;
      const j = await r.json();
      this.systemStatus = j;
      this.kfxAvailableBooks = new Set(j?.engines?.openKfxSvg?.books || []);
      return j;
    } catch {
      return null;
    }
  }

  async _fetchKfxManifest(bookId) {
    if (!bookId) return null;
    if (this.kfxManifests.has(bookId)) return this.kfxManifests.get(bookId);
    try {
      const r = await fetch(`/api/kfx/api/books/${encodeURIComponent(bookId)}/manifest`);
      if (!r.ok) return null;
      const m = await r.json();
      this.kfxManifests.set(bookId, m);
      return m;
    } catch {
      return null;
    }
  }

  _sanitizeKfxSvg(rawSvg) {
    const doc = new DOMParser().parseFromString(rawSvg, 'image/svg+xml');
    const svg = doc.documentElement;
    if (!svg || svg.tagName.toLowerCase() !== 'svg') return null;
    for (const bad of Array.from(svg.querySelectorAll('script, foreignObject'))) {
      bad.remove();
    }
    for (const el of [svg, ...Array.from(svg.querySelectorAll('*'))]) {
      for (const attr of Array.from(el.attributes)) {
        if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
      }
    }
    return document.importNode(svg, true);
  }

  async _renderKfxSvgPage(pageMeta, turn) {
    const kfxM = await this._fetchKfxManifest(this.bookId);
    if (turn !== this.renderTurn || this._destroyed) return false;
    const kfxPage = kfxM?.pages?.[pageMeta.index];
    // Also handle _renderKfxSvgPage fallback when slim PDF book has no PNG tiles
    if (!kfxPage?.svgUrl) {
      this._showToast(`"${this.bookId}" is not ingested in Open-KFX yet — showing Exact PDF`);
      this.viewMode = 'pdf';
      this._syncPdfToggleAvailability();
      return false;
    }
    const cacheKey = `${this.bookId}:${pageMeta.index}`;
    let rawSvg = this.kfxSvgCache.get(cacheKey);
    if (!rawSvg) {
      const r = await fetch(kfxPage.svgUrl);
      if (r.status === 403) {
        this.kfxManifests.delete(this.bookId);
        const refreshed = await this._fetchKfxManifest(this.bookId);
        const retryUrl = refreshed?.pages?.[pageMeta.index]?.svgUrl;
        if (!retryUrl) return false;
        const r2 = await fetch(retryUrl);
        if (!r2.ok) return false;
        rawSvg = await r2.text();
      } else if (!r.ok) {
        return false;
      } else {
        rawSvg = await r.text();
      }
      this.kfxSvgCache.set(cacheKey, rawSvg);
    }
    if (turn !== this.renderTurn || this._destroyed) return false;
    const safeSvg = this._sanitizeKfxSvg(rawSvg);
    if (!safeSvg) return false;
    this.reflowOverlay.classList.remove('open');
    this.scrollStrip.style.display = 'none';
    this.sizer.style.display = 'block';
    this.pdfCanvas.style.display = 'none';
    this.pageImg.style.display = 'none';
    this.kfxSvgLayer.innerHTML = '';
    this.kfxSvgLayer.appendChild(safeSvg);
    this.kfxSvgLayer.style.display = 'block';
    this._applyScale();
    this.watermarkEl.textContent = '';
    return true;
  }

  async _renderReflowPage(pageMeta, turn) {
    const width = clamp(Math.round((this.viewport.clientWidth || 640) - 80), 260, 680);
    try {
      const url = `/api/kfx/api/books/${encodeURIComponent(this.bookId)}/reflow?page=${pageMeta.index}&fontSize=${this.reflowFontSize}&width=${width}`;
      const r = await fetch(url);
      if (!r.ok) {
        this._showToast(`Reflow unavailable for "${this.bookId}" — showing Exact PDF`);
        this.viewMode = 'pdf';
        if (this.pdfBtn) this.pdfBtn.classList.add('active');
        return false;
      }
      const j = await r.json();
      const data = j.reflow || j;
      if (turn !== this.renderTurn || this._destroyed) return false;
      this.sizer.style.display = 'none';
      this.scrollStrip.style.display = 'none';
      this.kfxSvgLayer.style.display = 'none';
      this.pdfCanvas.style.display = 'none';
      this.reflowOverlay.classList.add('open');
      this.reflowBodyEl.dir = j.dir || 'ltr';
      this.reflowSizeEl.textContent = `${Math.round(data.font_size || this.reflowFontSize)}px`;
      this.reflowMetaEl.textContent = `Parley 0.14 + HarfRust • p.${pageMeta.index + 1} • ${data.line_count || 0} lines • shapedOnce=${Boolean(data.shaped_once)}`;
      this.reflowBodyEl.innerHTML = '';
      for (const ln of data.lines || []) {
        const div = document.createElement('div');
        div.className = 'exact-reflow-line';
        div.style.fontSize = `${data.font_size || this.reflowFontSize}px`;
        div.style.lineHeight = '1.45';
        div.style.minHeight = `${Math.round(ln.height || this.reflowFontSize * 1.45)}px`;
        div.textContent = ln.text || '';
        this.reflowBodyEl.appendChild(div);
      }
      return true;
    } catch {
      this._showToast('Open-KFX gateway offline — showing Exact PDF');
      this.viewMode = 'pdf';
      if (this.pdfBtn) this.pdfBtn.classList.add('active');
      return false;
    }
  }

  async setEngineMode(mode) {
    const requested = ['pdf', 'tiles'].includes(mode) ? mode : 'pdf';
    let next = requested;
    if (next === 'tiles' && this.manifest && !this._hasPngTiles(this.manifest)) {
      this._showToast('Slim PDF-only book — PNG tiles not generated');
      next = 'pdf';
    }
    this.viewMode = next;
    this._syncPdfToggleAvailability();
    this.moreMenuEl?.classList.add('hidden');
    if (next !== 'reflow') this.reflowOverlay?.classList.remove('open');
    if (next !== 'kfx-svg' && this.kfxSvgLayer) this.kfxSvgLayer.style.display = 'none';
    await this.render();
    this._emitChange();
  }

  async _showSystemStatus() {
    this.moreMenuEl?.classList.add('hidden');
    const st = await this._loadSystemStatus();
    this.popoverEl.innerHTML = '';
    const title = document.createElement('div');
    title.style.cssText = 'font:700 13px/1.3 system-ui,sans-serif;color:#0f172a;display:flex;justify-content:space-between;align-items:center;';
    const heading = document.createElement('span');
    heading.textContent = 'Unified Engine Status';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.style.cssText = 'cursor:pointer;border:1px solid #cbd5e1;border-radius:4px;background:#fff;padding:1px 7px;';
    closeBtn.addEventListener('click', () => this.popoverEl.classList.add('hidden'));
    title.append(heading, closeBtn);
    this.popoverEl.appendChild(title);

    const grid = document.createElement('div');
    grid.className = 'exact-sys-grid';
    const entries = st?.engines ? [
      ['Mode 2 PDF', st.engines.mode2Pdf, `${st.engines.mode2Pdf?.books ?? 0} books`],
      ['Open-KFX SVG', st.engines.openKfxSvg, `${st.engines.openKfxSvg?.books?.length ?? 0} books`],
      ['epub-core WASM', st.engines.epubCoreWasm, 'Shared core'],
    ] : [];
    for (const [name, info, meta] of entries) {
      const row = document.createElement('div');
      row.className = 'exact-sys-row';
      const left = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = `${name} `;
      const sub = document.createElement('div');
      sub.style.cssText = 'color:#475569;font-size:11px;';
      sub.textContent = `${info?.role || ''}${meta ? ` • ${meta}` : ''}`;
      left.append(strong, sub);
      const badge = document.createElement('span');
      badge.className = `exact-sys-badge ${info?.online ? 'on' : 'off'}`;
      badge.textContent = info?.online ? 'ONLINE' : 'OFFLINE';
      row.append(left, badge);
      grid.appendChild(row);
    }
    this.popoverEl.appendChild(grid);
    this.popoverEl.style.cssText = 'top:54px;right:14px;width:330px;max-width:92vw;';
    this.popoverEl.classList.remove('hidden');
  }

  // --- Primary Render (Paginated & Scroll) ---
  async render() {
    if (!this.manifest || !this.manifest.pages.length || this._destroyed) return;
    const turn = ++this.renderTurn;
    const pageMeta = this.manifest.pages[this.currentPage] || this.manifest.pages[0];

    const hasPdf = this._hasPagePdf(pageMeta);
    const hasPng = this._hasPngTiles(this.manifest);
    if (!hasPng && this.viewMode === 'tiles' && hasPdf) {
      this.viewMode = 'pdf';
      this._syncPdfToggleAvailability();
    }
    const usePdf = this.paginated && this.viewMode === 'pdf' && hasPdf;

    if (!this.paginated) {
      this.reflowOverlay?.classList.remove('open');
      await this._mountScrollSlot(this.currentPage);
      if (turn !== this.renderTurn) return;
      this._applyScale();
      this._refreshVisibleHighlights();
      this._refreshVisibleSelections();
      return;
    }

    this.pageImg.alt = `${this.manifest.title} page ${pageMeta.index + 1}`;
    this.watermarkEl.textContent = '';
    this.pageJumpInput.value = String(this.currentPage + 1);
    this._updateToolClasses();

    const overlaysPromise = Promise.all([
      this._fetchTextData(pageMeta.index),
      pageMeta.formsUrl ? this._fetchFormData(pageMeta.index) : Promise.resolve(null),
    ]);
    let visualPromise = Promise.resolve();
    if (this.viewMode === 'kfx-svg') {
      if (!this._hasPngTiles(this.manifest) && hasPdf) {
        this.viewMode = 'pdf';
        this._syncPdfToggleAvailability();
        return this._renderPdfPage(pageMeta, turn);
      }
      visualPromise = this._renderKfxSvgPage(pageMeta, turn).then((ok) => {
        if (!ok && turn === this.renderTurn && !this._destroyed) {
          if (hasPdf) return this._renderPdfPage(pageMeta, turn);
          const tileUrl = this._getTileUrl(pageMeta, this.currentScale);
          if (tileUrl) {
            this.kfxSvgLayer.style.display = 'none';
            this.pdfCanvas.style.display = 'none';
            this.pageImg.style.display = 'block';
            this._applyScale();
            this.pageImg.src = tileUrl;
          }
        }
      });
    } else if (this.viewMode === 'reflow') {
      visualPromise = this._renderReflowPage(pageMeta, turn).then((ok) => {
        if (!ok && turn === this.renderTurn && !this._destroyed) {
          this.reflowOverlay.classList.remove('open');
          this.sizer.style.display = 'block';
          if (hasPdf) return this._renderPdfPage(pageMeta, turn);
        }
      });
    } else if (usePdf) {
      this.kfxSvgLayer.style.display = 'none';
      this.reflowOverlay.classList.remove('open');
      visualPromise = this._renderPdfPage(pageMeta, turn);
    } else {
      this.kfxSvgLayer.style.display = 'none';
      this.reflowOverlay.classList.remove('open');
      const tileUrl = this._getTileUrl(pageMeta, this.currentScale);
      if (!tileUrl && hasPdf) {
        this.viewMode = 'pdf';
        this._syncPdfToggleAvailability();
        visualPromise = this._renderPdfPage(pageMeta, turn);
      } else {
        this.pdfCanvas.style.display = 'none';
        this.pageImg.style.display = 'block';
        this.scrollStrip.style.display = 'none';
        this.sizer.style.display = 'block';

        this._applyScale();
        if (tileUrl) this.pageImg.src = tileUrl;
      }
    }

    const [[textData, formsData]] = await Promise.all([overlaysPromise, visualPromise]);
    if (turn !== this.renderTurn || this._destroyed) return;

    this._renderSrLayer(this.srLayer, textData);
    this._renderHighlightsOnLayer(this.hlLayer, pageMeta.index);
    this._renderSelectionOnLayer(this.selLayer, pageMeta.index);
    this._renderInkOnSvg(this.inkSvg, pageMeta.index);
    if (formsData) {
      this._renderFormLayer(this.formLayer, formsData, pageMeta.index);
    } else {
      this.formLayer.innerHTML = '';
    }

    for (const [idx, el] of Array.from(this.thumbsEl.children).entries()) {
      const active = idx === this.currentPage;
      el.classList.toggle('active', active);
      if (active) {
        el.setAttribute('aria-current', 'page');
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } else {
        el.removeAttribute('aria-current');
      }
    }
    this._updateBookmarkButton();
    this.announcer.textContent = `Page ${this.currentPage + 1} of ${this.manifest.pageCount}`;
    if (this._pendingAnchorHighlight) {
      const sec = this._pendingAnchorHighlight;
      this._pendingAnchorHighlight = '';
      this._pulseAnchorOnPage(sec);
    }
  }

  // --- Public Reader SDK API ---
  getInkStrokes() {
    return this.strokesByPage.get(this.currentPage) || [];
  }

  getCurrentAnchor() {
    const entry = this.pageMap?.pages?.[this.currentPage];
    let quote = this.getSelectedText().trim().slice(0, 80);
    if (!quote) {
      const td = this.textCache.get(this.currentPage);
      if (td?.words?.length) {
        const parts = [];
        for (let i = 0; i < Math.min(10, td.words.length); i++) {
          parts.push(td.words[i].t);
          if (td.words[i].sp === 1) parts.push(' ');
        }
        quote = parts.join('').replace(/\s+/g, ' ').trim().slice(0, 80);
      }
    }
    return {
      pageIndex: this.currentPage,
      spineHref: entry?.spineHref || '',
      sectionId: entry?.sectionId || '',
      printPageLabel: entry?.printPageLabel || '',
      quote: quote || undefined,
    };
  }

  goToAnchor(anchor) {
    if (!this.manifest) return 0;
    if (typeof anchor === 'number') return this.goToPage(anchor);
    if (typeof anchor === 'object' && anchor !== null) {
      if (anchor.sectionId && this.pageMap?.pages) {
        const hit = this.pageMap.pages.find((p) => p.sectionId === anchor.sectionId);
        if (hit) return this.goToPage(hit.pageIndex);
      }
      if (anchor.quote && this.textCache.size) {
        const entries = Array.from(this.textCache.entries());
        const cands = entries.map(([, td]) => (td.words || []).map((w) => w.t).join(' '));
        let idx = -1;
        if (_rustWasmMod && typeof _rustWasmMod.mode2_find_best_anchor === 'function') {
          idx = _rustWasmMod.mode2_find_best_anchor(anchor.quote, JSON.stringify(cands), 0.55);
        } else {
          const needle = anchor.quote.toLowerCase().slice(0, 32);
          idx = cands.findIndex((c) => c.toLowerCase().includes(needle));
        }
        if (idx >= 0) return this.goToPage(entries[idx][0]);
      }
      if (typeof anchor.pageIndex === 'number') return this.goToPage(anchor.pageIndex);
      if (anchor.spineHref && this.pageMap?.pages) {
        const hit = this.pageMap.pages.find((p) => p.spineHref === anchor.spineHref);
        if (hit) return this.goToPage(hit.pageIndex);
      }
    }
    return this.currentPage;
  }

  setViewport(width, height, hidpiScale = this.hidpiScale, zoom = this.userZoom) {
    this.width = width;
    this.height = height;
    this.hidpiScale = hidpiScale;
    const prevScale = Math.max(0.05, this.currentScale || 1);
    const vpRect = this.viewport.getBoundingClientRect();
    const anchorCenterX = vpRect.left + vpRect.width * 0.5;
    const anchorCenterY = vpRect.top + vpRect.height * 0.5;

    let anchorEl = null;
    let relX = 0.5;
    let relY = 0;
    if (this.paginated) {
      const sr = this.sizer.getBoundingClientRect();
      if (sr.width > 0 && sr.height > 0) {
        anchorEl = this.sizer;
        relX = (anchorCenterX - sr.left) / sr.width;
        relY = (anchorCenterY - sr.top) / sr.height;
      }
    } else {
      const curSlot = this._scrollSlots.get(this.currentPage);
      anchorEl = curSlot?.el || null;
      if (anchorEl) {
        const r = anchorEl.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          relX = (anchorCenterX - r.left) / r.width;
          relY = (anchorCenterY - r.top) / r.height;
        }
      }
    }

    this._suppressScrollSync = !this.paginated;
    this.userZoom = zoom === null || zoom === 'fit' || zoom === undefined ? null : clamp(Number(zoom), 0.25, 10);
    this._applyScale();

    // Keep the reader anchored on the exact same page/spot smoothly after zoom changes
    if (anchorEl && Math.abs((this.currentScale || 1) - prevScale) >= 0.002) {
      const nextR = anchorEl.getBoundingClientRect();
      this.viewport.scrollLeft += (nextR.left + relX * nextR.width) - anchorCenterX;
      this.viewport.scrollTop += (nextR.top + relY * nextR.height) - anchorCenterY;
    }
    if (!this.paginated) {
      requestAnimationFrame(() => { this._suppressScrollSync = false; });
    }

    if (!this.paginated || this.viewMode === 'tiles') {
      this._updateTileResolution();
    } else if (this.viewMode === 'pdf' && this._hasPagePdf(this.manifest?.pages?.[this.currentPage])) {
      clearTimeout(this._pinchRenderTimer);
      this._pinchRenderTimer = setTimeout(() => {
        if (!this._destroyed && this.paginated && this.manifest?.pages?.[this.currentPage]) {
          this._renderPdfPage(this.manifest.pages[this.currentPage], this.renderTurn).catch(() => {});
        }
      }, 45);
    }
    this._emitChange();
  }

  setZoom(zoom) {
    this.setViewport(this.width, this.height, this.hidpiScale, zoom);
  }

  setPaginated(paginated) {
    const next = Boolean(paginated);
    if (next === this.paginated) return;
    this.paginated = next;
    if (this.paginated) {
      this._exitScrollMode();
      this.render().then(() => this._emitChange());
    } else {
      this._enterScrollMode().then(() => this._emitChange());
    }
    this._scheduleSaveProgress();
  }

  goToPage(pageIndex) {
    if (!this.manifest) return 0;
    const next = clamp(Math.floor(pageIndex), 0, Math.max(0, this.manifest.pageCount - 1));
    this.currentPage = next;
    this.pageJumpInput.value = String(next + 1);
    this._updateBookmarkButton();
    this._scheduleSaveProgress();
    if (this.paginated) {
      this.render().then(() => this._emitChange());
    } else {
      const slot = this._scrollSlots.get(next);
      if (slot) {
        slot.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        this._mountScrollSlot(next);
      }
      this._emitChange();
    }
    return next;
  }

  nextPage() { return this.goToPage(this.currentPage + 1); }
  prevPage() { return this.goToPage(this.currentPage - 1); }
  scrollBy(dy) {
    if (!this.paginated) {
      this.viewport.scrollTop += dy;
      return this.viewport.scrollTop;
    }
    return dy > 20 ? this.nextPage() : dy < -20 ? this.prevPage() : this.currentPage;
  }

  registerFont() {}
  registerAsset() {}
  clearAssets() {}

  getMetrics() {
    const p = this.manifest?.pages?.[this.currentPage];
    const pw = p?.widthPx || this.width;
    const ph = p?.heightPx || this.height;
    return {
      pageWidth: pw,
      pageHeight: ph,
      renderWidth: Math.round(pw * this.currentScale * this.hidpiScale),
      renderHeight: Math.round(ph * this.currentScale * this.hidpiScale),
      scale: this.hidpiScale,
      zoom: this.currentScale,
      paginated: this.paginated,
      currentPage: this.currentPage,
      pageCount: this.manifest?.pageCount || 1,
      scrollY: Math.round(this.scrollY),
      documentHeight: this.paginated ? ph * (this.manifest?.pageCount || 1) : Math.round(this.documentHeight),
      title: this.manifest?.title || 'Exact Mode',
      backend: 'exact',
      copyStatus: this.copyStatus,
      theme: this.theme,
    };
  }

  getPages() {
    return (this.manifest?.pages || []).map((p) => ({
      page_index: p.index,
      start_y: 0,
      end_y: p.heightPx,
      sha256: p.sha256_1x,
      layout: p.layout,
    }));
  }

  getToc() {
    const seen = new Set();
    const out = [];
    for (const p of this.manifest?.pages || []) {
      const key = p.title || `Page ${p.index + 1}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ level: 1, text: key, pageIndex: p.index, y: 0 });
    }
    return out;
  }

  getSelectedText() { return this.selectedText; }

  clearSelection() {
    this.selection = null;
    this.selectedText = '';
    this._refreshVisibleSelections();
    this._emitChange();
  }

  hitTest(cssX, cssY) {
    const td = this.textCache.get(this.currentPage);
    if (!td) return { hit: false, cursor: 'default' };
    const pos = this._hitTestCluster(cssX / Math.max(0.01, this.currentScale), cssY / Math.max(0.01, this.currentScale), td);
    return pos ? { hit: true, cursor: 'text' } : { hit: false, cursor: 'default' };
  }

  async clickAt() { return { action: 'none' }; }

  getBackendInfo() {
    const hasPng = this._hasPngTiles();
    const isPdfSlim = Boolean(this.manifest) && !hasPng;
    const renderLabel = isPdfSlim
      ? 'Vector PDF (slim)'
      : (hasPng ? '1x-4x Lossless PNG' : 'Vector PDF');
    return {
      backend: 'exact',
      engine: _rustWasmMod
        ? `Mode 2 Exact + Rust/WASM (epub-core::mode2) + ${renderLabel} + perfect-freehand`
        : `Server Pre-Paginated (chrome-headless-shell) + ${renderLabel} + perfect-freehand`,
      tileFormat: this.manifest?.engine?.format || (isPdfSlim ? 'pdf' : (hasPng ? 'png' : 'pdf')),
      hasPngTiles: hasPng,
      bookId: this.bookId,
      viewMode: this.viewMode,
      wasmLoaded: Boolean(_rustWasmMod),
      pageCount: this.manifest?.pageCount || 0,
    };
  }

  _emitChange() {
    if (this.onChange && !this._destroyed) {
      this.onChange({
        metrics: this.getMetrics(),
        toc: this.getToc(),
        pages: this.getPages(),
        selectedText: this.getSelectedText(),
        url: this.currentUrl,
      });
    }
  }

  destroy() {
    this._destroyed = true;
    this.stopReadAloud();
    clearTimeout(this._formSaveTimer);
    clearTimeout(this._progressSaveTimer);
    clearTimeout(this._pdfTileScrollTimer);
    clearTimeout(this._pinchRenderTimer);
    clearTimeout(this._searchDebounceTimer);
    clearTimeout(this._toastTimer);
    if (this._inkRaf) cancelAnimationFrame(this._inkRaf);
    if (this._shapeRaf) cancelAnimationFrame(this._shapeRaf);
    if (this._selRaf) cancelAnimationFrame(this._selRaf);
    if (this._scrollRaf) cancelAnimationFrame(this._scrollRaf);
    this._scrollObserver?.disconnect();
    for (const slot of this._scrollSlots.values()) {
      this._disposeScrollSlot(slot);
    }
    this._scrollSlots.clear();
    this._resizeObserver?.disconnect();
    for (const vn of this._voiceNotes) {
      try { URL.revokeObjectURL(vn.url); } catch { /* ignore */ }
    }
    this._voiceNotes = [];
    for (const u of this._unsubs) u();
    this._unsubs = [];
    this.container.innerHTML = '';
  }
}
