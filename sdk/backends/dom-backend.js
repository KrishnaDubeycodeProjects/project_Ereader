/**
 * Plan D — Host DOM Rendering Backend for Untrusted EPUBs (100% Web-Based).
 *
 * Security model:
 * - Renders inside `<iframe sandbox="allow-same-origin">` (explicitly NO `allow-scripts`,
 *   `allow-forms`, `allow-popups`, `allow-top-navigation`, or `allow-modals`).
 * - Injects strict Content-Security-Policy `<meta http-equiv="Content-Security-Policy">`
 *   matching `epub-core::security::chapter_csp()`.
 * - Sanitizes raw XHTML/HTML/SVG/MathML strings BEFORE creating the chapter Blob URL.
 *   NOTE: Production deployments should load `DOMPurify v3.5.x` onto `window.DOMPurify`.
 *   When `window.DOMPurify.sanitize` is present it is used automatically; otherwise a
 *   strict built-in allowlist sanitizer runs.
 * - Sanitizes CSS via Rust `epub-core` (`domCore.sanitize_css`) plus JS defense-in-depth
 *   stripping `@import`, remote `url(...)`, `expression()`, `behavior:`, and `position: fixed`.
 * - Converts local/archive resources into ref-counted `blob:` URLs and revokes them on
 *   chapter unload / `clearAssets()` / `destroy()`. External `http(s)` resource fetches
 *   are blocked by default.
 *
 * Pagination & bridge model:
 * - Single unmutated live DOM inside the iframe using CSS multi-column layout +
 *   `scrollLeft` paging (no DOM cloning or mutation during pagination).
 * - Awaits `doc.fonts.ready` (and registered `FontFace` loads) BEFORE measuring
 *   geometry or `scrollWidth`.
 * - Feature-detects RTL `scrollLeft` sign (`positive` / `negative` / `reverse`).
 * - Uses the 32-byte `GeomRecord` zero-copy binary ABI bridge into `epub-core` WASM:
 *   `[nodeId:u32, textStartU16:u32, textEndU16:u32, x:f32, y:f32, w:f32, h:f32, flags:u32]`.
 * - Handles WebKit Bug 218086 explicitly WITHOUT adding `allow-scripts`: attaches
 *   event/selection listeners directly inside `contentDocument` and mirrors safe
 *   navigation/wheel/keyboard hooks on the host container.
 */

const DEFAULT_CHAPTER_CSP =
  "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; frame-src 'none'; style-src 'unsafe-inline' blob:; img-src blob: data:; font-src blob: data:; media-src blob: data:;";

const IFRAME_SANDBOX = 'allow-same-origin';
const GEOM_WORDS_PER_RECORD = 8; // 8 * 4 bytes = 32 bytes
const MAX_GEOM_RECORDS = 50000;

const FLAG_TEXT_LINE = 1;
const FLAG_HEADING = 2;
const FLAG_ATOMIC = 4;

const FORBIDDEN_TAGS = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'optgroup',
  'base',
  'foreignobject',
  'portal',
  'noscript',
  'template',
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
  'handler',
  'listener',
]);

const ALLOWED_HTML_TAGS = new Set([
  'html', 'head', 'title', 'body', 'style', 'meta', 'link',
  'article', 'section', 'nav', 'aside', 'header', 'footer', 'main', 'address',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hgroup',
  'p', 'hr', 'pre', 'blockquote', 'ol', 'ul', 'menu', 'li', 'dl', 'dt', 'dd',
  'figure', 'figcaption', 'div', 'center',
  'a', 'em', 'strong', 'small', 's', 'cite', 'q', 'dfn', 'abbr', 'ruby', 'rt', 'rp',
  'data', 'time', 'code', 'var', 'samp', 'kbd', 'sub', 'sup', 'i', 'b', 'u', 'mark',
  'bdi', 'bdo', 'span', 'br', 'wbr', 'ins', 'del',
  'picture', 'source', 'img', 'audio', 'video', 'track', 'canvas', 'map', 'area',
  'table', 'caption', 'colgroup', 'col', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th',
  'details', 'summary', 'meter', 'progress',
]);

const ALLOWED_SVG_TAGS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc', 'metadata',
  'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textpath', 'image', 'clippath', 'mask', 'pattern',
  'lineargradient', 'radialgradient', 'stop', 'marker', 'filter',
  'fegaussianblur', 'feoffset', 'feblend', 'fecolormatrix', 'femerge', 'femergenode',
  'switch', 'style',
]);

const ALLOWED_MATH_TAGS = new Set([
  'math', 'mi', 'mn', 'mo', 'mtext', 'mspace', 'ms', 'mrow', 'mfrac', 'msqrt',
  'mroot', 'mstyle', 'merror', 'mpadded', 'mphantom', 'mfenced', 'menclose',
  'msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover', 'mmultiscripts',
  'mprescripts', 'none', 'mtable', 'mtr', 'mtd', 'maction', 'semantics', 'annotation',
]);

const URL_ATTRS = new Set([
  'href', 'src', 'xlink:href', 'poster', 'background', 'action', 'formaction', 'data',
]);

const FORBIDDEN_ATTRS = new Set([
  'srcdoc', 'formaction', 'ping', 'integrity', 'crossorigin', 'target',
  'xlink:actuate', 'xlink:show', 'autoplay',
]);

let _domWasmPromise = null;
let _domWasmMod = null;
let _domWasmInitOutput = null;

/**
 * Lazily loads and initializes `pkg/dom/epub_dom.js` (`epub-core` WASM).
 * Caches both the module namespace and `InitOutput` (for `memory.buffer`).
 * @param {RequestInfo | URL | Response | BufferSource | WebAssembly.Module} [wasmInput]
 */
export async function ensureDomWasmReady(wasmInput) {
  if (!_domWasmPromise) {
    _domWasmPromise = (async () => {
      let mod;
      try {
        mod = await import('../../pkg/dom/epub_dom.js');
      } catch (err) {
        const message =
          'Plan D DOM backend WASM module (../../pkg/dom/epub_dom.js) is not built or failed to load. ' +
          'Run `npm run build:dom` (or build plan-d/crates/engine-dom with wasm-pack). ' +
          `Original error: ${err && err.message ? err.message : String(err)}`;
        const wrapped = new Error(message);
        wrapped.cause = err;
        _domWasmPromise = null;
        throw wrapped;
      }

      const initFn = mod.default;
      const initOutput = wasmInput !== undefined ? await initFn(wasmInput) : await initFn();
      _domWasmMod = mod;
      _domWasmInitOutput = initOutput;
      return { module: mod, output: initOutput };
    })();
  }
  return _domWasmPromise;
}

/**
 * Ref-counted `blob:` URL registry to guarantee zero leaked object URLs.
 */
class BlobUrlRegistry {
  constructor() {
    /** @type {Map<string, { url: string, refCount: number, mime: string }>} */
    this._byKey = new Map();
    /** @type {Map<string, string>} */
    this._urlToKey = new Map();
  }

  /**
   * @param {string} key Logical unique key for this resource.
   * @param {Uint8Array | string} data Raw bytes or string.
   * @param {string} mime MIME type.
   * @returns {string} Active `blob:` URL.
   */
  acquire(key, data, mime = 'application/octet-stream') {
    const existing = this._byKey.get(key);
    if (existing) {
      existing.refCount += 1;
      return existing.url;
    }
    const blob = new Blob([data], { type: mime });
    const url = URL.createObjectURL(blob);
    this._byKey.set(key, { url, refCount: 1, mime });
    this._urlToKey.set(url, key);
    return url;
  }

  /**
   * Decrements ref count for `key`; revokes when it reaches 0.
   * @param {string} key
   */
  release(key) {
    const entry = this._byKey.get(key);
    if (!entry) return;
    entry.refCount -= 1;
    if (entry.refCount <= 0) {
      this._byKey.delete(key);
      this._urlToKey.delete(entry.url);
      try {
        URL.revokeObjectURL(entry.url);
      } catch {
        // Ignore revoke errors during teardown.
      }
    }
  }

  /**
   * Releases every key in an iterable scope collection.
   * @param {Iterable<string>} keys
   */
  releaseScope(keys) {
    for (const key of keys) {
      this.release(key);
    }
  }

  /** Immediately revokes all active `blob:` URLs. */
  releaseAll() {
    for (const entry of this._byKey.values()) {
      try {
        URL.revokeObjectURL(entry.url);
      } catch {
        // Ignore revoke errors during teardown.
      }
    }
    this._byKey.clear();
    this._urlToKey.clear();
  }

  get size() {
    return this._byKey.size;
  }
}

function guessMimeFallback(pathOrUrl) {
  const clean = String(pathOrUrl || '').split('?')[0].split('#')[0].toLowerCase();
  if (clean.endsWith('.xhtml') || clean.endsWith('.xht')) return 'application/xhtml+xml';
  if (clean.endsWith('.html') || clean.endsWith('.htm')) return 'text/html';
  if (clean.endsWith('.css')) return 'text/css';
  if (clean.endsWith('.svg') || clean.endsWith('.svgz')) return 'image/svg+xml';
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  if (clean.endsWith('.gif')) return 'image/gif';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.avif')) return 'image/avif';
  if (clean.endsWith('.woff2')) return 'font/woff2';
  if (clean.endsWith('.woff')) return 'font/woff';
  if (clean.endsWith('.ttf')) return 'font/ttf';
  if (clean.endsWith('.otf')) return 'font/otf';
  if (clean.endsWith('.mp3')) return 'audio/mpeg';
  if (clean.endsWith('.mp4')) return 'video/mp4';
  if (clean.endsWith('.webm')) return 'video/webm';
  if (clean.endsWith('.xml')) return 'application/xml';
  return 'application/octet-stream';
}

function isSafeImageDataUrl(value) {
  return /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|svg\+xml)[;,]/i.test(value.trim());
}

function isSafeMediaDataUrl(value) {
  return /^data:(?:audio|video)\/[a-z0-9.+-]+[;,]/i.test(value.trim());
}

function isSafeFontDataUrl(value) {
  return /^data:(?:font\/(?:woff2?|ttf|otf)|application\/(?:font-woff2?|x-font-ttf|x-font-otf|vnd\.ms-fontobject))[;,]/i.test(value.trim());
}

function isDangerousScheme(raw) {
  const normalized = String(raw || '').replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  return (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('file:') ||
    normalized.startsWith('filesystem:') ||
    normalized.startsWith('ftp:')
  );
}

function isRemoteHttpUrl(raw) {
  const trimmed = String(raw || '').trim();
  return /^(?:https?:)?\/\//i.test(trimmed);
}

function escapeHtmlAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function jsSanitizeCssFallback(cssText) {
  let out = String(cssText || '');
  const warnings = [];

  if (/@import\b/i.test(out)) {
    warnings.push('Stripped @import rule from stylesheet');
    out = out.replace(/@import\b[^;]*;?/gi, '');
  }
  if (/expression\s*\(/i.test(out)) {
    warnings.push('Stripped CSS expression()');
    out = out.replace(/expression\s*\([^)]*\)/gi, 'none');
  }
  if (/behavior\s*:/i.test(out) || /-moz-binding\s*:/i.test(out)) {
    warnings.push('Stripped legacy CSS behavior/binding property');
    out = out.replace(/(?:behavior|-moz-binding)\s*:[^;}]*/gi, '');
  }
  if (/position\s*:\s*fixed\b/i.test(out)) {
    warnings.push('Neutralized position: fixed to position: static');
    out = out.replace(/position\s*:\s*fixed\b/gi, 'position: static');
  }
  if (/(?:javascript|vbscript)\s*:/i.test(out)) {
    warnings.push('Stripped dangerous scheme inside CSS');
    out = out.replace(/url\(\s*['"]?\s*(?:javascript|vbscript):[^)]*\)/gi, 'none');
  }
  return { css: out, warnings };
}

/**
 * Feature-detects RTL `scrollLeft` behavior across Blink, Gecko, and WebKit.
 * @param {Document} doc
 * @returns {'negative' | 'positive' | 'reverse'}
 */
function detectRtlScrollType(doc) {
  const div = doc.createElement('div');
  div.dir = 'rtl';
  div.style.cssText =
    'width:4px;height:4px;overflow:scroll;position:fixed;top:-9999px;left:-9999px;visibility:hidden;pointer-events:none;';
  const child = doc.createElement('div');
  child.style.cssText = 'width:8px;height:1px;';
  div.appendChild(child);
  const host = doc.body || doc.documentElement;
  if (!host) return 'negative';
  host.appendChild(div);

  let mode = 'negative';
  if (div.scrollLeft > 0) {
    mode = 'positive';
  } else {
    div.scrollLeft = -1;
    if (div.scrollLeft < 0) {
      mode = 'negative';
    } else {
      div.scrollLeft = 1;
      mode = div.scrollLeft === 0 ? 'negative' : 'reverse';
    }
  }
  host.removeChild(div);
  return mode;
}

function getZoomFactor(el) {
  if (el && typeof el.currentCSSZoom === 'number' && el.currentCSSZoom > 0) {
    return el.currentCSSZoom;
  }
  return 1;
}

function normalizeRectForRoot(rect, rootRect, scrollLeftPx, zoomFactor) {
  const z = zoomFactor || 1;
  return {
    x: (rect.left - rootRect.left) / z + scrollLeftPx,
    y: (rect.top - rootRect.top) / z,
    w: rect.width / z,
    h: rect.height / z,
  };
}

/**
 * Returns the maximum horizontal scroll distance for `scrollEl`.
 */
function getMaxScrollLeft(scrollEl) {
  if (!scrollEl) return 0;
  return Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
}

/**
 * High-level Host DOM EPUB reader backend (Plan D Phase D1).
 * Implements the same contract as Blitz `EpubReader`, plus `openEpub()` and `getSecurityReport()`.
 */
export class DomEpubReader {
  /**
   * @param {Object} options
   * @param {HTMLElement | string} [options.container] Target container element or selector (preferred for DOM backend).
   * @param {HTMLCanvasElement | string} [options.canvas] Fallback anchor if only `canvas` was supplied.
   * @param {number} [options.width=520] Logical CSS page width.
   * @param {number} [options.height=680] Logical CSS page height.
   * @param {number} [options.hidpiScale] Device pixel ratio override.
   * @param {number} [options.zoom=1.0] Optical zoom level (keeps line breaks & pagination invariant).
   * @param {boolean} [options.paginated=true] Enable CSS multi-column deterministic pagination.
   * @param {number} [options.columnGap=0] Optional explicit gap between page columns (CSS px).
   * @param {(url: string) => Promise<Uint8Array>} [options.assetFetcher] Custom asset fetcher.
   * @param {(state: Object) => void} [options.onChange] State change callback.
   * @param {(href: string) => void} [options.onExternalLink] External http(s) link callback.
   * @param {Object} [options.domCore] Pre-initialized `EpubDomCore` instance.
   */
  constructor(options = {}) {
    let container = null;
    if (typeof options.container === 'string') {
      container = document.querySelector(options.container);
    } else if (options.container instanceof HTMLElement) {
      container = options.container;
    } else if (typeof options.canvas === 'string') {
      const el = document.querySelector(options.canvas);
      container = el ? el.parentElement : null;
    } else if (options.canvas instanceof HTMLElement) {
      container = options.canvas.parentElement;
    }

    if (!(container instanceof HTMLElement)) {
      throw new Error(
        'DomEpubReader requires a valid `container` HTMLElement or CSS selector.',
      );
    }

    this.container = container;
    this.width = options.width !== undefined ? options.width : (container.clientWidth || 520);
    this.height = options.height !== undefined ? options.height : (container.clientHeight || 680);
    this.hidpiScale =
      options.hidpiScale !== undefined
        ? options.hidpiScale
        : (typeof window !== 'undefined' && window.devicePixelRatio) || 1.0;
    this.zoom = options.zoom !== undefined ? options.zoom : 1.0;
    this.paginated = options.paginated !== undefined ? Boolean(options.paginated) : true;
    this.columnGap = options.columnGap !== undefined ? Math.max(0, options.columnGap) : 0;
    this.displayPrefs = {
      theme: options.theme || 'light',
      fontSizePct: 100,
      fontFamily: 'author',
      marginPx: null,
      lineHeight: null,
      ...(options.displayPrefs || {}),
    };
    this._currentSpineHref = '';
    this.assetFetcher = options.assetFetcher !== undefined ? options.assetFetcher : defaultFetchBytes;
    this.onChange = options.onChange !== undefined ? options.onChange : null;
    this.onExternalLink = options.onExternalLink !== undefined ? options.onExternalLink : null;

    this.domCore = options.domCore || (_domWasmMod ? new _domWasmMod.EpubDomCore() : null);
    this.csp = this._resolveCsp();

    this._blobs = new BlobUrlRegistry();
    this._chapterBlobKeys = new Set();
    this._assetBlobKeys = new Set();
    this._fontBlobKeys = new Set();
    this._docBlobKey = null;
    this._docBlobSeq = 0;

    /** @type {Map<string, { bytes: Uint8Array, mime: string, blobKey: string }>} */
    this._assets = new Map();
    /** @type {Array<{ family: string, weight?: string, style?: string, bytes: Uint8Array, blobKey: string, blobUrl: string }>} */
    this._fonts = [];

    this.currentUrl = 'https://epub.local/chapter.xhtml';
    this._currentContent = '';
    this._currentBaseUrl = this.currentUrl;
    this._currentIsXhtml = false;
    this._title = '';
    this._dir = 'ltr';
    this._isRtl = false;
    this._rtlScrollType = 'negative';

    // Archive metadata (when loaded via openEpub)
    this._isEpubArchive = false;
    this._opfPath = '';
    this._spine = [];
    this._manifest = [];
    this._archiveToc = [];
    this._currentSpineIndex = -1;

    // Layout / pagination state
    this._currentPage = 0;
    this._pageCount = 1;
    this._scrollY = 0;
    this._scrollLeft = 0;
    this._documentHeight = this.height;
    this._columnStride = this.width;
    this._pages = [{ page_index: 0, start_y: 0, end_y: this.height, startX: 0, endX: this.width, rectCount: 0, hasContent: false }];
    this._toc = [];
    this._warnings = [];
    this._blockedRequests = [];
    this._sanitizerName =
      typeof window !== 'undefined' &&
      window.DOMPurify &&
      typeof window.DOMPurify.sanitize === 'function'
        ? 'DOMPurify'
        : 'built-in-allowlist';

    this._unsubs = [];
    this._docUnsubs = [];
    this._loadVersion = 0;
    this._destroyed = false;

    this._mountDom();
  }

  _resolveCsp() {
    try {
      if (this.domCore && typeof this.domCore.get_chapter_csp === 'function') {
        const value = this.domCore.get_chapter_csp();
        if (value && typeof value === 'string') return value;
      }
    } catch {
      // Fall back to identical built-in CSP constant.
    }
    return DEFAULT_CHAPTER_CSP;
  }

  _mountDom() {
    // Viewport mask wrapper: use `overflow: clip` where supported (`overflow: hidden` fallback)
    // so focus/Tab never shifts the outer frame mask.
    const wrapper = document.createElement('div');
    wrapper.className = 'epub-dom-viewport';
    wrapper.style.position = 'relative';
    wrapper.style.width = `${Math.round(this.width * this.zoom)}px`;
    wrapper.style.height = `${Math.round(this.height * this.zoom)}px`;
    wrapper.style.overflow = 'hidden';
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('overflow', 'clip')) {
      wrapper.style.overflow = 'clip';
    }
    wrapper.style.background = '#fcfaf5';
    wrapper.style.boxSizing = 'border-box';

    // Scaled inner stage preserves unzoomed CSS layout width & line breaks (optical zoom).
    const stage = document.createElement('div');
    stage.className = 'epub-dom-stage';
    stage.style.width = `${this.width}px`;
    stage.style.height = `${this.height}px`;
    stage.style.transformOrigin = 'top left';
    stage.style.transform = this.zoom === 1 ? 'none' : `scale(${this.zoom})`;

    // Sandboxed iframe: strictly `allow-same-origin` ONLY (NEVER `allow-scripts`!).
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', IFRAME_SANDBOX);
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('loading', 'eager');
    iframe.setAttribute('title', 'EPUB Chapter');
    iframe.setAttribute('aria-label', 'EPUB Chapter Content');
    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.border = '0';
    iframe.style.display = 'block';
    iframe.style.background = '#fcfaf5';

    // Visually hidden polite ARIA live announcer for screen readers on page turns.
    const live = document.createElement('div');
    live.setAttribute('aria-live', 'polite');
    live.setAttribute('aria-atomic', 'true');
    live.setAttribute('role', 'status');
    live.style.cssText =
      'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;';

    stage.appendChild(iframe);
    wrapper.appendChild(stage);
    wrapper.appendChild(live);

    this.container.innerHTML = '';
    this.container.appendChild(wrapper);

    this._wrapper = wrapper;
    this._stage = stage;
    this.iframe = iframe;
    this._liveRegion = live;

    const onWheelHost = (e) => {
      e.preventDefault();
      this.scrollBy(e.deltaY);
    };
    wrapper.addEventListener('wheel', onWheelHost, { passive: false });
    this._unsubs.push(() => wrapper.removeEventListener('wheel', onWheelHost));
  }

  _announcePage() {
    if (!this._liveRegion) return;
    if (this.paginated) {
      this._liveRegion.textContent = `Page ${this._currentPage + 1} of ${this._pageCount}`;
    } else {
      this._liveRegion.textContent = `Scroll position ${Math.round(this._scrollY)} pixels`;
    }
  }

  _getIframeDoc() {
    try {
      return this.iframe ? this.iframe.contentDocument : null;
    } catch {
      return null;
    }
  }

  _getIframeWin() {
    try {
      return this.iframe ? this.iframe.contentWindow : null;
    } catch {
      return null;
    }
  }

  /**
   * Opens a full `.epub` ZIP archive via `epub-core` WASM (`domCore.open_epub()`),
   * populates archive metadata/manifest/spine/TOC, and renders the first spine chapter.
   * @param {Uint8Array | ArrayBuffer} bytes
   */
  async openEpub(bytes) {
    if (!this.domCore) {
      await ensureDomWasmReady();
      this.domCore = new _domWasmMod.EpubDomCore();
      this.csp = this._resolveCsp();
    }

    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const meta = this.domCore.open_epub(data);

    this._isEpubArchive = true;
    this._opfPath = meta.opfPath || '';
    this._title = meta.title || '';
    this._dir = String(meta.dir || 'ltr').toLowerCase() === 'rtl' ? 'rtl' : 'ltr';
    this._isRtl = this._dir === 'rtl';
    this._spine = Array.isArray(meta.spine) ? meta.spine : [];
    this._manifest = Array.isArray(meta.manifest) ? meta.manifest : [];
    this._archiveToc = Array.isArray(meta.toc) ? meta.toc : [];
    this._warnings = Array.isArray(meta.warnings) ? [...meta.warnings] : [];
    this._blockedRequests = [];

    if (!this._spine.length) {
      throw new Error('EPUB archive contains no spine chapters.');
    }

    await this._loadSpineIndex(0);
  }

  async _loadSpineIndex(index) {
    const item = this._spine[index];
    if (!item) {
      throw new Error(`Invalid spine index: ${index}`);
    }
    const path = typeof item === 'string' ? item : (item.href || item.path);
    const bytes = this._readArchiveEntry(path);
    if (!bytes) {
      throw new Error(`Spine chapter not found in EPUB archive: ${path}`);
    }
    this._currentSpineIndex = index;
    const decoder = new TextDecoder('utf-8');
    const content = decoder.decode(bytes);
    const isXhtml = /\.(xhtml|xht|xml)(\?|#|$)/i.test(path) || content.trimStart().startsWith('<?xml');
    await this.loadSource(content, {
      baseUrl: `epub://archive/${path.replace(/^\/+/, '')}`,
      isXhtml,
      fetchPending: true,
      _fromArchive: true,
      _archivePath: path,
    });
  }

  _readArchiveEntry(path) {
    if (!this._isEpubArchive || !this.domCore) return null;
    try {
      const clean = String(path || '').replace(/^epub:\/\/archive\//, '').split('#')[0].split('?')[0];
      const bytes = this.domCore.get_entry_bytes(clean);
      return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    } catch {
      return null;
    }
  }

  _getArchiveMime(path) {
    if (this.domCore && typeof this.domCore.get_entry_mime === 'function') {
      try {
        return this.domCore.get_entry_mime(path) || guessMimeFallback(path);
      } catch {
        // Fallback below.
      }
    }
    return guessMimeFallback(path);
  }

  _resolveArchivePath(basePath, rel) {
    if (this.domCore && typeof this.domCore.resolve_path === 'function') {
      return this.domCore.resolve_path(basePath, rel);
    }
    // Safe fallback canonicalization for relative paths.
    const cleanRel = String(rel || '').split('#')[0].split('?')[0];
    if (isDangerousScheme(cleanRel) || isRemoteHttpUrl(cleanRel) || cleanRel.startsWith('/')) {
      throw new Error(`Unsafe archive path rejected: ${rel}`);
    }
    const baseParts = String(basePath || '').split('/').slice(0, -1);
    for (const seg of cleanRel.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (!baseParts.length) throw new Error(`Path traversal rejected: ${rel}`);
        baseParts.pop();
      } else {
        baseParts.push(seg);
      }
    }
    return baseParts.join('/');
  }

  /**
   * Loads an HTML/XHTML chapter from a URL.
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
    this._isEpubArchive = false;
    this._archiveToc = [];
    this._spine = [];
    this._currentSpineIndex = -1;
    await this.loadSource(content, { baseUrl: resolved, isXhtml });
  }

  /**
   * Sanitizes and loads raw HTML or XHTML source into the sandboxed iframe.
   * @param {string} content
   * @param {Object} [opts]
   * @param {string} [opts.baseUrl]
   * @param {boolean} [opts.isXhtml=false]
   * @param {boolean} [opts.fetchPending=true]
   */
  async loadSource(content, opts = {}) {
    const loadVersion = ++this._loadVersion;
    const baseUrl =
      opts.baseUrl !== undefined ? opts.baseUrl : (this.currentUrl || window.location.href);
    const isXhtml = opts.isXhtml !== undefined ? Boolean(opts.isXhtml) : false;
    const fetchPending = opts.fetchPending !== undefined ? Boolean(opts.fetchPending) : true;
    const fromArchive = Boolean(opts._fromArchive);
    const archivePath = opts._archivePath || '';

    this.currentUrl = baseUrl;
    this._currentBaseUrl = baseUrl;
    this._currentContent = String(content || '');
    this._currentIsXhtml = isXhtml;

    const prevChapterKeys = new Set(this._chapterBlobKeys);
    this._chapterBlobKeys = new Set();
    const warnings = [];
    const blocked = [];

    // 1. Parse source into an inert document (no scripts execute, no network fetches occur).
    const parsedDoc = this._parseInertDocument(this._currentContent, isXhtml);

    // 2. Detect document direction and title before sanitizing.
    const docDir = (parsedDoc.documentElement && parsedDoc.documentElement.getAttribute('dir')) ||
      (parsedDoc.body && parsedDoc.body.getAttribute('dir')) ||
      (this._isEpubArchive ? this._dir : 'ltr');
    this._dir = String(docDir).toLowerCase() === 'rtl' ? 'rtl' : 'ltr';
    this._isRtl = this._dir === 'rtl';

    const titleEl = parsedDoc.querySelector('title');
    if (titleEl && titleEl.textContent && titleEl.textContent.trim()) {
      this._title = titleEl.textContent.trim();
    } else if (!this._isEpubArchive) {
      const h1 = parsedDoc.querySelector('h1');
      this._title = h1 && h1.textContent ? h1.textContent.trim() : '';
    }

    // 2b. Reserve a unique sequence ID BEFORE generating chapter-scoped blob URLs
    // so reloading or switching chapters never collides with previous blob keys.
    const docSeq = ++this._docBlobSeq;

    // 3. Sanitize HTML/SVG/MathML + rewrite local assets/stylesheets into ref-counted `blob:` URLs.
    const sanitizedHtml = await this._sanitizeAndBuildChapterHtml(parsedDoc, {
      docSeq,
      baseUrl,
      fetchPending,
      fromArchive,
      archivePath,
      warnings,
      blocked,
    });

    if (this._destroyed || loadVersion !== this._loadVersion) {
      this._blobs.releaseScope(this._chapterBlobKeys);
      this._chapterBlobKeys = prevChapterKeys;
      return;
    }

    this._warnings = warnings;
    this._blockedRequests = blocked;

    // 4. Write sanitized chapter into a `blob:` URL and load it in the sandboxed iframe.
    const prevDocKey = this._docBlobKey;
    const newDocKey = `doc:${docSeq}`;
    const docBlobUrl = this._blobs.acquire(newDocKey, sanitizedHtml, 'text/html;charset=utf-8');
    this._docBlobKey = newDocKey;

    this._detachDocListeners();
    await this._navigateIframe(docBlobUrl);

    // Revoke previous chapter document & chapter-scoped asset Blob URLs once new doc is loaded.
    if (prevDocKey) this._blobs.release(prevDocKey);
    this._blobs.releaseScope(prevChapterKeys);

    if (this._destroyed || loadVersion !== this._loadVersion) return;

    const doc = this._getIframeDoc();
    if (!doc) {
      throw new Error('Sandboxed iframe document is inaccessible.');
    }

    // 5. Wait for registered FontFaces and `doc.fonts.ready` BEFORE measuring layout/scrollWidth!
    await this._ensureFontsReady(doc);

    if (this._destroyed || loadVersion !== this._loadVersion) return;

    // 6. Feature-detect RTL `scrollLeft` mode, inject pagination CSS, run geometry ABI pagination.
    this._rtlScrollType = detectRtlScrollType(doc);
    this._currentPage = 0;
    this._scrollY = 0;
    this._scrollLeft = 0;

    this._applyReaderStyles(doc);
    await this._waitForFrame(doc);
    this._computeLayoutAndPagination(doc);
    this._applyScrollPosition(doc);
    this._extractToc(doc);
    this._bindIframeEvents(doc);
    this._announcePage();
    this._emitChange();
  }

  _parseInertDocument(raw, isXhtml) {
    const parser = new DOMParser();
    if (isXhtml) {
      const xmlDoc = parser.parseFromString(raw, 'application/xhtml+xml');
      const parserError = xmlDoc.querySelector('parsererror');
      if (!parserError && xmlDoc.documentElement) {
        return xmlDoc;
      }
    }
    return parser.parseFromString(raw, 'text/html');
  }

  async _sanitizeAndBuildChapterHtml(parsedDoc, ctx) {
    const { warnings, blocked } = ctx;

    // If DOMPurify v3.5.x (or compatible) is present on window, run it first as primary HTML sanitizer.
    let workingDoc = parsedDoc;
    if (
      typeof window !== 'undefined' &&
      window.DOMPurify &&
      typeof window.DOMPurify.sanitize === 'function'
    ) {
      this._sanitizerName = 'DOMPurify';
      const serialized = new XMLSerializer().serializeToString(parsedDoc);
      const purifiedHtml = window.DOMPurify.sanitize(serialized, {
        WHOLE_DOCUMENT: true,
        FORBID_TAGS: Array.from(FORBIDDEN_TAGS),
        FORBID_ATTR: ['srcdoc', 'formaction', 'ping', 'integrity', 'crossorigin', 'target'],
        ADD_TAGS: ['link', 'meta', 'style'],
        ADD_ATTR: ['rel', 'href', 'http-equiv', 'content'],
      });
      workingDoc = new DOMParser().parseFromString(purifiedHtml, 'text/html');
    } else {
      this._sanitizerName = 'built-in-allowlist';
    }

    // Collect stylesheet <link>s before stripping <head> meta/link elements.
    const stylesheetLinks = [];
    for (const link of Array.from(workingDoc.querySelectorAll('link'))) {
      const rel = (link.getAttribute('rel') || '').toLowerCase().trim();
      const href = (link.getAttribute('href') || '').trim();
      if (rel === 'stylesheet' && href) {
        stylesheetLinks.push(href);
      } else {
        if (rel === 'import' || rel === 'preload' || rel === 'modulepreload') {
          warnings.push(`Blocked <link rel="${rel}" href="${href}">`);
        }
        link.remove();
      }
      if (rel === 'stylesheet') link.remove();
    }

    // Sanitize the entire DOM tree (elements, attributes, inline styles, URLs).
    const htmlRoot = workingDoc.documentElement;
    if (htmlRoot) {
      this._sanitizeNodeTree(htmlRoot, ctx);
    }

    // Collect and sanitize inline <style> blocks.
    const sanitizedStyles = [];
    for (const styleEl of Array.from(workingDoc.querySelectorAll('style'))) {
      const rawCss = styleEl.textContent || '';
      const cleanCss = await this._sanitizeAndRewriteCss(rawCss, ctx.baseUrl, ctx);
      if (cleanCss.trim()) sanitizedStyles.push(cleanCss);
      styleEl.remove();
    }

    // Resolve and sanitize external/local stylesheet <link>s into inline <style> or blob: URLs.
    for (const href of stylesheetLinks) {
      if (isDangerousScheme(href) || isRemoteHttpUrl(href)) {
        blocked.push(href);
        warnings.push(`Blocked external stylesheet: ${href}`);
        continue;
      }
      if (!ctx.fetchPending) continue;
      const cssBytes = await this._resolveAssetBytes(href, ctx.baseUrl, ctx);
      if (cssBytes) {
        const cssText = new TextDecoder('utf-8').decode(cssBytes);
        const assetBase = this._resolveSubBaseUrl(href, ctx.baseUrl, ctx);
        const cleanCss = await this._sanitizeAndRewriteCss(cssText, assetBase, ctx);
        if (cleanCss.trim()) {
          const key = `chap-css:${ctx.docSeq}:${sanitizedStyles.length}`;
          const blobUrl = this._blobs.acquire(key, cleanCss, 'text/css;charset=utf-8');
          this._chapterBlobKeys.add(key);
          sanitizedStyles.push({ blobUrl });
        }
      }
    }

    // Rewrite remaining resource attributes (`img[src]`, `svg image[href]`, `video/audio`, etc.) to `blob:` URLs.
    await this._rewriteResourceElements(workingDoc, ctx);

    // Build clean HTML shell with strict CSP `<meta>` FIRST inside `<head>`.
    const headParts = [
      `<meta charset="utf-8">`,
      `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(this.csp)}">`,
      `<meta name="referrer" content="no-referrer">`,
      `<title>${escapeHtmlAttr(this._title || 'EPUB Chapter')}</title>`,
    ];

    // Inject author sanitized stylesheets (inline or blob:).
    for (const item of sanitizedStyles) {
      if (typeof item === 'string') {
        headParts.push(`<style>${item.replace(/<\/style/gi, '<\\/style')}</style>`);
      } else {
        headParts.push(`<link rel="stylesheet" href="${escapeHtmlAttr(item.blobUrl)}">`);
      }
    }

    // Serialize body cleanly (using HTML serialization).
    const bodyEl = workingDoc.body || workingDoc.querySelector('body');
    const bodyAttrs = [];
    if (bodyEl) {
      for (const attr of Array.from(bodyEl.attributes)) {
        bodyAttrs.push(`${attr.name}="${escapeHtmlAttr(attr.value)}"`);
      }
    }
    const bodyAttrStr = bodyAttrs.length ? ` ${bodyAttrs.join(' ')}` : '';
    const bodyInner = bodyEl ? bodyEl.innerHTML : '';
    const langAttr =
      workingDoc.documentElement && workingDoc.documentElement.getAttribute('lang')
        ? ` lang="${escapeHtmlAttr(workingDoc.documentElement.getAttribute('lang'))}"`
        : '';

    return `<!DOCTYPE html>
<html${langAttr} dir="${this._dir}">
<head>
${headParts.join('\n')}
</head>
<body${bodyAttrStr}>
${bodyInner}
</body>
</html>`;
  }

  _sanitizeNodeTree(node, ctx, ns = 'html') {
    const children = Array.from(node.childNodes);
    for (const child of children) {
      if (child.nodeType === 8 /* COMMENT_NODE */) {
        child.remove();
        continue;
      }
      if (child.nodeType !== 1 /* ELEMENT_NODE */) continue;

      const tag = (child.localName || child.tagName || '').toLowerCase();
      if (FORBIDDEN_TAGS.has(tag)) {
        ctx.warnings.push(`Stripped forbidden element <${tag}>`);
        child.remove();
        continue;
      }

      if (tag === 'meta') {
        if (child.hasAttribute('http-equiv')) {
          ctx.warnings.push(`Stripped <meta http-equiv="${child.getAttribute('http-equiv')}">`);
          child.remove();
          continue;
        }
        // Drop author meta tags to keep CSP/charset authoritative.
        child.remove();
        continue;
      }

      let nextNs = ns;
      if (tag === 'svg') nextNs = 'svg';
      else if (tag === 'math') nextNs = 'math';

      const allowed =
        (nextNs === 'svg' && ALLOWED_SVG_TAGS.has(tag)) ||
        (nextNs === 'math' && ALLOWED_MATH_TAGS.has(tag)) ||
        (nextNs === 'html' && ALLOWED_HTML_TAGS.has(tag));

      if (!allowed) {
        // Drop disallowed tags safely.
        ctx.warnings.push(`Stripped disallowed element <${tag}>`);
        child.remove();
        continue;
      }

      // Scrub attributes.
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value || '';

        if (name.startsWith('on') || FORBIDDEN_ATTRS.has(name)) {
          ctx.warnings.push(`Stripped unsafe attribute ${name} on <${tag}>`);
          child.removeAttribute(attr.name);
          continue;
        }

        if (name === 'style') {
          const cleanInline = this._sanitizeInlineStyle(value, ctx.warnings);
          if (cleanInline) child.setAttribute('style', cleanInline);
          else child.removeAttribute('style');
          continue;
        }

        if (URL_ATTRS.has(name)) {
          const trimmed = value.trim();
          if (isDangerousScheme(trimmed)) {
            ctx.blocked.push(trimmed);
            ctx.warnings.push(`Blocked dangerous URL on <${tag} ${name}>`);
            child.removeAttribute(attr.name);
            continue;
          }
          if (trimmed.toLowerCase().startsWith('data:')) {
            const isImg = tag === 'img' || tag === 'image' || tag === 'source';
            const isMedia = tag === 'audio' || tag === 'video';
            const ok = (isImg && isSafeImageDataUrl(trimmed)) || (isMedia && isSafeMediaDataUrl(trimmed));
            if (!ok) {
              ctx.blocked.push(trimmed.slice(0, 64));
              ctx.warnings.push(`Blocked non-image/media data: URL on <${tag} ${name}>`);
              child.removeAttribute(attr.name);
              continue;
            }
          }
          // Block remote http(s) on resource tags (allow only on <a> for user-initiated click interception).
          if (tag !== 'a' && tag !== 'area' && isRemoteHttpUrl(trimmed)) {
            ctx.blocked.push(trimmed);
            ctx.warnings.push(`Blocked remote resource URL on <${tag} ${name}>: ${trimmed}`);
            child.removeAttribute(attr.name);
            continue;
          }
        }
      }

      // Recurse into allowed element children (skip <style> text).
      if (tag !== 'style') {
        this._sanitizeNodeTree(child, ctx, nextNs);
      }
    }
  }

  _sanitizeInlineStyle(styleValue, warnings) {
    let out = String(styleValue || '');
    if (/expression\s*\(/i.test(out) || /javascript:|vbscript:/i.test(out) || /@import/i.test(out)) {
      warnings.push('Stripped unsafe inline style expression/import');
      out = out
        .replace(/expression\s*\([^)]*\)/gi, 'none')
        .replace(/@import\b[^;]*;?/gi, '')
        .replace(/url\(\s*['"]?\s*(?:javascript|vbscript):[^)]*\)/gi, 'none');
    }
    if (/url\(\s*['"]?\s*(?:https?:)?\/\//i.test(out)) {
      warnings.push('Blocked remote url() inside inline style');
      out = out.replace(/url\(\s*['"]?\s*(?:https?:)?\/\/[^)]*\)/gi, 'none');
    }
    if (/position\s*:\s*fixed\b/i.test(out)) {
      warnings.push('Neutralized inline position: fixed to static');
      out = out.replace(/position\s*:\s*fixed\b/gi, 'position: static');
    }
    return out.trim();
  }

  async _sanitizeAndRewriteCss(cssText, baseUrl, ctx) {
    let css = String(cssText || '');

    // 1. Rust core CSS sanitization (`@import`, remote `url()`, `image-set()`, `expression()`, `behavior:`, `position: fixed`).
    if (this.domCore && typeof this.domCore.sanitize_css === 'function') {
      try {
        css = this.domCore.sanitize_css(css);
      } catch {
        const fb = jsSanitizeCssFallback(css);
        css = fb.css;
        ctx.warnings.push(...fb.warnings);
      }
    } else {
      const fb = jsSanitizeCssFallback(css);
      css = fb.css;
      ctx.warnings.push(...fb.warnings);
    }

    // 2. JS defense-in-depth pass (ensures @import / remote url() / position: fixed are always neutralized).
    const check = jsSanitizeCssFallback(css);
    css = check.css;
    for (const w of check.warnings) {
      if (!ctx.warnings.includes(w)) ctx.warnings.push(w);
    }

    // 3. Rewrite relative `url(...)` references to `blob:` URLs (blocking remote http(s) / //).
    const urlPattern = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
    const matches = Array.from(css.matchAll(urlPattern));
    if (!matches.length) return css;

    const replacements = new Map();
    for (const match of matches) {
      const rawUrl = match[2].trim();
      if (!rawUrl || rawUrl.startsWith('#')) continue;
      if (rawUrl.startsWith('blob:')) {
        if (!this._blobs._urlToKey.has(rawUrl)) {
          ctx.blocked.push(rawUrl);
          ctx.warnings.push(`Blocked untrusted blob: URL in CSS`);
          replacements.set(match[0], 'none');
        }
        continue;
      }
      if (isDangerousScheme(rawUrl)) {
        ctx.blocked.push(rawUrl);
        replacements.set(match[0], 'none');
        continue;
      }
      if (rawUrl.toLowerCase().startsWith('data:')) {
        if (isSafeImageDataUrl(rawUrl) || isSafeFontDataUrl(rawUrl) || isSafeMediaDataUrl(rawUrl)) {
          continue;
        }
        ctx.blocked.push(rawUrl.slice(0, 64));
        replacements.set(match[0], 'none');
        continue;
      }
      if (isRemoteHttpUrl(rawUrl)) {
        ctx.blocked.push(rawUrl);
        ctx.warnings.push(`Blocked remote CSS url(): ${rawUrl}`);
        replacements.set(match[0], 'none');
        continue;
      }
      if (!ctx.fetchPending) continue;

      const bytes = await this._resolveAssetBytes(rawUrl, baseUrl, ctx);
      if (bytes) {
        const mime = this._guessAssetMime(rawUrl, baseUrl, ctx);
        const key = `chap-res:${ctx.docSeq}:${rawUrl}`;
        const blobUrl = this._blobs.acquire(key, bytes, mime);
        this._chapterBlobKeys.add(key);
        replacements.set(match[0], `url("${blobUrl}")`);
      } else {
        replacements.set(match[0], 'none');
      }
    }

    return css.replace(urlPattern, (full) => replacements.get(full) || full);
  }

  async _rewriteResourceElements(doc, ctx) {
    if (!ctx.fetchPending) return;

    const candidates = Array.from(
      doc.querySelectorAll('img[src], image[href], image[xlink\\:href], audio[src], video[src], video[poster], source[src]'),
    );

    await Promise.all(
      candidates.map(async (el) => {
        const tag = el.tagName.toLowerCase();
        const attrName =
          el.hasAttribute('src')
            ? 'src'
            : el.hasAttribute('href')
              ? 'href'
              : el.hasAttribute('xlink:href')
                ? 'xlink:href'
                : 'poster';
        const raw = (el.getAttribute(attrName) || '').trim();
        if (
          !raw ||
          raw.startsWith('#') ||
          raw.startsWith('blob:') ||
          raw.toLowerCase().startsWith('data:')
        ) {
          return;
        }
        if (isRemoteHttpUrl(raw) || isDangerousScheme(raw)) {
          ctx.blocked.push(raw);
          el.removeAttribute(attrName);
          return;
        }

        const bytes = await this._resolveAssetBytes(raw, ctx.baseUrl, ctx);
        if (bytes) {
          const mime = this._guessAssetMime(raw, ctx.baseUrl, ctx);
          const key = `chap-media:${ctx.docSeq}:${tag}:${raw}`;
          const blobUrl = this._blobs.acquire(key, bytes, mime);
          this._chapterBlobKeys.add(key);
          el.setAttribute(attrName, blobUrl);
        }
      }),
    );
  }

  _resolveSubBaseUrl(rel, baseUrl, ctx) {
    if (ctx.fromArchive) {
      try {
        const resolved = this._resolveArchivePath(ctx.archivePath || baseUrl.replace(/^epub:\/\/archive\//, ''), rel);
        return `epub://archive/${resolved}`;
      } catch {
        return baseUrl;
      }
    }
    try {
      return new URL(rel, baseUrl).href;
    } catch {
      return baseUrl;
    }
  }

  _guessAssetMime(rel, baseUrl, ctx) {
    if (ctx.fromArchive) {
      try {
        const resolved = this._resolveArchivePath(ctx.archivePath || baseUrl.replace(/^epub:\/\/archive\//, ''), rel);
        return this._getArchiveMime(resolved);
      } catch {
        // Fall back to extension lookup.
      }
    }
    return guessMimeFallback(rel);
  }

  async _resolveAssetBytes(rel, baseUrl, ctx) {
    // 1. Check explicitly registered assets (`registerAsset`).
    const exactHit = this._assets.get(rel);
    if (exactHit) return exactHit.bytes;

    // 2. Archive mode: fetch strictly from `domCore` ZIP store.
    if (ctx.fromArchive) {
      try {
        const basePath = baseUrl.startsWith('epub://archive/')
          ? baseUrl.slice('epub://archive/'.length)
          : ctx.archivePath;
        const safePath = this._resolveArchivePath(basePath, rel);
        const bytes = this._readArchiveEntry(safePath);
        if (bytes) return bytes;
      } catch (err) {
        ctx.warnings.push(`Blocked archive asset "${rel}": ${err.message}`);
      }
      return null;
    }

    // 3. Resolve relative URL and check registered map.
    let resolvedUrl;
    try {
      resolvedUrl = new URL(rel, baseUrl).href;
    } catch {
      return null;
    }

    const resolvedHit = this._assets.get(resolvedUrl);
    if (resolvedHit) return resolvedHit.bytes;

    // 4. Enforce same-origin policy: never fetch cross-origin http(s) URLs!
    try {
      const baseOrigin = new URL(baseUrl, window.location.href).origin;
      const targetOrigin = new URL(resolvedUrl).origin;
      if (targetOrigin !== baseOrigin) {
        ctx.blocked.push(resolvedUrl);
        ctx.warnings.push(`Blocked cross-origin asset fetch: ${resolvedUrl}`);
        return null;
      }
    } catch {
      return null;
    }

    // 5. Fetch via configured assetFetcher.
    try {
      const bytes = await this.assetFetcher(resolvedUrl);
      return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    } catch (err) {
      ctx.warnings.push(`Asset fetch failed (${resolvedUrl}): ${err.message || err}`);
      return null;
    }
  }

  _navigateIframe(url) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }, 4000);

      const onLoad = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err || new Error('Failed to load chapter iframe.'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.iframe.removeEventListener('load', onLoad);
        this.iframe.removeEventListener('error', onError);
      };

      this.iframe.addEventListener('load', onLoad, { once: true });
      this.iframe.addEventListener('error', onError, { once: true });
      this.iframe.src = url;
    });
  }

  async _ensureFontsReady(doc) {
    const win = this._getIframeWin();
    if (win && win.FontFace && doc.fonts && this._fonts.length) {
      const loaders = this._fonts.map(async (f) => {
        try {
          const descriptors = {};
          if (f.weight) descriptors.weight = String(f.weight);
          if (f.style) descriptors.style = String(f.style);
          const face = new win.FontFace(f.family, `url("${f.blobUrl}")`, descriptors);
          await face.load();
          doc.fonts.add(face);
        } catch (err) {
          this._warnings.push(`FontFace load warning (${f.family}): ${err.message || err}`);
        }
      });
      await Promise.all(loaders);
    }
    if (doc.fonts && doc.fonts.ready) {
      try {
        await doc.fonts.ready;
      } catch {
        // Ignore fonts.ready rejections on restricted documents.
      }
    }
  }

  _waitForFrame() {
    // Always schedule on the parent host window — inside a sandbox="allow-same-origin"
    // iframe without allow-scripts, WebKit blocks doc.defaultView.requestAnimationFrame().
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = setTimeout(finish, 64);
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => {
          clearTimeout(timer);
          finish();
        });
      }
    });
  }

  /**
   * Registers an extra publication font (`.ttf` / `.woff` / `.woff2`) as a Blob URL
   * so it can be preloaded via `FontFace` inside the sandboxed iframe.
   * @param {Uint8Array | ArrayBuffer} bytes
   * @param {{ family?: string, weight?: string, style?: string, mime?: string }} [meta]
   */
  registerFont(bytes, meta = {}) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const mime = meta.mime || this._detectFontMime(data);
    const family = meta.family || `EpubCustomFont_${this._fonts.length + 1}`;
    const blobKey = `font:${this._fonts.length + 1}:${family}`;
    const blobUrl = this._blobs.acquire(blobKey, data, mime);
    this._fontBlobKeys.add(blobKey);
    this._fonts.push({
      family,
      weight: meta.weight,
      style: meta.style,
      bytes: data,
      blobKey,
      blobUrl,
    });
  }

  _detectFontMime(bytes) {
    if (bytes.length >= 4) {
      // wOF2
      if (bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x32) {
        return 'font/woff2';
      }
      // wOFF
      if (bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x46) {
        return 'font/woff';
      }
      // OTTO
      if (bytes[0] === 0x4f && bytes[1] === 0x54 && bytes[2] === 0x54 && bytes[3] === 0x4f) {
        return 'font/otf';
      }
    }
    return 'font/ttf';
  }

  /**
   * Pre-registers an asset (CSS, image, font, SVG) in memory and as a ref-counted `blob:` URL.
   * @param {string} url
   * @param {Uint8Array | ArrayBuffer} bytes
   * @param {string} [mime]
   */
  registerAsset(url, bytes, mime) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const resolvedMime = mime || guessMimeFallback(url);
    const blobKey = `asset:${url}`;
    this._blobs.acquire(blobKey, data, resolvedMime);
    this._assetBlobKeys.add(blobKey);
    this._assets.set(url, { bytes: data, mime: resolvedMime, blobKey });

    try {
      const resolved = new URL(url, this.currentUrl || window.location.href).href;
      if (resolved !== url) {
        this._assets.set(resolved, { bytes: data, mime: resolvedMime, blobKey });
      }
    } catch {
      // Ignore relative URL resolution failure for virtual archive keys.
    }
  }

  /** Clears registered assets and revokes their `blob:` URLs. */
  clearAssets() {
    this._blobs.releaseScope(this._assetBlobKeys);
    this._assetBlobKeys.clear();
    this._assets.clear();
  }

  _applyReaderStyles(doc) {
    let styleEl = doc.getElementById('__epub-reader-style__');
    if (!styleEl) {
      styleEl = doc.createElement('style');
      styleEl.id = '__epub-reader-style__';
      (doc.head || doc.documentElement).appendChild(styleEl);
    }

    const pageW = Math.max(100, Math.round(this.width));
    const pageH = Math.max(100, Math.round(this.height));
    const gap = Math.max(0, Math.round(this.columnGap));

    const prefs = this.displayPrefs || {};
    const theme = prefs.theme || 'light';
    const fontPct = Math.max(70, Math.min(300, Number(prefs.fontSizePct) || 100));
    const fontMap = {
      author: '',
      serif: 'Georgia, "Times New Roman", serif',
      sans: 'system-ui, -apple-system, "Segoe UI", sans-serif',
      mono: '"Cascadia Mono", Consolas, ui-monospace, monospace',
      dyslexic: '"OpenDyslexic", "Comic Sans MS", system-ui, sans-serif',
    };
    const chosenFont = fontMap[prefs.fontFamily] || '';
    const marginPx = prefs.marginPx !== null && prefs.marginPx !== undefined ? Math.max(8, Math.min(80, Number(prefs.marginPx) || 24)) : null;
    const lineHeight = prefs.lineHeight ? Math.max(1.15, Math.min(2.4, Number(prefs.lineHeight))) : null;
    const themeCss =
      theme === 'sepia'
        ? 'background: #f4ecd8 !important; color: #3b2f1e !important;'
        : theme === 'dark'
          ? 'background: #121214 !important; color: #e4e4e7 !important;'
          : theme === 'high-contrast'
            ? 'background: #000000 !important; color: #ffffff !important;'
            : '';
    const linkCss =
      theme === 'dark' || theme === 'high-contrast'
        ? 'a { color: #7dd3fc !important; }'
        : theme === 'sepia'
          ? 'a { color: #7c2d12 !important; }'
          : '';
    const userTypographyCss = `
      ${chosenFont ? `body, p, li, div, span, td, th { font-family: ${chosenFont} !important; }` : ''}
      ${fontPct !== 100 ? `body { font-size: ${fontPct}% !important; }` : ''}
      ${lineHeight ? `body, p, li { line-height: ${lineHeight} !important; }` : ''}
      ${marginPx !== null ? `body { padding-left: ${marginPx}px !important; padding-right: ${marginPx}px !important; }` : ''}
      ${themeCss ? `html, body { ${themeCss} }` : ''}
      ${linkCss}
      body, p, li, div, h1, h2, h3, h4, h5, h6, td, th, blockquote {
        overflow-wrap: break-word !important;
        word-wrap: break-word !important;
        max-width: 100% !important;
        box-sizing: border-box !important;
      }
      pre, code {
        white-space: pre-wrap !important;
        overflow-wrap: anywhere !important;
        max-width: 100% !important;
      }
      table {
        table-layout: fixed !important;
        width: 100% !important;
      }
    `;

    // Read body author horizontal padding so symmetrical book margins apply per-page column.
    let colWidth = pageW;
    let effectiveGap = gap;
    if (this.paginated && doc.body && doc.defaultView) {
      if (marginPx !== null) {
        const horizPad = marginPx * 2;
        if (horizPad > 0 && horizPad < pageW * 0.55) {
          colWidth = Math.max(80, Math.round(pageW - horizPad));
          effectiveGap = Math.max(gap, Math.round(horizPad));
        }
      } else {
        const prevStyle = styleEl.textContent;
        styleEl.textContent = '';
        const cs = doc.defaultView.getComputedStyle(doc.body);
        const padL = parseFloat(cs.paddingLeft) || 0;
        const padR = parseFloat(cs.paddingRight) || 0;
        styleEl.textContent = prevStyle;
        const horizPad = padL + padR;
        if (horizPad > 0 && horizPad < pageW * 0.5) {
          colWidth = Math.max(80, Math.round(pageW - horizPad));
          effectiveGap = Math.max(gap, Math.round(horizPad));
        }
      }
    }

    if (this.paginated) {
      this._columnStride = colWidth + effectiveGap;
      styleEl.textContent = `
        html {
          margin: 0 !important;
          padding: 0 !important;
          width: ${pageW}px !important;
          height: ${pageH}px !important;
          overflow: hidden !important;
          box-sizing: border-box !important;
        }
        body {
          margin: 0 !important;
          height: ${pageH}px !important;
          box-sizing: border-box !important;
          column-width: ${colWidth}px !important;
          column-gap: ${effectiveGap}px !important;
          column-fill: auto !important;
          -webkit-column-break-inside: auto;
          overflow: visible !important;
        }
        ${userTypographyCss}
        img, svg, figure, table, pre {
          max-width: 100% !important;
          break-inside: avoid;
          page-break-inside: avoid;
          -webkit-column-break-inside: avoid;
        }
        h1, h2, h3, h4, h5, h6 {
          break-after: avoid;
          page-break-after: avoid;
        }
        tr {
          break-inside: avoid;
          page-break-inside: avoid;
        }
      `;
    } else {
      this._columnStride = pageW;
      styleEl.textContent = `
        html {
          margin: 0 !important;
          padding: 0 !important;
          width: 100% !important;
          max-width: ${pageW}px !important;
          height: auto !important;
          overflow-x: hidden !important;
          overflow-y: auto !important;
          box-sizing: border-box !important;
        }
        body {
          margin: 0 !important;
          width: 100% !important;
          height: auto !important;
          column-width: auto !important;
          column-gap: normal !important;
          overflow-x: hidden !important;
          box-sizing: border-box !important;
        }
        ${userTypographyCss}
        img, svg, figure, table, pre {
          max-width: 100% !important;
          height: auto !important;
        }
      `;
    }
  }

  /**
   * Single read-only batch extraction of line/element rects into the 32-byte
   * `GeomRecord` zero-copy binary ABI buffer inside `epub-core` WASM.
   */
  _computeLayoutAndPagination(doc) {
    const win = doc.defaultView;
    const html = doc.documentElement;
    const body = doc.body;
    if (!win || !html || !body) return;

    const pageW = Math.max(1, this.width);
    const pageH = Math.max(1, this.height);
    const stride = Math.max(1, this._columnStride || pageW);

    if (!this.paginated) {
      const docH = Math.max(pageH, html.scrollHeight || body.scrollHeight || pageH);
      this._documentHeight = docH;
      this._pageCount = 1;
      this._currentPage = 0;
      this._pages = [
        {
          page_index: 0,
          start_y: 0,
          end_y: docH,
          startX: 0,
          endX: pageW,
          rectCount: 0,
          hasContent: true,
        },
      ];
      return;
    }

    // Batch DOM reads (zero writes interleaved!).
    const rootRect = html.getBoundingClientRect();
    const zoomFactor = getZoomFactor(html);
    const scrollLeftLogical = this._getLogicalScrollLeft(html);
    const records = [];
    let nodeId = 1;

    // 1. Collect line rects from text nodes using Range.getClientRects().
    const range = doc.createRange();
    const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let textNode;
    while ((textNode = walker.nextNode()) && records.length < MAX_GEOM_RECORDS) {
      const text = textNode.nodeValue || '';
      if (!text || !text.trim()) continue;
      try {
        range.selectNodeContents(textNode);
        const rects = range.getClientRects();
        const curNodeId = nodeId++;
        const len = text.length;
        for (let i = 0; i < rects.length && records.length < MAX_GEOM_RECORDS; i++) {
          const r = rects[i];
          if (!r || !(r.width > 0.25) || !(r.height > 0.25)) continue;
          const n = normalizeRectForRoot(r, rootRect, scrollLeftLogical, zoomFactor);
          if (!Number.isFinite(n.x) || !Number.isFinite(n.y) || !Number.isFinite(n.w) || !Number.isFinite(n.h)) {
            continue;
          }
          records.push([curNodeId, 0, len, n.x, n.y, n.w, n.h, FLAG_TEXT_LINE]);
        }
      } catch {
        // Skip detached or unselectable text nodes.
      }
    }

    // 2. Collect bounding rects for headings & atomic elements.
    const atomicEls = body.querySelectorAll('h1,h2,h3,h4,h5,h6,img,svg,table,pre,blockquote');
    for (let i = 0; i < atomicEls.length && records.length < MAX_GEOM_RECORDS; i++) {
      const el = atomicEls[i];
      const r = el.getBoundingClientRect();
      if (!r || !(r.width > 0.25) || !(r.height > 0.25)) continue;
      const n = normalizeRectForRoot(r, rootRect, scrollLeftLogical, zoomFactor);
      if (!Number.isFinite(n.x) || !Number.isFinite(n.y) || !Number.isFinite(n.w) || !Number.isFinite(n.h)) {
        continue;
      }
      const tag = el.tagName.toLowerCase();
      const flags = /^h[1-6]$/.test(tag) ? FLAG_HEADING : FLAG_ATOMIC;
      records.push([nodeId++, 0, 0, n.x, n.y, n.w, n.h, flags]);
    }

    // 3. Pass rects through the 32-byte zero-copy WASM binary ABI buffer.
    let report = null;
    if (
      this.domCore &&
      _domWasmInitOutput &&
      _domWasmInitOutput.memory &&
      typeof this.domCore.alloc_geom_buffer === 'function' &&
      typeof this.domCore.compute_pages_from_buffer === 'function'
    ) {
      const count = records.length;
      const ptr = this.domCore.alloc_geom_buffer(count);
      if (count > 0) {
        // NEVER cache typed-array views across allocating WASM calls!
        const memBuf = _domWasmInitOutput.memory.buffer;
        const u32View = new Uint32Array(memBuf, ptr, count * GEOM_WORDS_PER_RECORD);
        const f32View = new Float32Array(memBuf, ptr, count * GEOM_WORDS_PER_RECORD);
        for (let i = 0; i < count; i++) {
          const rec = records[i];
          const base = i * GEOM_WORDS_PER_RECORD;
          u32View[base + 0] = rec[0] >>> 0;
          u32View[base + 1] = rec[1] >>> 0;
          u32View[base + 2] = rec[2] >>> 0;
          f32View[base + 3] = rec[3];
          f32View[base + 4] = rec[4];
          f32View[base + 5] = rec[5];
          f32View[base + 6] = rec[6];
          u32View[base + 7] = rec[7] >>> 0;
        }
      }
      try {
        report = this.domCore.compute_pages_from_buffer(count, stride, pageH, this._isRtl);
      } catch (err) {
        this._warnings.push(`WASM pagination fallback: ${err.message || err}`);
      }
    }

    // Normalize pagination output to match Blitz `PageSlice` + Plan D fields.
    if (report && Array.isArray(report.pages) && report.pages.length > 0) {
      if (Array.isArray(report.warnings) && report.warnings.length) {
        this._warnings.push(...report.warnings);
      }
      this._pages = report.pages.map((p, idx) => {
        const pageIndex = p.pageIndex !== undefined ? p.pageIndex : idx;
        const startX = p.startX !== undefined ? p.startX : pageIndex * stride;
        const endX = p.endX !== undefined ? p.endX : startX + stride;
        return {
          page_index: pageIndex,
          start_y: pageIndex * pageH,
          end_y: (pageIndex + 1) * pageH,
          startX,
          endX,
          rectCount: p.rectCount !== undefined ? p.rectCount : 0,
          hasContent: p.hasContent !== undefined ? Boolean(p.hasContent) : true,
        };
      });
      this._pageCount = Math.max(1, report.pageCount || this._pages.length);
    } else {
      // Fallback column count from scrollWidth with phantom trailing column guard.
      const totalW = Math.max(pageW, html.scrollWidth || body.scrollWidth || pageW);
      let count = Math.max(1, Math.ceil((totalW - 2) / stride));
      if (count > 1 && records.length > 0) {
        const maxRight = records.reduce((mx, r) => Math.max(mx, r[3] + r[5]), 0);
        const contentPages = Math.max(1, Math.ceil((maxRight - 2) / stride));
        count = Math.min(count, contentPages);
      }
      this._pages = [];
      for (let i = 0; i < count; i++) {
        this._pages.push({
          page_index: i,
          start_y: i * pageH,
          end_y: (i + 1) * pageH,
          startX: i * stride,
          endX: (i + 1) * stride,
          rectCount: 0,
          hasContent: true,
        });
      }
      this._pageCount = count;
    }

    this._documentHeight = this._pageCount * pageH;
    this._currentPage = Math.max(0, Math.min(this._currentPage, this._pageCount - 1));
  }

  _getLogicalScrollLeft(scrollEl) {
    if (!scrollEl) return 0;
    const raw = scrollEl.scrollLeft || 0;
    if (!this._isRtl) return Math.max(0, raw);
    if (this._rtlScrollType === 'negative') return Math.max(0, -raw);
    if (this._rtlScrollType === 'positive') {
      return Math.max(0, getMaxScrollLeft(scrollEl) - raw);
    }
    return Math.max(0, raw);
  }

  _applyScrollPosition(doc) {
    const html = doc && doc.documentElement;
    if (!html) return;

    if (!this.paginated) {
      html.scrollTop = this._scrollY;
      html.scrollLeft = 0;
      this._scrollLeft = 0;
      return;
    }

    const stride = Math.max(1, this._columnStride || this.width);
    const target = this._currentPage * stride;
    if (!this._isRtl) {
      html.scrollLeft = target;
    } else if (this._rtlScrollType === 'negative') {
      html.scrollLeft = -target;
    } else if (this._rtlScrollType === 'positive') {
      html.scrollLeft = Math.max(0, getMaxScrollLeft(html) - target);
    } else {
      html.scrollLeft = target;
    }
    this._scrollLeft = target;
    this._scrollY = this._currentPage * this.height;
  }

  _extractToc(doc) {
    const entries = [];
    const html = doc.documentElement;
    const rootRect = html ? html.getBoundingClientRect() : { left: 0, top: 0 };
    const zoomFactor = getZoomFactor(html);
    const scrollLeftLogical = this._getLogicalScrollLeft(html);
    const stride = Math.max(1, this._columnStride || this.width);

    // Query h1–h6 headings in the live DOM.
    const headings = doc.querySelectorAll('h1, h2, h3, h4, h5, h6');
    for (const el of headings) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const level = Number(el.tagName[1]) || 1;
      const rect = el.getBoundingClientRect();
      const norm = normalizeRectForRoot(rect, rootRect, scrollLeftLogical, zoomFactor);
      const pageIndex = this.paginated
        ? Math.max(0, Math.min(this._pageCount - 1, Math.floor((norm.x + 2) / stride)))
        : 0;
      entries.push({
        level,
        text,
        id: el.id || undefined,
        y: Math.round(this.paginated ? pageIndex * this.height + norm.y : norm.y),
        pageIndex,
      });
    }

    // Merge EPUB NAV/NCX TOC items when loaded from an EPUB archive.
    if (this._isEpubArchive && this._archiveToc.length) {
      for (const item of this._archiveToc) {
        const label = item.label || item.title || item.text || '';
        if (!label) continue;
        const already = entries.some((e) => e.text === label);
        if (!already) {
          entries.push({
            level: item.level || 1,
            text: label,
            id: item.href || item.id || undefined,
            href: item.href || undefined,
            y: 0,
            pageIndex: 0,
          });
        }
      }
    }

    this._toc = entries;
  }

  _bindIframeEvents(doc) {
    const win = doc.defaultView;
    const listen = (target, type, handler, opts) => {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, handler, opts);
      this._docUnsubs.push(() => {
        try {
          target.removeEventListener(type, handler, opts);
        } catch {
          // Ignore teardown errors if document already unloaded.
        }
      });
    };

    // Note on WebKit Bug 218086:
    // Sandboxed iframes without `allow-scripts` can occasionally suppress certain
    // synthetic or focus events in older WebKit builds. We DO NOT add `allow-scripts`
    // (which would defeat the sandbox!). Instead, we attach listeners directly to
    // the parent-controlled `contentDocument` and also expose host-side wheel/click/
    // keyboard hooks (`hitTest`, `clickAt`, `nextPage`, `prevPage`).
    try {
      listen(doc, 'click', (e) => {
        const target = e.target;
        const anchor = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
        if (!anchor) return;
        const href = anchor.getAttribute('href');
        if (!href) return;
        e.preventDefault();
        this._handleLinkClick(href, doc);
      });

      listen(doc, 'keydown', (e) => {
        if (e.key === 'ArrowRight' || e.key === 'PageDown') {
          e.preventDefault();
          this.nextPage();
        } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
          e.preventDefault();
          this.prevPage();
        } else if (e.key === 'Home') {
          e.preventDefault();
          this.goToPage(0);
        } else if (e.key === 'End') {
          e.preventDefault();
          this.goToPage(this._pageCount - 1);
        }
      });

      // Prevent Tab/focus navigation from leaving `scrollLeft` misaligned between columns.
      listen(doc, 'focusin', () => {
        if (!this.paginated) return;
        const snap = () => {
          const activeDoc = this._getIframeDoc();
          if (!activeDoc || !activeDoc.documentElement) return;
          const actual = this._getLogicalScrollLeft(activeDoc.documentElement);
          const stride = Math.max(1, this._columnStride || this.width);
          const expected = this._currentPage * stride;
          if (Math.abs(actual - expected) > 1) {
            const focusedPage = Math.max(0, Math.min(this._pageCount - 1, Math.round(actual / stride)));
            this._currentPage = focusedPage;
            this._applyScrollPosition(activeDoc);
            this._announcePage();
            this._emitChange();
          }
        };
        snap();
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(snap);
        }
      });

      listen(
        doc,
        'wheel',
        (e) => {
          e.preventDefault();
          this.scrollBy(e.deltaY);
        },
        { passive: false },
      );

      listen(doc, 'selectionchange', () => {
        this._emitChange();
      });
    } catch (err) {
      this._warnings.push(`Event listener warning (possible WebKit sandbox quirk): ${err.message || err}`);
    }
  }

  _detachDocListeners() {
    for (const unsub of this._docUnsubs) {
      unsub();
    }
    this._docUnsubs = [];
  }

  async _handleLinkClick(href, doc) {
    const trimmed = String(href || '').trim();
    if (!trimmed) return { action: 'none' };

    if (isDangerousScheme(trimmed)) {
      this._blockedRequests.push(trimmed);
      return { action: 'none' };
    }

    // Internal #fragment jump
    if (trimmed.startsWith('#')) {
      const frag = decodeURIComponent(trimmed.slice(1));
      return this._jumpToFragment(frag, doc);
    }

    // External http(s) link
    if (isRemoteHttpUrl(trimmed)) {
      if (this.onExternalLink) {
        this.onExternalLink(trimmed);
      }
      return { action: 'navigate', href: trimmed };
    }

    // Archive internal chapter link
    if (this._isEpubArchive) {
      const [relPath, frag] = trimmed.split('#');
      try {
        const curPath = this.currentUrl.startsWith('epub://archive/')
          ? this.currentUrl.slice('epub://archive/'.length)
          : '';
        const targetPath = this._resolveArchivePath(curPath, relPath);
        const bytes = this._readArchiveEntry(targetPath);
        if (bytes) {
          const text = new TextDecoder('utf-8').decode(bytes);
          await this.loadSource(text, {
            baseUrl: `epub://archive/${targetPath}`,
            isXhtml: /\.(xhtml|xht|xml)$/i.test(targetPath),
            _fromArchive: true,
            _archivePath: targetPath,
          });
          if (frag) this._jumpToFragment(frag, this._getIframeDoc());
          return { action: 'navigate', href: targetPath };
        }
      } catch (err) {
        this._warnings.push(`Blocked archive navigation "${trimmed}": ${err.message}`);
      }
      return { action: 'none' };
    }

    // Same-origin chapter URL navigation
    try {
      const targetUrl = new URL(trimmed, this.currentUrl);
      const currentOrigin = new URL(this.currentUrl, window.location.href).origin;
      if (targetUrl.origin === currentOrigin && targetUrl.protocol.startsWith('http')) {
        await this.loadUrl(targetUrl.href);
        if (targetUrl.hash) {
          this._jumpToFragment(decodeURIComponent(targetUrl.hash.slice(1)), this._getIframeDoc());
        }
        return { action: 'navigate', href: targetUrl.href };
      }
      if (this.onExternalLink) {
        this.onExternalLink(targetUrl.href);
      }
      return { action: 'navigate', href: targetUrl.href };
    } catch {
      return { action: 'none' };
    }
  }

  _jumpToFragment(fragmentId, doc) {
    if (!doc || !fragmentId) return { action: 'none' };
    const target = doc.getElementById(fragmentId) || doc.querySelector(`[name="${CSS.escape ? CSS.escape(fragmentId) : fragmentId}"]`);
    if (!target) return { action: 'none' };

    const html = doc.documentElement;
    const rootRect = html.getBoundingClientRect();
    const zoomFactor = getZoomFactor(html);
    const scrollLeftLogical = this._getLogicalScrollLeft(html);
    const norm = normalizeRectForRoot(target.getBoundingClientRect(), rootRect, scrollLeftLogical, zoomFactor);

    if (this.paginated) {
      const stride = Math.max(1, this._columnStride || this.width);
      const targetPage = Math.max(0, Math.min(this._pageCount - 1, Math.floor((norm.x + 2) / stride)));
      this._currentPage = targetPage;
      this._applyScrollPosition(doc);
      this._announcePage();
      this._emitChange();
      return { action: 'fragment', targetPage, targetY: targetPage * this.height };
    }

    this._scrollY = Math.max(0, Math.round(norm.y));
    this._applyScrollPosition(doc);
    this._emitChange();
    return { action: 'fragment', targetPage: 0, targetY: this._scrollY };
  }

  /** Re-applies zoom, scroll position, and live region announcements. */
  render() {
    if (this._wrapper) {
      this._wrapper.style.width = `${Math.round(this.width * this.zoom)}px`;
      this._wrapper.style.height = `${Math.round(this.height * this.zoom)}px`;
    }
    if (this._stage) {
      this._stage.style.width = `${this.width}px`;
      this._stage.style.height = `${this.height}px`;
      this._stage.style.transform = this.zoom === 1 ? 'none' : `scale(${this.zoom})`;
    }
    const doc = this._getIframeDoc();
    if (doc) {
      this._applyScrollPosition(doc);
    }
    this._announcePage();
  }

  /** Updates viewport dimensions, HiDPI scale, and optical zoom (reflow only when w/h change). */
  setViewport(width, height, hidpiScale = this.hidpiScale, zoom = this.zoom) {
    const sizeChanged = width !== this.width || height !== this.height;
    this.width = width;
    this.height = height;
    this.hidpiScale = hidpiScale;
    this.zoom = zoom;

    const doc = this._getIframeDoc();
    if (doc && sizeChanged) {
      this._applyReaderStyles(doc);
      this._computeLayoutAndPagination(doc);
      this._extractToc(doc);
    }
    this.render();
    this._emitChange();
  }

  /** Sets optical zoom while keeping line breaks and pagination invariant. */
  setZoom(zoom) {
    this.setViewport(this.width, this.height, this.hidpiScale, zoom);
  }

  /** Toggles between paginated CSS multi-column mode and continuous scroll mode. */
  setPaginated(paginated) {
    this.paginated = Boolean(paginated);
    const doc = this._getIframeDoc();
    if (doc) {
      this._applyReaderStyles(doc);
      this._computeLayoutAndPagination(doc);
      this._extractToc(doc);
    }
    this.render();
    this._emitChange();
  }

  goToPage(pageIndex) {
    this.paginated = true;
    const target = Math.max(0, Math.min(this._pageCount - 1, Number(pageIndex) || 0));
    this._currentPage = target;
    const doc = this._getIframeDoc();
    if (doc) {
      this._applyReaderStyles(doc);
      this._applyScrollPosition(doc);
    }
    this._announcePage();
    this._emitChange();
    return this._currentPage;
  }

  nextPage() {
    if (this._currentPage < this._pageCount - 1) {
      return this.goToPage(this._currentPage + 1);
    }
    return this._currentPage;
  }

  prevPage() {
    if (this._currentPage > 0) {
      return this.goToPage(this._currentPage - 1);
    }
    return this._currentPage;
  }

  scrollBy(dy) {
    if (this.paginated) {
      if (dy > 20) return this.nextPage();
      if (dy < -20) return this.prevPage();
      return this._currentPage;
    }
    const maxY = Math.max(0, this._documentHeight - this.height);
    this._scrollY = Math.max(0, Math.min(maxY, this._scrollY + dy));
    const doc = this._getIframeDoc();
    if (doc) this._applyScrollPosition(doc);
    this._emitChange();
    return this._scrollY;
  }

  getMetrics() {
    const rw = Math.round(this.width * this.hidpiScale * this.zoom);
    const rh = Math.round(this.height * this.hidpiScale * this.zoom);
    return {
      pageWidth: this.width,
      pageHeight: this.height,
      renderWidth: rw,
      renderHeight: rh,
      scale: this.hidpiScale,
      zoom: this.zoom,
      paginated: this.paginated,
      currentPage: this._currentPage,
      pageCount: this._pageCount,
      scrollY: this._scrollY,
      scrollLeft: this._scrollLeft,
      documentHeight: this._documentHeight,
      title: this._title,
      backend: 'dom',
      sanitizer: this._sanitizerName,
      warnings: [...this._warnings],
    };
  }

  getPages() {
    return this._pages.map((p) => ({ ...p }));
  }

  getToc() {
    return this._toc.map((t) => ({ ...t }));
  }

  getSelectedText() {
    const doc = this._getIframeDoc();
    if (!doc) return '';
    const sel = doc.getSelection ? doc.getSelection() : (doc.defaultView && doc.defaultView.getSelection ? doc.defaultView.getSelection() : null);
    return sel ? String(sel.toString() || '') : '';
  }

  clearSelection() {
    const doc = this._getIframeDoc();
    if (doc) {
      const sel = doc.getSelection ? doc.getSelection() : (doc.defaultView && doc.defaultView.getSelection ? doc.defaultView.getSelection() : null);
      if (sel && typeof sel.removeAllRanges === 'function') {
        sel.removeAllRanges();
      }
    }
    this._emitChange();
  }

  hitTest(cssX, cssY) {
    const doc = this._getIframeDoc();
    if (!doc || typeof doc.elementFromPoint !== 'function') {
      return { hit: false, cursor: 'default' };
    }
    const el = doc.elementFromPoint(cssX, cssY);
    if (!el) return { hit: false, cursor: 'default' };
    const anchor = typeof el.closest === 'function' ? el.closest('a[href]') : null;
    const href = anchor ? anchor.getAttribute('href') : undefined;
    return {
      hit: true,
      tag: el.tagName ? el.tagName.toLowerCase() : undefined,
      id: el.id || undefined,
      href,
      cursor: href ? 'pointer' : 'text',
    };
  }

  async clickAt(cssX, cssY) {
    const info = this.hitTest(cssX, cssY);
    if (info && info.href) {
      return await this._handleLinkClick(info.href, this._getIframeDoc());
    }
    return { action: 'none' };
  }

  setDisplayPrefs(prefs = {}) {
    const prevAnchor = this.getCurrentAnchor();
    this.displayPrefs = { ...this.displayPrefs, ...prefs };
    const doc = this._getIframeDoc();
    if (doc) {
      this._applyReaderStyles(doc);
      this._computeLayoutAndPagination(doc);
      this._extractToc(doc);
      if (prevAnchor && (prevAnchor.sectionId || prevAnchor.quote)) {
        this.goToAnchor(prevAnchor);
      }
    }
    this._emitChange();
  }

  getDisplayPrefs() {
    return { ...this.displayPrefs };
  }

  getCurrentAnchor() {
    const doc = this._getIframeDoc();
    let quote = this.getSelectedText().trim().slice(0, 80);
    let sectionId = '';
    if (doc) {
      const toc = this.getToc();
      const matching = [...toc].reverse().find((t) => (t.pageIndex || 0) <= this.currentPage);
      if (matching?.id) sectionId = matching.id;
      if (!quote && doc.body) {
        const pageEls = doc.querySelectorAll('h1, h2, h3, p, li');
        for (const el of pageEls) {
          const r = el.getBoundingClientRect();
          if (this.paginated ? (r.left >= -2 && r.left < this.width) : (r.top >= -2 && r.top < this.height)) {
            const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (txt.length >= 6) { quote = txt.slice(0, 80); break; }
          }
        }
      }
    }
    return {
      pageIndex: this.currentPage,
      spineHref: this._currentSpineHref || this.currentUrl || '',
      sectionId,
      quote: quote || undefined,
    };
  }

  goToAnchor(anchor) {
    if (!anchor) return this.currentPage;
    if (typeof anchor === 'number') return this.goToPage(anchor);
    const doc = this._getIframeDoc();
    if (doc && anchor.sectionId) {
      const el = doc.getElementById(anchor.sectionId);
      if (el) {
        const r = el.getBoundingClientRect();
        if (this.paginated) {
          const stride = Math.max(1, this._columnStride || this.width);
          const scrollX = doc.documentElement.scrollLeft + r.left;
          return this.goToPage(Math.max(0, Math.round(scrollX / stride)));
        }
        el.scrollIntoView({ behavior: 'auto', block: 'start' });
        return this.currentPage;
      }
    }
    if (doc && anchor.quote) {
      const needle = String(anchor.quote).trim().toLowerCase().slice(0, 40);
      if (needle.length >= 4) {
        const blocks = doc.querySelectorAll('h1, h2, h3, h4, p, li, td, figcaption');
        for (const el of blocks) {
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (txt.includes(needle)) {
            const r = el.getBoundingClientRect();
            if (this.paginated) {
              const stride = Math.max(1, this._columnStride || this.width);
              const scrollX = doc.documentElement.scrollLeft + r.left;
              return this.goToPage(Math.max(0, Math.round(scrollX / stride)));
            }
            el.scrollIntoView({ behavior: 'auto', block: 'start' });
            return this.currentPage;
          }
        }
      }
    }
    if (typeof anchor.pageIndex === 'number') {
      return this.goToPage(Math.min(this._pageCount - 1, Math.max(0, anchor.pageIndex)));
    }
    return this.currentPage;
  }

  getSecurityReport() {
    return {
      sandbox: IFRAME_SANDBOX,
      allowScripts: false,
      csp: this.csp,
      sanitizer: this._sanitizerName,
      warnings: [...this._warnings],
      blockedRequests: [...this._blockedRequests],
      activeBlobUrls: this._blobs.size,
    };
  }

  getBackendInfo() {
    const mem = _domWasmInitOutput && _domWasmInitOutput.memory;
    return {
      backend: 'dom',
      engine: 'Host DOM + epub-core WASM',
      wasmLoaded: Boolean(this.domCore),
      wasmMemoryBytes: mem ? mem.buffer.byteLength : 0,
      sandbox: IFRAME_SANDBOX,
      allowScripts: false,
      csp: this.csp,
      sanitizer: this._sanitizerName,
      rtlScrollType: this._rtlScrollType,
      isEpubArchive: this._isEpubArchive,
      fontCount: this._fonts.length,
      activeBlobUrls: this._blobs.size,
      warnings: [...this._warnings],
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
    if (this._destroyed) return;
    this._destroyed = true;

    this._detachDocListeners();
    for (const unsub of this._unsubs) {
      unsub();
    }
    this._unsubs = [];

    this._blobs.releaseAll();
    this._chapterBlobKeys.clear();
    this._assetBlobKeys.clear();
    this._fontBlobKeys.clear();
    this._assets.clear();
    this._fonts = [];

    if (this.domCore) {
      try {
        if (typeof this.domCore.close_epub === 'function') this.domCore.close_epub();
        if (typeof this.domCore.free === 'function') this.domCore.free();
      } catch {
        // Ignore WASM teardown errors.
      }
      this.domCore = null;
    }

    if (this._wrapper && this._wrapper.parentElement) {
      this._wrapper.parentElement.removeChild(this._wrapper);
    }
    this._wrapper = null;
    this._stage = null;
    this.iframe = null;
    this._liveRegion = null;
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
 * Drop-in factory to initialize `epub-core` WASM and create a `DomEpubReader` instance.
 */
export async function createDomEpubReader(options = {}) {
  await ensureDomWasmReady(options.wasmInput);
  return new DomEpubReader(options);
}
