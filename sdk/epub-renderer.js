import initWasm, { EpubEngine } from '../pkg/pro.js';

let wasmInitPromise = null;

/**
 * Ensures the underlying WebAssembly engine is initialized once.
 * @param {string | URL | Request | BufferSource | WebAssembly.Module} [wasmInput]
 */
export async function ensureWasmReady(wasmInput) {
  if (!wasmInitPromise) {
    wasmInitPromise = wasmInput ? initWasm(wasmInput) : initWasm();
  }
  return wasmInitPromise;
}

/**
 * High-level, reusable E-Publication Reader SDK wrapping the Blitz + Vello CPU WASM engine.
 */
export class EpubReader {
  /**
   * @param {Object} options
   * @param {HTMLCanvasElement | string} options.canvas Target canvas element or CSS selector.
   * @param {number} [options.width=520] Logical CSS page width.
   * @param {number} [options.height=680] Logical CSS page height.
   * @param {number} [options.hidpiScale] Device pixel ratio override (defaults to window.devicePixelRatio || 1).
   * @param {number} [options.zoom=1.0] Optical zoom level (preserves line breaks and pagination).
   * @param {boolean} [options.paginated=true] Enable line-aware deterministic pagination.
   * @param {(url: string) => Promise<Uint8Array>} [options.assetFetcher] Custom asset fetcher for EPUB archives/virtual FS.
   * @param {(state: Object) => void} [options.onChange] Called after document load, navigation, page turn, or selection change.
   * @param {(href: string) => void} [options.onExternalLink] Called when user clicks an external http(s) link.
   */
  constructor(options = {}) {
    const canvas =
      typeof options.canvas === 'string'
        ? document.querySelector(options.canvas)
        : options.canvas;
    if (!(canvas instanceof HTMLCanvasElement)) {
      throw new Error('EpubReader requires a valid <canvas> element or selector.');
    }

    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.width = options.width !== undefined ? options.width : (canvas.width || 520);
    this.height = options.height !== undefined ? options.height : (canvas.height || 680);
    this.hidpiScale = options.hidpiScale !== undefined ? options.hidpiScale : 1.0;
    this.zoom = options.zoom !== undefined ? options.zoom : 1.0;
    this.paginated = options.paginated !== undefined ? options.paginated : true;
    this.assetFetcher = options.assetFetcher !== undefined ? options.assetFetcher : defaultFetchBytes;
    this.onChange = options.onChange !== undefined ? options.onChange : null;
    this.onExternalLink = options.onExternalLink !== undefined ? options.onExternalLink : null;

    this.engine = new EpubEngine();
    this.engine.set_viewport(this.width, this.height, this.hidpiScale, this.zoom);
    this.engine.set_paginated(this.paginated);

    this.currentUrl = 'https://epub.local/chapter.xhtml';
    this._dragging = false;
    this._moved = false;
    this._downX = 0;
    this._downY = 0;
    this._unsubs = [];

    this._bindCanvasEvents();
  }

  /**
   * Loads an HTML/XHTML e-publication chapter from a URL and fetches all
   * referenced stylesheets, images, and fonts into the WASM asset store.
   * @param {string} url
   */
  async loadUrl(url) {
    const resolved = new URL(url, window.location.href).href;
    const response = await fetch(resolved);
    if (!response.ok) {
      throw new Error(`Failed to load chapter ${resolved}: HTTP ${response.status}`);
    }
    const content = await response.text();
    const isXhtml = /\.xhtml(\?|#|$)/i.test(resolved) || content.trimStart().startsWith('<?xml');
    await this.loadSource(content, { baseUrl: resolved, isXhtml });
  }

  /**
   * Loads raw HTML or XHTML content directly into the WASM engine and resolves
   * any referenced external assets.
   * @param {string} content
   * @param {Object} [opts]
   * @param {string} [opts.baseUrl]
   * @param {boolean} [opts.isXhtml=false]
   * @param {boolean} [opts.fetchPending=true]
   */
  async loadSource(content, opts = {}) {
    const baseUrl =
      opts.baseUrl !== undefined
        ? opts.baseUrl
        : (this.currentUrl || window.location.href);
    const isXhtml = opts.isXhtml !== undefined ? opts.isXhtml : false;
    const fetchPending = opts.fetchPending !== undefined ? opts.fetchPending : true;

    this.currentUrl = baseUrl;
    this.engine.load_document(content, baseUrl, isXhtml);

    if (fetchPending) {
      await this._resolvePendingAssets();
    } else {
      this.engine.skip_pending_assets();
    }

    this.render();
    this._emitChange();
  }

  async _resolvePendingAssets() {
    // Loop in case loaded CSS stylesheets declare @import or @font-face sub-resources
    for (let round = 0; round < 5; round++) {
      const pending = this.engine.get_pending_assets() || [];
      if (!pending.length) break;

      const fetched = await Promise.all(
        pending.map(async (assetUrl) => {
          try {
            const bytes = await this.assetFetcher(assetUrl);
            return { assetUrl, bytes, error: null };
          } catch (err) {
            return { assetUrl, bytes: null, error: String(err) };
          }
        }),
      );

      for (const item of fetched) {
        if (item.error !== null) {
          this.engine.fail_asset(item.assetUrl, item.error);
        } else {
          this.engine.provide_asset(item.assetUrl, item.bytes);
        }
      }
    }
    this.engine.resolve_layout();
  }

  /** Registers an extra .ttf / .woff2 font into the isolated WASM font store. */
  registerFont(bytes) {
    this.engine.register_font(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  }

  /** Pre-registers an asset (CSS, image, font) before calling loadSource. */
  registerAsset(url, bytes) {
    const resolved = new URL(url, this.currentUrl || window.location.href).href;
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.engine.register_asset(url, data);
    this.engine.register_asset(resolved, data);
  }

  /** Clears all cached assets and pending fetch requests in the WASM engine. */
  clearAssets() {
    this.engine.clear_assets();
  }

  /** Renders the active page/scroll offset onto the bound <canvas>. */
  render() {
    const metrics = this.getMetrics();
    const rgba = this.engine.render_rgba();
    const rw = metrics.renderWidth;
    const rh = metrics.renderHeight;

    if (this.canvas.width !== rw) this.canvas.width = rw;
    if (this.canvas.height !== rh) this.canvas.height = rh;

    const imageData = new ImageData(new Uint8ClampedArray(rgba), rw, rh);
    this.ctx.putImageData(imageData, 0, 0);
  }

  /** Updates viewport dimensions, HiDPI scale, and optical zoom without changing reflow. */
  setViewport(width, height, hidpiScale = this.hidpiScale, zoom = this.zoom) {
    this.width = width;
    this.height = height;
    this.hidpiScale = hidpiScale;
    this.zoom = zoom;
    this.engine.set_viewport(width, height, hidpiScale, zoom);
    this.render();
    this._emitChange();
  }

  /** Sets optical zoom while preserving line breaks and pagination boundaries. */
  setZoom(zoom) {
    this.setViewport(this.width, this.height, this.hidpiScale, zoom);
  }

  setPaginated(paginated) {
    this.paginated = Boolean(paginated);
    this.engine.set_paginated(this.paginated);
    this.render();
    this._emitChange();
  }

  goToPage(pageIndex) {
    const idx = this.engine.go_to_page(pageIndex);
    this.paginated = true;
    this.render();
    this._emitChange();
    return idx;
  }

  nextPage() {
    const idx = this.engine.next_page();
    this.paginated = true;
    this.render();
    this._emitChange();
    return idx;
  }

  prevPage() {
    const idx = this.engine.prev_page();
    this.paginated = true;
    this.render();
    this._emitChange();
    return idx;
  }

  scrollBy(dy) {
    if (this.paginated) {
      if (dy > 20) return this.nextPage();
      if (dy < -20) return this.prevPage();
      return this.engine.current_page();
    }
    const y = this.engine.scroll_by(dy);
    this.render();
    this._emitChange();
    return y;
  }

  getMetrics() {
    return this.engine.get_metrics();
  }

  getPages() {
    return this.engine.get_pages();
  }

  getToc() {
    return this.engine.get_toc();
  }

  getSelectedText() {
    const text = this.engine.get_selected_text();
    return text !== undefined && text !== null ? text : '';
  }

  clearSelection() {
    this.engine.clear_text_selection();
    this.render();
    this._emitChange();
  }

  hitTest(cssX, cssY) {
    return this.engine.hit_test(cssX, cssY);
  }

  async clickAt(cssX, cssY) {
    const res = this.engine.click_at(cssX, cssY);
    if (res && res.action === 'fragment') {
      this.render();
      this._emitChange();
    } else if (res && res.action === 'navigate' && res.href) {
      await this._handleNavigation(res.href);
    }
    return res;
  }

  async _handleNavigation(href) {
    const targetUrl = new URL(href, this.currentUrl);
    const currentOrigin = new URL(this.currentUrl, window.location.href).origin;
    if (targetUrl.origin === currentOrigin && targetUrl.protocol.startsWith('http')) {
      await this.loadUrl(targetUrl.href);
    } else if (this.onExternalLink) {
      this.onExternalLink(targetUrl.href);
    }
  }

  _canvasCssCoords(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    return {
      x: ((clientX - rect.left) / rect.width) * this.width,
      y: ((clientY - rect.top) / rect.height) * this.height,
    };
  }

  _bindCanvasEvents() {
    const listen = (target, type, handler, opts) => {
      target.addEventListener(type, handler, opts);
      this._unsubs.push(() => target.removeEventListener(type, handler, opts));
    };

    listen(this.canvas, 'mousedown', (e) => {
      if (e.button !== 0) return;
      const { x, y } = this._canvasCssCoords(e.clientX, e.clientY);
      this._dragging = true;
      this._moved = false;
      this._downX = x;
      this._downY = y;
      this.engine.start_text_selection(x, y);
    });

    listen(window, 'mousemove', (e) => {
      const { x, y } = this._canvasCssCoords(e.clientX, e.clientY);
      if (this._dragging) {
        const dist = Math.hypot(x - this._downX, y - this._downY);
        if (dist >= 4) {
          this._moved = true;
          if (this.engine.extend_text_selection(x, y)) {
            this.render();
            this._emitChange();
          }
        }
        return;
      }

      if (e.target === this.canvas) {
        const hit = this.engine.hit_test(x, y);
        this.canvas.style.cursor = (hit && hit.cursor) || 'default';
      }
    });

    listen(window, 'mouseup', async (e) => {
      if (!this._dragging) return;
      this._dragging = false;
      const { x, y } = this._canvasCssCoords(e.clientX, e.clientY);
      if (!this._moved) {
        this.engine.clear_text_selection();
        const res = await this.clickAt(x, y);
        if (res && res.action === 'none') {
          this.render();
          this._emitChange();
        }
      }
    });

    listen(
      this.canvas,
      'wheel',
      (e) => {
        e.preventDefault();
        this.scrollBy(e.deltaY);
      },
      { passive: false },
    );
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

  getBackendInfo() {
    return {
      backend: 'blitz',
      engine: 'Blitz + Vello CPU',
      wasmLoaded: true,
    };
  }

  destroy() {
    for (const unsub of this._unsubs) {
      unsub();
    }
    this._unsubs = [];
    this.engine.free();
  }
}

async function defaultFetchBytes(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url}`);
  }
  const buf = await response.arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * Drop-in factory to initialize the selected backend (`'blitz'` default, or `'dom'` Plan D)
 * and create a reader instance. When `options.backend === 'dom'`, the 9.8 MB Blitz WASM
 * module is NOT initialized.
 */
export async function createEpubReader(options) {
  if (options && options.backend === 'exact') {
    const { ExactEpubReader } = await import('./backends/exact-backend.js');
    const reader = new ExactEpubReader(options);
    await reader.init();
    return reader;
  }
  if (options && options.backend === 'dom') {
    const { DomEpubReader, ensureDomWasmReady } = await import('./backends/dom-backend.js');
    await ensureDomWasmReady(options.wasmInput);
    return new DomEpubReader(options);
  }
  await ensureWasmReady(options ? options.wasmInput : undefined);
  return new EpubReader(options);
}
