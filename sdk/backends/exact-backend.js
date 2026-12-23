import { getStroke } from '../../mode2-poc/node_modules/perfect-freehand/dist/esm/index.mjs';

/**
 * Mode 2 Exact / Pre-Paginated Client Viewer (Zero Browser-Specific Formatting Hacks).
 *
 * Renders server-pre-paginated artifacts from the authenticated streaming gateway:
 *   - <img> WebP 1x -> 2x HiDPI swap (stays safely below iOS Safari 16.7M px / 384 MB canvas caps)
 *   - Aligned invisible DOM text layer from `0001.text.json` (native select, copy quota, Ctrl+F, A11y)
 *   - Normalized [0..1] SVG stylus ink layer powered by `perfect-freehand` (Safari 18.2+ coalesced events)
 *   - Subtle visible forensic watermark overlay (defense-in-depth alongside server headers)
 *   - Lazy sidebar thumbnail strip + `getCurrentAnchor()` bridge back to Mode 1 (Plan D)
 *   - Optional PDF.js Range-206 mode toggle using `mode2-poc/node_modules/pdfjs-dist`
 */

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

let exactStyleInjected = false;
function injectExactStyles() {
  if (exactStyleInjected || typeof document === 'undefined') return;
  exactStyleInjected = true;
  const st = document.createElement('style');
  st.id = 'exact-backend-styles';
  st.textContent = `
    .exact-shell { position: relative; width: 100%; height: 100%; display: flex; flex-direction: column; background: #e8e6e0; overflow: hidden; user-select: none; }
    .exact-topbar { display: flex; align-items: center; gap: 6px; padding: 4px 8px; background: #1e293b; color: #f8fafc; font: 11px/1.2 system-ui, sans-serif; flex-shrink: 0; }
    .exact-topbar button, .exact-topbar select { font: 11px system-ui, sans-serif; padding: 2px 6px; border-radius: 4px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; cursor: pointer; }
    .exact-topbar button.active { background: #2563eb; border-color: #60a5fa; }
    .exact-body { position: relative; flex: 1; display: flex; overflow: hidden; min-height: 0; }
    .exact-thumbs { width: 88px; overflow-y: auto; background: #d6d3cb; padding: 6px; display: flex; flex-direction: column; gap: 6px; flex-shrink: 0; }
    .exact-thumbs.hidden { display: none; }
    .exact-thumb { border: 2px solid transparent; border-radius: 3px; cursor: pointer; background: #fff; padding: 2px; text-align: center; font: 10px system-ui, sans-serif; color: #334155; }
    .exact-thumb.active { border-color: #2563eb; }
    .exact-thumb img { width: 100%; display: block; border-radius: 2px; }
    .exact-viewport { position: relative; flex: 1; overflow: auto; display: flex; align-items: flex-start; justify-content: center; padding: 12px; overscroll-behavior-x: contain; }
    .exact-page-box { position: relative; background: #fcfaf5; box-shadow: 0 2px 12px rgba(0,0,0,0.18); flex-shrink: 0; transform-origin: top center; contain: layout style paint; }
    .exact-page-img { display: block; width: 100%; height: 100%; object-fit: contain; pointer-events: none; -webkit-user-drag: none; }
    .exact-text-layer { position: absolute; inset: 0; overflow: hidden; pointer-events: auto; user-select: text; -webkit-user-select: text; }
    .exact-word { position: absolute; color: transparent; -webkit-text-fill-color: transparent; white-space: pre; line-height: 1; transform-origin: 0 0; cursor: text; }
    .exact-word::selection { background: rgba(37, 99, 235, 0.28); color: transparent; }
    .exact-ink-layer { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; touch-action: auto; }
    .exact-ink-layer.drawing { pointer-events: auto; touch-action: none; cursor: crosshair; }
    .exact-watermark { position: absolute; inset: 0; pointer-events: none; display: flex; align-items: flex-end; justify-content: center; padding: 6px; font: 9px/1 monospace; color: rgba(30, 41, 59, 0.34); letter-spacing: 0.04em; overflow: hidden; }
    .exact-pdf-canvas { display: block; max-width: 100%; box-shadow: 0 2px 12px rgba(0,0,0,0.18); background: #fff; }
    .exact-sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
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
    this.zoom = options.zoom || 1.0;
    this.paginated = true;
    this.onChange = options.onChange || null;
    this.onExternalLink = options.onExternalLink || null;
    this.onSwitchMode = options.onSwitchMode || null;

    this.books = [];
    this.bookId = options.bookId || null;
    this.manifest = null;
    this.pageMap = null;
    this.currentPage = 0;
    this.inkActive = false;
    this.viewMode = 'tiles'; // 'tiles' | 'pdf'
    this.thumbsOpen = false;
    this.strokesByPage = new Map(); // pageIndex -> [{ color, widthNorm, pts }]
    this.activeStroke = null;
    this.textCache = new Map(); // pageIndex -> text.json
    this.lruPages = []; // keeps max 5 decoded pages
    this.currentUrl = '';
    this.selectedText = '';
    this.copyStatus = '';
    this._unsubs = [];
    this._pdfDoc = null;

    this._buildDom();
    this._bindEvents();
  }

  _buildDom() {
    this.container.innerHTML = '';
    this.shell = document.createElement('div');
    this.shell.className = 'exact-shell';

    this.topbar = document.createElement('div');
    this.topbar.className = 'exact-topbar';

    this.bookSelect = document.createElement('select');
    this.bookSelect.setAttribute('aria-label', 'Pre-paginated book');
    this.topbar.appendChild(this.bookSelect);

    this.thumbBtn = document.createElement('button');
    this.thumbBtn.type = 'button';
    this.thumbBtn.textContent = 'Thumbs';
    this.topbar.appendChild(this.thumbBtn);

    this.inkBtn = document.createElement('button');
    this.inkBtn.type = 'button';
    this.inkBtn.textContent = 'Ink';
    this.topbar.appendChild(this.inkBtn);

    this.clearInkBtn = document.createElement('button');
    this.clearInkBtn.type = 'button';
    this.clearInkBtn.textContent = 'Clear Ink';
    this.topbar.appendChild(this.clearInkBtn);

    this.pdfBtn = document.createElement('button');
    this.pdfBtn.type = 'button';
    this.pdfBtn.textContent = 'Vector (PDF.js)';
    this.pdfBtn.title = 'Switch from raster WebP tiles to razor-sharp vector PDF.js rendering';
    this.topbar.appendChild(this.pdfBtn);

    this.body = document.createElement('div');
    this.body.className = 'exact-body';

    this.thumbsEl = document.createElement('aside');
    this.thumbsEl.className = 'exact-thumbs hidden';
    this.thumbsEl.setAttribute('aria-label', 'Page thumbnails');

    this.viewport = document.createElement('div');
    this.viewport.className = 'exact-viewport';

    this.pageBox = document.createElement('div');
    this.pageBox.className = 'exact-page-box';

    this.pageImg = document.createElement('img');
    this.pageImg.className = 'exact-page-img';
    this.pageImg.decoding = 'async';
    this.pageImg.draggable = false;

    this.textLayer = document.createElement('div');
    this.textLayer.className = 'exact-text-layer';

    this.inkSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.inkSvg.setAttribute('class', 'exact-ink-layer');
    this.inkSvg.setAttribute('viewBox', '0 0 1 1');
    this.inkSvg.setAttribute('preserveAspectRatio', 'none');

    this.watermarkEl = document.createElement('div');
    this.watermarkEl.className = 'exact-watermark';

    this.pdfCanvas = document.createElement('canvas');
    this.pdfCanvas.className = 'exact-pdf-canvas';
    this.pdfCanvas.style.display = 'none';

    this.announcer = document.createElement('div');
    this.announcer.className = 'exact-sr-only';
    this.announcer.setAttribute('aria-live', 'polite');

    this.pageBox.append(this.pageImg, this.textLayer, this.inkSvg, this.watermarkEl);
    this.viewport.append(this.pageBox, this.pdfCanvas);
    this.body.append(this.thumbsEl, this.viewport);
    this.shell.append(this.topbar, this.body, this.announcer);
    this.container.appendChild(this.shell);
  }

  _bindEvents() {
    const on = (el, type, fn, opts) => {
      el.addEventListener(type, fn, opts);
      this._unsubs.push(() => el.removeEventListener(type, fn, opts));
    };

    on(this.bookSelect, 'change', async () => {
      if (this.bookSelect.value) await this.loadBook(this.bookSelect.value);
    });
    on(this.thumbBtn, 'click', () => {
      this.thumbsOpen = !this.thumbsOpen;
      this.thumbsEl.classList.toggle('hidden', !this.thumbsOpen);
      this.thumbBtn.classList.toggle('active', this.thumbsOpen);
      if (this.thumbsOpen) this._populateThumbs();
    });
    on(this.inkBtn, 'click', () => {
      this.inkActive = !this.inkActive;
      this.inkBtn.classList.toggle('active', this.inkActive);
      this.inkSvg.classList.toggle('drawing', this.inkActive);
    });
    on(this.clearInkBtn, 'click', () => {
      this.strokesByPage.delete(this.currentPage);
      this._renderInk();
      this._persistInk();
      this._emitChange();
    });
    on(this.pdfBtn, 'click', async () => {
      this.viewMode = this.viewMode === 'tiles' ? 'pdf' : 'tiles';
      this.pdfBtn.classList.toggle('active', this.viewMode === 'pdf');
      await this.render();
      this._emitChange();
    });

    // Stylus/mouse freehand ink capture using coalesced events (Safari 18.2+ fallback)
    on(this.inkSvg, 'pointerdown', (e) => {
      if (!this.inkActive) return;
      e.preventDefault();
      this.inkSvg.setPointerCapture?.(e.pointerId);
      const pt = this._normPoint(e);
      this.activeStroke = { color: '#1d4ed8', widthNorm: 0.006, pts: [pt] };
      const list = this.strokesByPage.get(this.currentPage) || [];
      list.push(this.activeStroke);
      this.strokesByPage.set(this.currentPage, list);
      this._renderInk();
    });
    on(this.inkSvg, 'pointermove', (e) => {
      if (!this.activeStroke || !this.inkActive) return;
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      for (const ev of events) {
        this.activeStroke.pts.push(this._normPoint(ev));
      }
      this._renderInk();
    });
    const endStroke = () => {
      if (!this.activeStroke) return;
      this.activeStroke = null;
      this._persistInk();
      this._emitChange();
    };
    on(this.inkSvg, 'pointerup', endStroke);
    on(this.inkSvg, 'pointercancel', endStroke);

    // Selection + copy tracking against server 10% quota
    on(document, 'selectionchange', () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) return;
      if (this.textLayer.contains(sel.anchorNode)) {
        this.selectedText = sel.toString();
        this._emitChange();
      }
    });
    on(this.textLayer, 'copy', async (e) => {
      const text = window.getSelection()?.toString() || '';
      if (!text || !this.bookId) return;
      e.preventDefault();
      const allowed = await this._checkCopyQuota(text.length);
      if (allowed && e.clipboardData) {
        e.clipboardData.setData('text/plain', text);
      }
    });
  }

  _normPoint(e) {
    const r = this.inkSvg.getBoundingClientRect();
    const u = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
    const v = Math.max(0, Math.min(1, (e.clientY - r.top) / Math.max(1, r.height)));
    const p = typeof e.pressure === 'number' && e.pressure > 0 ? +e.pressure.toFixed(3) : 0.5;
    return [+u.toFixed(5), +v.toFixed(5), p];
  }

  _storageKey() {
    return `mode2-ink:${this.bookId || 'default'}`;
  }

  _loadInkFromStorage() {
    this.strokesByPage.clear();
    try {
      const raw = localStorage.getItem(this._storageKey());
      if (!raw) return;
      const obj = JSON.parse(raw);
      for (const [pg, strokes] of Object.entries(obj)) {
        this.strokesByPage.set(Number(pg), strokes);
      }
    } catch {
      // ignore storage errors
    }
  }

  _persistInk() {
    try {
      const obj = {};
      for (const [pg, strokes] of this.strokesByPage.entries()) obj[pg] = strokes;
      localStorage.setItem(this._storageKey(), JSON.stringify(obj));
    } catch {
      // ignore storage errors
    }
  }

  async _checkCopyQuota(charLen) {
    try {
      const resp = await fetch(`/api/books/${encodeURIComponent(this.bookId)}/events/copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chars: charLen }),
      });
      if (!resp.ok) {
        const j = await resp.json().catch(() => ({}));
        this.copyStatus = `Copy blocked (quota ${j.used || 0}/${j.limit || 0} chars)`;
        this._emitChange();
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async init() {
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
      opt.textContent = `${b.bookId} (${b.pageCount}p)`;
      this.bookSelect.appendChild(opt);
    }
    const initial = this.bookId || (this.books[0] && this.books[0].bookId);
    if (initial) {
      this.bookSelect.value = initial;
      await this.loadBook(initial);
    }
  }

  async loadBook(bookId) {
    this.bookId = bookId;
    this.currentUrl = `/api/books/${encodeURIComponent(bookId)}/manifest`;
    const r = await fetch(this.currentUrl);
    if (!r.ok) throw new Error(`Failed loading Mode 2 manifest for ${bookId}: HTTP ${r.status}`);
    this.manifest = await r.json();
    this.textCache.clear();
    this.lruPages = [];
    this._pdfDoc = null;
    this.currentPage = 0;
    this._loadInkFromStorage();

    try {
      const pm = await fetch(this.manifest.pageMapUrl);
      this.pageMap = pm.ok ? await pm.json() : null;
    } catch {
      this.pageMap = null;
    }

    if (this.thumbsOpen) this._populateThumbs();
    await this.render();
    this._emitChange();
  }

  async loadUrl(_url) {
    if (!this.manifest) await this.init();
  }

  async loadSource(_content, _opts) {
    // Mode 2 renders pre-paginated gateway books; reload current manifest if needed.
    if (!this.manifest) await this.init();
  }

  _populateThumbs() {
    if (!this.manifest) return;
    this.thumbsEl.innerHTML = '';
    for (const p of this.manifest.pages) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `exact-thumb${p.index === this.currentPage ? ' active' : ''}`;
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = `Page ${p.index + 1}`;
      img.src = p.thumbUrl;
      const lbl = document.createElement('span');
      lbl.textContent = p.printLabel || String(p.index + 1);
      btn.append(img, lbl);
      btn.addEventListener('click', () => this.goToPage(p.index));
      this.thumbsEl.appendChild(btn);
    }
  }

  async _renderPdfPage(pageMeta) {
    this.pageBox.style.display = 'none';
    this.pdfCanvas.style.display = 'block';
    if (!this._pdfDoc) {
      const pdfjsLib = await import('../../mode2-poc/node_modules/pdfjs-dist/build/pdf.mjs');
      pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
        '../../mode2-poc/node_modules/pdfjs-dist/build/pdf.worker.mjs',
        import.meta.url,
      ).href;
      this._pdfDoc = await pdfjsLib.getDocument({
        url: this.manifest.pdfUrl,
        disableStream: false,
        disableAutoFetch: true,
      }).promise;
    }
    const pdfNum = Math.min(this._pdfDoc.numPages, Math.max(1, pageMeta.index + 1));
    const page = await this._pdfDoc.getPage(pdfNum);
    const baseVp = page.getViewport({ scale: 1.0 });
    const cssW = Math.round(pageMeta.widthPx * this.zoom);
    const rawScale = cssW / baseVp.width;
    // Clamp DPR to stay strictly under iOS Safari's 16,777,216 px canvas limit
    const cssH = baseVp.height * rawScale;
    const safeDpr = Math.min(this.hidpiScale, Math.sqrt(16777216 / Math.max(1, cssW * cssH)), 2.5);
    const vp = page.getViewport({ scale: rawScale * safeDpr });
    this.pdfCanvas.width = Math.round(vp.width);
    this.pdfCanvas.height = Math.round(vp.height);
    this.pdfCanvas.style.width = `${Math.round(cssW)}px`;
    this.pdfCanvas.style.height = `${Math.round(cssH)}px`;
    await page.render({ canvasContext: this.pdfCanvas.getContext('2d'), viewport: vp }).promise;
  }

  async render() {
    if (!this.manifest || !this.manifest.pages.length) return;
    const pageMeta = this.manifest.pages[this.currentPage] || this.manifest.pages[0];

    if (this.viewMode === 'pdf') {
      await this._renderPdfPage(pageMeta);
      return;
    }

    this.pdfCanvas.style.display = 'none';
    this.pageBox.style.display = 'block';

    const w = Math.round(pageMeta.widthPx * this.zoom);
    const h = Math.round(pageMeta.heightPx * this.zoom);
    this.pageBox.style.width = `${w}px`;
    this.pageBox.style.height = `${h}px`;

    // Default to 2x supersampled WebP for crisp text edges (use 1x only if explicitly requested).
    const use2x = this.prefer1x ? (this.zoom * this.hidpiScale > 1.25) : true;
    this.pageImg.src = (use2x && pageMeta.webp2xUrl) ? pageMeta.webp2xUrl : pageMeta.webp1xUrl;
    this.pageImg.alt = `${this.manifest.title} page ${pageMeta.index + 1}`;
    this.watermarkEl.textContent = this.manifest.watermark || '';

    // LRU tracking (max 5 active text layers)
    this.lruPages = [pageMeta.index, ...this.lruPages.filter((i) => i !== pageMeta.index)];
    while (this.lruPages.length > 5) {
      const evict = this.lruPages.pop();
      this.textCache.delete(evict);
    }

    let textData = this.textCache.get(pageMeta.index);
    if (!textData) {
      const tr = await fetch(pageMeta.textUrl);
      if (tr.ok) {
        textData = await tr.json();
        this.textCache.set(pageMeta.index, textData);
      }
    }
    this._renderTextLayer(textData);
    this._renderInk();

    // Update active thumbnail & polite aria-live announcement
    for (const [idx, el] of Array.from(this.thumbsEl.children).entries()) {
      el.classList.toggle('active', idx === this.currentPage);
    }
    this.announcer.textContent = `Page ${this.currentPage + 1} of ${this.manifest.pageCount}`;
  }

  _renderTextLayer(textData) {
    this.textLayer.innerHTML = '';
    if (!textData) return;
    this.textLayer.dir = textData.dir || 'ltr';
    const frag = document.createDocumentFragment();
    for (const w of textData.words || []) {
      const [x, y, bw, bh, str] = w;
      const span = document.createElement('span');
      span.className = 'exact-word';
      span.textContent = str;
      span.style.left = `${x * 100}%`;
      span.style.top = `${y * 100}%`;
      span.style.width = `${Math.max(0.001, bw) * 100}%`;
      span.style.height = `${Math.max(0.001, bh) * 100}%`;
      span.style.fontSize = `${Math.max(6, bh * (this.manifest.pages[this.currentPage]?.heightPx || 680) * this.zoom * 0.85)}px`;
      frag.appendChild(span);
    }
    // Preserve EPUB figure alt-text for assistive technologies (EU EAA)
    for (const fig of textData.figures || []) {
      if (!fig.alt) continue;
      const sr = document.createElement('span');
      sr.className = 'exact-sr-only';
      sr.setAttribute('role', 'img');
      sr.setAttribute('aria-label', fig.alt);
      sr.textContent = fig.alt;
      frag.appendChild(sr);
    }
    this.textLayer.appendChild(frag);
  }

  _renderInk() {
    while (this.inkSvg.firstChild) this.inkSvg.removeChild(this.inkSvg.firstChild);
    const strokes = this.strokesByPage.get(this.currentPage) || [];
    for (const s of strokes) {
      if (!s.pts || !s.pts.length) continue;
      const outline = getStroke(s.pts, {
        size: s.widthNorm || 0.006,
        thinning: 0.5,
        smoothing: 0.5,
        streamline: 0.5,
        simulatePressure: false,
      });
      const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      pathEl.setAttribute('d', getSvgPathFromStroke(outline));
      pathEl.setAttribute('fill', s.color || '#1d4ed8');
      pathEl.setAttribute('fill-opacity', '0.88');
      pathEl.setAttribute('data-stroke-pts', String(s.pts.length));
      this.inkSvg.appendChild(pathEl);
    }
  }

  getInkStrokes() {
    return this.strokesByPage.get(this.currentPage) || [];
  }

  getCurrentAnchor() {
    const entry = this.pageMap?.pages?.[this.currentPage];
    return entry || { pageIndex: this.currentPage, spineHref: '', sectionId: '' };
  }

  setViewport(width, height, hidpiScale = this.hidpiScale, zoom = this.zoom) {
    this.width = width;
    this.height = height;
    this.hidpiScale = hidpiScale;
    this.zoom = zoom;
    this.render().then(() => this._emitChange());
  }

  setZoom(zoom) {
    this.setViewport(this.width, this.height, this.hidpiScale, zoom);
  }

  setPaginated(paginated) {
    this.paginated = Boolean(paginated);
    this._emitChange();
  }

  goToPage(pageIndex) {
    if (!this.manifest) return 0;
    const next = Math.max(0, Math.min(this.manifest.pageCount - 1, Math.floor(pageIndex)));
    this.currentPage = next;
    this.render().then(() => this._emitChange());
    return next;
  }

  nextPage() { return this.goToPage(this.currentPage + 1); }
  prevPage() { return this.goToPage(this.currentPage - 1); }
  scrollBy(dy) { return dy > 20 ? this.nextPage() : dy < -20 ? this.prevPage() : this.currentPage; }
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
      renderWidth: Math.round(pw * this.zoom * this.hidpiScale),
      renderHeight: Math.round(ph * this.zoom * this.hidpiScale),
      scale: this.hidpiScale,
      zoom: this.zoom,
      paginated: true,
      currentPage: this.currentPage,
      pageCount: this.manifest?.pageCount || 1,
      scrollY: 0,
      documentHeight: ph * (this.manifest?.pageCount || 1),
      title: this.manifest?.title || 'Exact Mode',
      backend: 'exact',
      copyStatus: this.copyStatus,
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
    window.getSelection()?.removeAllRanges();
    this.selectedText = '';
    this._emitChange();
  }
  hitTest() { return { hit: false, cursor: 'default' }; }
  async clickAt() { return { action: 'none' }; }

  getBackendInfo() {
    return {
      backend: 'exact',
      engine: 'Server Pre-Paginated (chrome-headless-shell) + perfect-freehand + PDF.js',
      bookId: this.bookId,
      viewMode: this.viewMode,
      wasmLoaded: false,
      pageCount: this.manifest?.pageCount || 0,
    };
  }

  _emitChange() {
    if (this.onChange) {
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
    for (const u of this._unsubs) u();
    this._unsubs = [];
    this.container.innerHTML = '';
  }
}
