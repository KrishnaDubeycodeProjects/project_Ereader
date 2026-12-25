/**
 * Blitz + Stylo + Taffy + Parley + Vello CPU Adapter wired to the unified 8-layer `OverlayHost`.
 *
 * Supplies the 4-method `IRenderEngine` contract directly from Rust/WASM exports:
 *   - `getPageSize()`
 *   - `getWordBoxes(pageIndex)`          -> `engine.get_page_geometry(pageIndex)`
 *   - `getSemanticsLinksForms(pageIndex)` -> `engine.get_page_overlay_meta(pageIndex)`
 *   - `resolveAnchor(anchor)`            -> `engine.find_anchor_page(anchor.quote)`
 */
import { OverlayHost } from '../overlay-host.js';

let _blitzInitPromise = null;
let _blitzMod = null;

async function ensureBlitz() {
  if (!_blitzInitPromise) {
    _blitzInitPromise = (async () => {
      const mod = await import('../../pkg/pro.js');
      await mod.default();
      _blitzMod = mod;
      return mod;
    })();
  }
  return _blitzInitPromise;
}

const DEFAULT_BLITZ_XHTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /><title>Blitz + Stylo + Taffy + Parley</title></head>
<body>
  <h1 id="sec-intro">Blitz + Stylo + Taffy + Parley</h1>
  <p>This chapter is laid out live inside <strong>WebAssembly</strong> using Servo's <em>html5ever</em> and <em>Stylo</em> CSS engine, <em>Taffy</em> box layout, <em>Parley</em> text shaping, and <em>Vello CPU</em> painting — with all 8 reader overlay layers running on top.</p>
  <div class="callout" style="break-inside: avoid;">
    <p><strong>Engine-Agnostic OverlayHost:</strong> Try dragging to select text, highlighting in color, drawing freehand pen ink (exact commit parity!), clicking <a href="#sec-interactive">the jump link</a>, or pressing <strong>A+</strong> to live-reflow while recovering your reading anchor.</p>
  </div>
  <h2>Structured Table &amp; List</h2>
  <ul>
    <li>Exact Parley word &amp; grapheme-cluster geometry exported via WASM</li>
    <li>Structured semantic screen-reader tree (headings, lists, tables)</li>
    <li>Live typography reflow powered by Stylo UA override stylesheets</li>
  </ul>
  <table>
    <thead><tr><th>Layer</th><th>Crate / Module</th><th>Role</th></tr></thead>
    <tbody>
      <tr><td>Parser</td><td>html5ever 0.40</td><td>HTML5/XHTML tree</td></tr>
      <tr><td>Style</td><td>Stylo 0.25</td><td>CSS cascade</td></tr>
      <tr><td>Layout</td><td>Taffy 0.16</td><td>Flex / Grid / Block</td></tr>
      <tr><td>Text</td><td>Parley 0.14</td><td>Shaping &amp; lines</td></tr>
    </tbody>
  </table>
  <h2 id="sec-interactive">Interactive Form Overlay</h2>
  <p>Enter a note below (rendered crisp inside <code>OverlayHost</code> form layer):</p>
  <p><input id="blitz-note" type="text" placeholder="Type inside Blitz workbook..." value="" style="width:260px;height:28px;" /></p>
  <p><button id="blitz-btn" value="Check">Check</button></p>
  <p>Adjusting <strong>A− / A+</strong> triggers live Stylo + Taffy + Parley re-layout and re-pagination while preserving your <code>SourceAnchor</code> across page shifts.</p>
  <blockquote>"Deterministic layout meets unified interactive overlays — one SDK contract across PDF, Open-KFX SVG, Blitz WASM, and Plan D."</blockquote>
</body>
</html>`;

/**
 * Injects a generalized capture-mask style so Blitz/Taffy reserves the EXACT layout box
 * for interactive controls while `OverlayHost` renders the single crisp live HTML control
 * on top (zero ghost text, zero double borders — works for every HTML/XHTML file).
 */
function injectFormMaskCss(rawHtml) {
  const maskStyle = '<style data-oh-mask="1">input,textarea,select,button{visibility:hidden!important;}</style>';
  if (/<\/head>/i.test(rawHtml)) return rawHtml.replace(/<\/head>/i, `${maskStyle}</head>`);
  return `${maskStyle}${rawHtml}`;
}

export class BlitzOverlayView {
  constructor(container, opts = {}) {
    this.container = container;
    this.onBack = opts.onBack || null;
    this.width = opts.width || 520;
    this.height = opts.height || 680;
    this.fontScale = 1.0;
    this.theme = opts.theme || 'light';
    this.engine = null;
    this.host = null;
    this.canvas = null;
    this._statusEl = null;
    this._pageEl = null;
    this._fontEl = null;
    this._searchInput = null;
  }

  async mount(xhtml = DEFAULT_BLITZ_XHTML) {
    this.container.innerHTML = '';
    const shell = document.createElement('div');
    shell.style.cssText = 'display:flex;flex-direction:column;gap:10px;align-items:center;padding:8px 12px 24px;';

    // Compact unified Blitz control bar
    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:6px;background:#0f172a;color:#f8fafc;padding:6px 10px;border-radius:8px;font:600 11.5px/1.2 system-ui,sans-serif;max-width:760px;';

    const mkBtn = (txt, fn, title = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = txt;
      if (title) b.title = title;
      b.style.cssText = 'padding:4px 8px;border-radius:4px;border:1px solid #334155;background:#1e293b;color:#f8fafc;cursor:pointer;font:600 11px/1.1 system-ui,sans-serif;';
      b.addEventListener('click', fn);
      return b;
    };

    const badge = document.createElement('span');
    badge.textContent = 'Blitz 0.3 + Stylo + Taffy + Parley';
    badge.style.cssText = 'color:#93c5fd;margin-right:4px;';

    const prevBtn = mkBtn('‹', () => this.goPage(this.engine.current_page() - 1), 'Previous page');
    this._pageEl = document.createElement('span');
    this._pageEl.textContent = '1/1';
    const nextBtn = mkBtn('›', () => this.goPage(this.engine.current_page() + 1), 'Next page');

    const aMinus = mkBtn('A−', () => this.setFontScale(Math.max(0.75, +(this.fontScale - 0.15).toFixed(2))), 'Shrink font & live reflow');
    this._fontEl = document.createElement('span');
    this._fontEl.textContent = '100%';
    const aPlus = mkBtn('A+', () => this.setFontScale(Math.min(1.85, +(this.fontScale + 0.15).toFixed(2))), 'Grow font & live reflow');

    const toolBtns = {};
    for (const [id, lbl] of [['select', 'Select'], ['highlight', 'HL'], ['pen', 'Pen'], ['rect', 'Rect'], ['ellipse', 'Oval'], ['underline', 'Line']]) {
      const tb = mkBtn(lbl, () => {
        this.host?.setTool(id);
        for (const [k, el] of Object.entries(toolBtns)) el.style.background = k === id ? '#2563eb' : '#1e293b';
      });
      toolBtns[id] = tb;
    }
    toolBtns.select.style.background = '#2563eb';

    const copyBtn = mkBtn('Copy', async () => {
      const txt = this.host?.selectedText || '';
      if (!txt) { this._setStatus('Select text first'); return; }
      try { await navigator.clipboard?.writeText?.(txt); } catch { /* ignore */ }
      this._setStatus(`Copied ${txt.length} chars`);
    });

    this._searchInput = document.createElement('input');
    this._searchInput.type = 'search';
    this._searchInput.placeholder = 'Find…';
    this._searchInput.style.cssText = 'width:88px;padding:3px 6px;border-radius:4px;border:1px solid #334155;background:#1e293b;color:#f8fafc;font:11px system-ui,sans-serif;';
    this._searchInput.addEventListener('input', () => this.runSearch(this._searchInput.value));

    const themeSel = document.createElement('select');
    themeSel.style.cssText = 'padding:3px 6px;border-radius:4px;border:1px solid #334155;background:#1e293b;color:#f8fafc;font:11px system-ui,sans-serif;';
    for (const t of ['light', 'sepia', 'dark', 'high-contrast']) {
      const o = document.createElement('option');
      o.value = t;
      o.textContent = t;
      if (t === this.theme) o.selected = true;
      themeSel.appendChild(o);
    }
    themeSel.addEventListener('change', () => {
      this.theme = themeSel.value;
      this.applyTypography(false);
    });

    const loadInput = document.createElement('input');
    loadInput.type = 'file';
    loadInput.accept = '.html,.xhtml,.htm';
    loadInput.style.display = 'none';
    loadInput.addEventListener('change', async () => {
      const f = loadInput.files?.[0];
      if (!f) return;
      const text = await f.text();
      this.engine.load_document(injectFormMaskCss(text), null, /\.xhtml$/i.test(f.name));
      this.engine.skip_pending_assets();
      this.renderCurrentPage();
      this._setStatus(`Loaded ${f.name} locally (0 server)`);
    });
    const openBtn = mkBtn('Open HTML', () => loadInput.click(), 'Load a local HTML/XHTML file directly into Blitz WASM');
    const backBtn = this.onBack ? mkBtn('Back to PDF', () => this.onBack()) : null;

    bar.append(badge, prevBtn, this._pageEl, nextBtn, aMinus, this._fontEl, aPlus,
      ...Object.values(toolBtns), copyBtn, this._searchInput, themeSel, openBtn, loadInput,
      ...(backBtn ? [backBtn] : []));

    this._statusEl = document.createElement('div');
    this._statusEl.style.cssText = 'font:11.5px/1.3 system-ui,sans-serif;color:#475569;min-height:16px;';
    this._statusEl.textContent = 'Initializing Blitz WASM…';

    const stage = document.createElement('div');
    shell.append(bar, this._statusEl, stage);
    this.container.appendChild(shell);

    const mod = await ensureBlitz();
    this.engine = new mod.EpubEngine();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.engine.set_viewport(this.width, this.height, dpr, 1.0);
    this.engine.set_paginated(true);
    this.engine.load_document(injectFormMaskCss(xhtml), 'https://epub.local/chapter.xhtml', false);
    this.engine.skip_pending_assets();
    this.engine.set_typography_prefs(this.fontScale, 1.5, 28, this.theme);

    const adapter = {
      getPageSize: () => ({ width: this.width, height: this.height }),
      getWordBoxes: (pi) => this.engine?.get_page_geometry?.(pi) || null,
      getSemanticsLinksForms: (pi) => this.engine?.get_page_overlay_meta?.(pi) || { links: [], forms: [], semantics: [] },
      resolveAnchor: (anchor) => (anchor?.quote ? this.engine.find_anchor_page(anchor.quote) : -1),
      onLink: (href) => {
        if (href?.startsWith('#')) {
          const hit = this.engine.click_at(0, 0);
          void hit;
          const targetId = href.slice(1);
          const toc = this.engine.get_toc() || [];
          const found = toc.find((t) => t.id === targetId);
          if (found && Number.isInteger(found.pageIndex)) {
            this.goPage(found.pageIndex);
            this._setStatus(`Jumped to #${targetId} (p.${found.pageIndex + 1})`);
            return;
          }
        }
        this._setStatus(`Link: ${href}`);
      },
    };

    this.host = new OverlayHost({
      container: stage,
      adapter,
      watermark: 'blitz-wasm • overlay-host-v1',
      onChange: (ev) => {
        if (ev.type === 'highlight') this._setStatus(`Highlighted "${ev.highlight.quote.slice(0, 28)}"`);
        else if (ev.type === 'ink') this._setStatus(`Ink saved (${ev.stroke.pts.length} pts, exact commit parity)`);
        else if (ev.type === 'selection' && ev.text) this._setStatus(`Selected ${ev.text.length} chars`);
      },
    });

    this.canvas = document.createElement('canvas');
    this.canvas.id = 'blitz-overlay-canvas';
    this.canvas.style.cssText = 'width:100%;height:100%;display:block;';
    this.host.surfaceLayer.appendChild(this.canvas);
    this.renderCurrentPage();
  }

  _setStatus(msg) {
    if (this._statusEl) this._statusEl.textContent = msg;
  }

  renderCurrentPage() {
    if (!this.engine || !this.canvas || !this.host) return;
    const pi = this.engine.current_page();
    const total = this.engine.page_count();
    this.engine.render_to_canvas(this.canvas.id);
    this.host.syncPage(pi, 1.0);
    if (this._pageEl) this._pageEl.textContent = `${pi + 1}/${total}`;
    if (this._fontEl) this._fontEl.textContent = `${Math.round(this.fontScale * 100)}%`;
    const words = this.host.wordData?.words?.length || 0;
    const links = this.host.overlayMeta?.links?.length || 0;
    const forms = this.host.overlayMeta?.forms?.length || 0;
    const sems = this.host.overlayMeta?.semantics?.length || 0;
    this._setStatus(`Blitz WASM p.${pi + 1}/${total} • ${words} words • ${links} links • ${forms} forms • ${sems} semantic nodes`);
  }

  goPage(idx) {
    if (!this.engine) return;
    const clamped = Math.max(0, Math.min(this.engine.page_count() - 1, idx));
    this.engine.go_to_page(clamped);
    this.renderCurrentPage();
  }

  setFontScale(scale) {
    this.fontScale = scale;
    this.applyTypography(true);
  }

  applyTypography(recoverAnchor = true) {
    if (!this.engine || !this.host) return;
    const anchor = recoverAnchor ? this.host.getActiveAnchor() : null;
    this.engine.set_typography_prefs(this.fontScale, 1.5, 28, this.theme);
    if (anchor?.quote) {
      const targetPage = this.engine.find_anchor_page(anchor.quote);
      if (targetPage >= 0) this.engine.go_to_page(targetPage);
    }
    this.renderCurrentPage();
    if (this._searchInput?.value?.trim()?.length >= 2) {
      this.runSearch(this._searchInput.value);
    }
    if (anchor?.quote) {
      this._setStatus(`${this._statusEl.textContent} • Anchor recovered`);
    }
  }

  runSearch(q) {
    if (!this.engine || !this.host) return;
    const needle = String(q || '').trim().toLowerCase();
    const pi = this.engine.current_page();
    if (needle.length < 2) {
      this.host.setSearchRects(pi, []);
      return;
    }
    const geom = this.engine.get_page_geometry(pi);
    const hits = [];
    for (const w of geom?.words || []) {
      if (String(w.t || '').toLowerCase().includes(needle)) {
        hits.push([w.r[0] / this.width, w.r[1] / this.height, w.r[2] / this.width, w.r[3] / this.height]);
      }
    }
    this.host.setSearchRects(pi, hits);
    this._setStatus(`Search "${needle}": ${hits.length} hit(s) on p.${pi + 1}`);
  }
}
