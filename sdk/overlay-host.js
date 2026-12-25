/**
 * Engine-Agnostic 8-Layer Reader Overlay SDK (`OverlayHost`)
 *
 * Decouples ALL reader UX from the underlying rendering engine:
 *   z:1 — Swappable Surface (Blitz WASM canvas | Mode 2 PDF canvas | Open-KFX SVG | Plan D DOM)
 *   z:2 — Highlights, Search Hits & TTS Word Box
 *   z:3 — Flat Single-Alpha Text Selection (zero double-alpha seams)
 *   SR  — Structured Semantic Screen-Reader Tree (headings, lists, tables, figures)
 *   z:4 — Pointer Interaction Layer (forward/backward/double/triple-click selection)
 *   z:6 — Proportionally Scaled Live Form Controls & Tight Per-Line Hyperlinks
 *   z:7 — Commit-Parity `perfect-freehand` Ink & Shapes (zero post-confirm reshaping!)
 *   z:8 — Forensic Session Watermark
 *
 * Minimal 4-method `IRenderEngine` adapter contract:
 *   1. mountSurface(pageIndex, pageBox, scale)
 *   2. getWordBoxes(pageIndex)          -> text.json v2 schema
 *   3. getSemanticsLinksForms(pageIndex) -> { links, forms, semantics }
 *   4. resolveAnchor(anchor)            -> pageIndex | -1
 */
import { getStroke } from '../mode2-poc/node_modules/perfect-freehand/dist/esm/index.mjs';

export const HIGHLIGHT_COLORS = Object.freeze({
  yellow: 'rgba(250, 204, 21, 0.42)',
  green: 'rgba(74, 222, 128, 0.38)',
  blue: 'rgba(96, 165, 250, 0.38)',
  pink: 'rgba(244, 114, 182, 0.38)',
});

export const INK_STROKE_OPTS = Object.freeze({
  thinning: 0.5,
  smoothing: 0.5,
  streamline: 0.5,
  simulatePressure: false,
});

export function getSvgPathFromStroke(stroke) {
  if (!stroke?.length) return '';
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

export function computeInkPathD(stroke, pageW, pageH) {
  if (!stroke?.pts?.length) return '';
  const ptsPx = stroke.pts.map(([u, v, p]) => [u * pageW, v * pageH, p ?? 0.5]);
  const sizePx = Math.max(1.5, (stroke.widthNorm || 0.006) * pageW);
  return getSvgPathFromStroke(getStroke(ptsPx, { size: sizePx, ...INK_STROKE_OPTS }));
}

export function serializeStroke(stroke) {
  return {
    id: stroke.id,
    color: stroke.color,
    widthNorm: stroke.widthNorm,
    pts: stroke.pts,
  };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function uid(prefix = 'ann') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export class OverlayHost {
  /**
   * @param {Object} opts
   * @param {HTMLElement} opts.container
   * @param {Object} opts.adapter Implements { getPageSize, getWordBoxes, getSemanticsLinksForms, resolveAnchor, onLink }
   * @param {string} [opts.watermark]
   * @param {Function} [opts.onChange]
   */
  constructor(opts = {}) {
    this.container = opts.container;
    this.adapter = opts.adapter;
    this.watermark = opts.watermark || '';
    this.onChange = opts.onChange || null;

    this.pageIndex = 0;
    this.tool = 'select'; // select | highlight | pen | rect | ellipse | underline | eraser
    this.highlightColor = 'yellow';
    this.penColor = '#1d4ed8';
    this.penWidthPx = 3;

    this.wordData = null;
    this.overlayMeta = { links: [], forms: [], semantics: [] };
    this.selection = null; // { anchor: { wi, ci }, focus: { wi, ci } }
    this.selectedText = '';
    this._selecting = false;

    this.highlightsByPage = new Map();
    this.strokesByPage = new Map();
    this.shapesByPage = new Map();
    this.searchRectsByPage = new Map();
    this.formValues = {};
    this.activeStroke = null;
    this.activeShape = null;

    this._buildLayers();
    this._bindEvents();
  }

  _buildLayers() {
    this.pageBox = document.createElement('div');
    this.pageBox.className = 'oh-page-box';
    this.pageBox.style.cssText = 'position:relative;overflow:hidden;background:#fcfaf5;box-shadow:0 2px 12px rgba(0,0,0,0.18);margin:0 auto;';

    this.surfaceLayer = document.createElement('div');
    this.surfaceLayer.className = 'oh-surface-layer';
    this.surfaceLayer.style.cssText = 'position:absolute;inset:0;z-index:1;pointer-events:none;';

    this.hlLayer = document.createElement('div');
    this.hlLayer.className = 'oh-hl-layer';
    this.hlLayer.style.cssText = 'position:absolute;inset:0;z-index:2;pointer-events:none;mix-blend-mode:multiply;';

    this.selLayer = document.createElement('div');
    this.selLayer.className = 'oh-sel-layer';
    this.selLayer.style.cssText = 'position:absolute;inset:0;z-index:3;pointer-events:none;opacity:0.30;';

    this.srLayer = document.createElement('div');
    this.srLayer.className = 'oh-sr-layer';
    this.srLayer.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;';

    this.interactionLayer = document.createElement('div');
    this.interactionLayer.className = 'oh-interaction-layer';
    this.interactionLayer.style.cssText = 'position:absolute;inset:0;z-index:4;cursor:text;';

    this.formLayer = document.createElement('div');
    this.formLayer.className = 'oh-form-layer';
    this.formLayer.style.cssText = 'position:absolute;left:0;top:0;z-index:6;pointer-events:none;transform-origin:0 0;';

    this.inkWrap = document.createElement('div');
    this.inkWrap.className = 'oh-ink-wrap';
    this.inkWrap.style.cssText = 'position:absolute;inset:0;z-index:7;pointer-events:none;';
    this.inkSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.inkSvg.setAttribute('class', 'oh-ink-svg');
    this.inkSvg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    this.inkSvg.style.cssText = 'width:100%;height:100%;display:block;pointer-events:none;';
    this.inkWrap.appendChild(this.inkSvg);

    this.watermarkEl = document.createElement('div');
    this.watermarkEl.className = 'oh-watermark';
    this.watermarkEl.style.cssText = 'position:absolute;right:8px;bottom:4px;z-index:8;pointer-events:none;font:10px/1.2 system-ui,sans-serif;color:rgba(100,116,139,0.55);';
    this.watermarkEl.textContent = this.watermark;

    this.pageBox.append(
      this.surfaceLayer,
      this.hlLayer,
      this.selLayer,
      this.srLayer,
      this.interactionLayer,
      this.formLayer,
      this.inkWrap,
      this.watermarkEl,
    );
    this.container.innerHTML = '';
    this.container.appendChild(this.pageBox);
  }

  _pageSize() {
    return this.adapter?.getPageSize?.(this.pageIndex) || { width: 520, height: 680 };
  }

  setTool(tool) {
    this.tool = tool;
    this.inkWrap.style.pointerEvents = tool === 'pen' ? 'auto' : 'none';
    this.inkWrap.style.cursor = tool === 'pen' ? 'crosshair' : 'default';
    this.interactionLayer.style.zIndex = (tool === 'rect' || tool === 'ellipse' || tool === 'underline' || tool === 'eraser') ? '7' : '4';
    this.interactionLayer.style.cursor = tool === 'select' || tool === 'highlight' ? 'text' : 'crosshair';
    this.formLayer.style.pointerEvents = 'none';
  }

  syncPage(pageIndex, scale = 1.0) {
    this.pageIndex = pageIndex;
    const { width: W, height: H } = this._pageSize();
    const sW = Math.round(W * scale);
    const sH = Math.round(H * scale);
    this.pageBox.style.width = `${sW}px`;
    this.pageBox.style.height = `${sH}px`;
    this.formLayer.style.width = `${W}px`;
    this.formLayer.style.height = `${H}px`;
    this.formLayer.style.transform = Math.abs(scale - 1) < 0.001 ? 'none' : `scale(${scale}, ${scale})`;

    this.wordData = this.adapter?.getWordBoxes?.(pageIndex) || null;
    this.overlayMeta = this.adapter?.getSemanticsLinksForms?.(pageIndex) || { links: [], forms: [], semantics: [] };
    this._renderSrTree();
    this._renderFormsAndLinks();
    this._renderHighlights();
    this._renderSelection();
    this._renderInk();
  }

  setSearchRects(pageIndex, rectsNorm) {
    if (!rectsNorm?.length) this.searchRectsByPage.delete(pageIndex);
    else this.searchRectsByPage.set(pageIndex, rectsNorm);
    if (pageIndex === this.pageIndex) this._renderHighlights();
  }

  getActiveAnchor() {
    const words = this.wordData?.words || [];
    if (!words.length) return null;
    const sample = words.slice(0, Math.min(8, words.length)).map((w) => w.t).join(' ');
    return {
      pageIndex: this.pageIndex,
      srcId: words[0].srcId ?? null,
      u16Start: words[0].u16?.[0] ?? 0,
      quote: sample,
    };
  }

  commitHighlightFromSelection(color = this.highlightColor) {
    const rects = this._computeSelectionRects();
    if (!rects.length || !this.selectedText) return null;
    const { width: W, height: H } = this._pageSize();
    const hl = {
      id: uid('hl'),
      color,
      quote: this.selectedText,
      rectsNorm: rects.map(([x, y, w, h]) => [x / W, y / H, w / W, h / H]),
    };
    const list = this.highlightsByPage.get(this.pageIndex) || [];
    list.push(hl);
    this.highlightsByPage.set(this.pageIndex, list);
    this.clearSelection();
    this._renderHighlights();
    this.onChange?.({ type: 'highlight', highlight: hl });
    return hl;
  }

  clearSelection() {
    this.selection = null;
    this.selectedText = '';
    this._renderSelection();
  }

  _toPagePt(e) {
    const { width: W, height: H } = this._pageSize();
    const r = this.pageBox.getBoundingClientRect();
    const x = clamp(((e.clientX - r.left) / Math.max(1, r.width)) * W, 0, W);
    const y = clamp(((e.clientY - r.top) / Math.max(1, r.height)) * H, 0, H);
    const p = typeof e.pressure === 'number' && e.pressure > 0 ? +e.pressure.toFixed(3) : 0.5;
    return { x, y, u: +(x / W).toFixed(5), v: +(y / H).toFixed(5), p, W, H };
  }

  _hitTestCluster(x, y) {
    const words = this.wordData?.words || [];
    if (!words.length) return null;
    let bestWi = 0;
    let bestD = Infinity;
    for (let i = 0; i < words.length; i++) {
      const [rx, ry, rw, rh] = words[i].r;
      const cx = clamp(x, rx, rx + rw);
      const cy = clamp(y, ry, ry + rh);
      const d = Math.hypot(x - cx, (y - cy) * 2.2);
      if (d < bestD) { bestD = d; bestWi = i; }
    }
    const w = words[bestWi];
    const cs = w.clusters || [];
    if (!cs.length) return { wi: bestWi, ci: 0 };
    let bestCi = 0;
    let bestCd = Infinity;
    for (let i = 0; i <= cs.length; i++) {
      const edge = i < cs.length ? cs[i][1] : (cs[cs.length - 1][1] + cs[cs.length - 1][2]);
      const d = Math.abs(x - edge);
      if (d < bestCd) { bestCd = d; bestCi = i; }
    }
    return { wi: bestWi, ci: bestCi };
  }

  _orderedSel() {
    if (!this.selection) return null;
    const { anchor, focus } = this.selection;
    if (anchor.wi < focus.wi || (anchor.wi === focus.wi && anchor.ci <= focus.ci)) return { start: anchor, end: focus };
    return { start: focus, end: anchor };
  }

  _syncSelectionText() {
    const ord = this._orderedSel();
    const words = this.wordData?.words || [];
    if (!ord || !words.length) { this.selectedText = ''; return; }
    const parts = [];
    for (let wi = ord.start.wi; wi <= ord.end.wi; wi++) {
      const w = words[wi];
      if (!w) continue;
      const cs = w.clusters || [];
      const c0 = wi === ord.start.wi ? ord.start.ci : 0;
      const c1 = wi === ord.end.wi ? ord.end.ci : cs.length;
      if (c0 >= c1) continue;
      const u0 = cs[c0] ? cs[c0][0] : 0;
      const u1 = cs[c1] ? cs[c1][0] : w.t.length;
      const s = w.t.slice(u0, u1);
      if (s) {
        parts.push(s);
        if (wi < ord.end.wi && (w.sp === 1 || !/[-–—]$/.test(s))) parts.push(' ');
      }
    }
    this.selectedText = parts.join('').replace(/\s+/g, ' ').trim();
  }

  _computeSelectionRects() {
    const ord = this._orderedSel();
    const words = this.wordData?.words || [];
    if (!ord || !words.length) return [];
    const lines = new Map();
    for (let wi = ord.start.wi; wi <= ord.end.wi; wi++) {
      const w = words[wi];
      if (!w) continue;
      const cs = w.clusters || [];
      const c0 = wi === ord.start.wi ? ord.start.ci : 0;
      const c1 = wi === ord.end.wi ? ord.end.ci : cs.length;
      if (c0 >= c1) continue;
      let x0 = Infinity; let x1 = -Infinity;
      for (let ci = c0; ci < c1; ci++) {
        x0 = Math.min(x0, cs[ci][1]);
        x1 = Math.max(x1, cs[ci][1] + Math.max(0.5, cs[ci][2]));
      }
      if (!Number.isFinite(x0)) { x0 = w.r[0]; x1 = w.r[0] + w.r[2]; }
      const yKey = Math.round(w.r[1] / 4) * 4;
      const g = lines.get(yKey) || { x0, y: w.r[1], x1, y1: w.r[1] + w.r[3] };
      g.x0 = Math.min(g.x0, x0);
      g.x1 = Math.max(g.x1, x1);
      g.y = Math.min(g.y, w.r[1]);
      g.y1 = Math.max(g.y1, w.r[1] + w.r[3]);
      lines.set(yKey, g);
    }
    return Array.from(lines.values()).map((g) => [g.x0, g.y, Math.max(1, g.x1 - g.x0), Math.max(2, g.y1 - g.y)]);
  }

  _renderSelection() {
    this.selLayer.innerHTML = '';
    const { width: W, height: H } = this._pageSize();
    for (const [x, y, w, h] of this._computeSelectionRects()) {
      const d = document.createElement('div');
      d.className = 'oh-sel-rect';
      d.style.cssText = `position:absolute;background:#3b82f6;left:${(x / W) * 100}%;top:${(y / H) * 100}%;width:${(w / W) * 100}%;height:${(h / H) * 100}%;`;
      this.selLayer.appendChild(d);
    }
  }

  _renderHighlights() {
    this.hlLayer.innerHTML = '';
    for (const hl of this.highlightsByPage.get(this.pageIndex) || []) {
      const bg = HIGHLIGHT_COLORS[hl.color] || HIGHLIGHT_COLORS.yellow;
      for (const [nx, ny, nw, nh] of hl.rectsNorm || []) {
        const d = document.createElement('div');
        d.className = 'oh-hl-rect';
        d.style.cssText = `position:absolute;border-radius:2px;background:${bg};left:${nx * 100}%;top:${ny * 100}%;width:${nw * 100}%;height:${nh * 100}%;`;
        this.hlLayer.appendChild(d);
      }
    }
    for (const [nx, ny, nw, nh] of this.searchRectsByPage.get(this.pageIndex) || []) {
      const d = document.createElement('div');
      d.className = 'oh-search-rect';
      d.style.cssText = `position:absolute;border-radius:2px;background:rgba(249,115,22,0.45);outline:1.5px solid #ea580c;left:${nx * 100}%;top:${ny * 100}%;width:${nw * 100}%;height:${nh * 100}%;`;
      this.hlLayer.appendChild(d);
    }
  }

  _renderSrTree() {
    this.srLayer.innerHTML = '';
    const semantics = this.overlayMeta?.semantics || [];
    if (semantics.length) {
      for (const s of semantics) {
        const el = s.role === 'heading'
          ? document.createElement(`h${clamp(s.level || 2, 1, 6)}`)
          : s.role === 'listitem'
            ? document.createElement('div')
            : document.createElement('p');
        if (s.role && s.role !== 'heading' && s.role !== 'paragraph') el.setAttribute('role', s.role);
        el.textContent = s.text || '';
        this.srLayer.appendChild(el);
      }
      return;
    }
    const p = document.createElement('p');
    p.textContent = (this.wordData?.words || []).map((w) => w.t).join(' ');
    this.srLayer.appendChild(p);
  }

  _renderFormsAndLinks() {
    this.formLayer.innerHTML = '';
    for (const lk of this.overlayMeta?.links || []) {
      for (const [x, y, w, h] of lk.rects || []) {
        const a = document.createElement('a');
        a.className = 'oh-link-hit';
        a.href = lk.href;
        a.title = lk.href;
        a.style.cssText = `position:absolute;pointer-events:auto;left:${x}px;top:${y}px;width:${w}px;height:${h}px;background:transparent;`;
        a.addEventListener('click', (e) => {
          e.preventDefault();
          this.adapter?.onLink?.(lk.href);
        });
        this.formLayer.appendChild(a);
      }
    }
    for (const f of this.overlayMeta?.forms || []) {
      const [x, y, w, h] = f.rect || [0, 0, 20, 20];
      let el = null;
      if (f.kind === 'textarea') {
        el = document.createElement('textarea');
        el.value = this.formValues[f.id] ?? f.value ?? '';
        el.placeholder = f.placeholder || '';
        el.addEventListener('input', () => { this.formValues[f.id] = el.value; });
      } else if (f.kind === 'select') {
        el = document.createElement('select');
        for (const optText of f.options || []) {
          const opt = document.createElement('option');
          opt.value = optText;
          opt.textContent = optText;
          el.appendChild(opt);
        }
        el.addEventListener('change', () => { this.formValues[f.id] = el.value; });
      } else if (f.kind === 'button') {
        el = document.createElement('button');
        el.type = 'button';
        el.textContent = f.value || 'Action';
      } else {
        el = document.createElement('input');
        el.type = f.kind || 'text';
        if (f.kind === 'checkbox' || f.kind === 'radio') {
          el.checked = Boolean(this.formValues[f.id] ?? f.checked);
          el.addEventListener('change', () => { this.formValues[f.id] = el.checked; });
        } else {
          el.value = this.formValues[f.id] ?? f.value ?? '';
          el.placeholder = f.placeholder || '';
          el.addEventListener('input', () => { this.formValues[f.id] = el.value; });
        }
      }
      el.className = 'oh-form-control';
      el.dataset.fieldId = f.id;
      const isBtn = f.kind === 'button' || f.kind === 'submit' || f.kind === 'reset';
      const isChk = f.kind === 'checkbox' || f.kind === 'radio';
      const baseStyle = isBtn
        ? 'background:#2563eb;color:#ffffff;border:1px solid #1d4ed8;border-radius:4px;font:600 11.5px/1 system-ui,sans-serif;padding:0 10px;cursor:pointer;white-space:nowrap;'
        : isChk
          ? 'background:#ffffff;cursor:pointer;margin:0;'
          : 'background:#ffffff;color:#0f172a;border:1.5px solid #2563eb;border-radius:3px;font:12px/1.25 system-ui,sans-serif;padding:2px 6px;';
      el.style.cssText = `position:absolute;pointer-events:auto;box-sizing:border-box;margin:0;left:${x}px;top:${y}px;width:${Math.max(isBtn ? 48 : 18, w)}px;height:${Math.max(isBtn ? 24 : 18, h)}px;${baseStyle}`;
      this.formLayer.appendChild(el);
    }
  }

  _renderInk() {
    const { width: W, height: H } = this._pageSize();
    this.inkSvg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    while (this.inkSvg.firstChild) this.inkSvg.removeChild(this.inkSvg.firstChild);
    this.activeStrokeEl = null;
    this.activeShapeEl = null;

    for (const sh of this.shapesByPage.get(this.pageIndex) || []) {
      const x0 = sh.x0 * W; const y0 = sh.y0 * H; const x1 = sh.x1 * W; const y1 = sh.y1 * H;
      const sw = Math.max(1.5, (sh.widthNorm || 0.004) * W);
      let el = null;
      if (sh.kind === 'rect') {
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
      } else if (sh.kind === 'underline') {
        el = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        el.setAttribute('x1', String(x0)); el.setAttribute('y1', String(y0));
        el.setAttribute('x2', String(x1)); el.setAttribute('y2', String(y1));
        el.setAttribute('stroke', sh.color || '#e11d48');
        el.setAttribute('stroke-width', String(sw * 1.2));
      }
      if (el) {
        if (sh === this.activeShape) this.activeShapeEl = el;
        this.inkSvg.appendChild(el);
      }
    }

    for (const st of this.strokesByPage.get(this.pageIndex) || []) {
      if (!st.pts?.length) continue;
      let d = st._cachedD;
      if (!d || st._cachedW !== W || st._cachedH !== H) {
        d = computeInkPathD(st, W, H);
        if (st !== this.activeStroke) { st._cachedD = d; st._cachedW = W; st._cachedH = H; }
      }
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d);
      p.setAttribute('fill', st.color || '#1d4ed8');
      p.setAttribute('fill-opacity', '0.88');
      if (st === this.activeStroke) this.activeStrokeEl = p;
      this.inkSvg.appendChild(p);
    }
  }

  _bindEvents() {
    this.interactionLayer.addEventListener('pointerdown', (e) => {
      const pt = this._toPagePt(e);
      if (this.tool === 'select' || this.tool === 'highlight') {
        e.preventDefault();
        this.interactionLayer.setPointerCapture?.(e.pointerId);
        const pos = this._hitTestCluster(pt.x, pt.y);
        if (!pos) return;
        this.selection = { anchor: pos, focus: pos };
        this._selecting = true;
        this._syncSelectionText();
        this._renderSelection();
      } else if (this.tool === 'rect' || this.tool === 'ellipse' || this.tool === 'underline') {
        e.preventDefault();
        this.interactionLayer.setPointerCapture?.(e.pointerId);
        this.activeShape = {
          id: uid('shp'),
          kind: this.tool,
          color: this.tool === 'underline' ? '#e11d48' : '#2563eb',
          widthNorm: +(2.2 / pt.W).toFixed(5),
          x0: pt.u, y0: pt.v, x1: pt.u, y1: pt.v,
        };
        const list = this.shapesByPage.get(this.pageIndex) || [];
        list.push(this.activeShape);
        this.shapesByPage.set(this.pageIndex, list);
        this._renderInk();
      }
    });

    this.interactionLayer.addEventListener('pointermove', (e) => {
      const pt = this._toPagePt(e);
      if (this._selecting) {
        const pos = this._hitTestCluster(pt.x, pt.y);
        if (pos) {
          this.selection.focus = pos;
          this._syncSelectionText();
          this._renderSelection();
        }
      } else if (this.activeShape) {
        this.activeShape.x1 = pt.u;
        this.activeShape.y1 = this.activeShape.kind === 'underline' ? this.activeShape.y0 : pt.v;
        this._renderInk();
      }
    });

    const endInter = (e) => {
      if (this._selecting) {
        this._selecting = false;
        this._syncSelectionText();
        this._renderSelection();
        if (this.tool === 'highlight' && this.selectedText) this.commitHighlightFromSelection();
        else this.onChange?.({ type: 'selection', text: this.selectedText });
      }
      if (this.activeShape) {
        if (e?.type === 'pointerup') {
          const pt = this._toPagePt(e);
          this.activeShape.x1 = pt.u;
          this.activeShape.y1 = this.activeShape.kind === 'underline' ? this.activeShape.y0 : pt.v;
        }
        const sh = this.activeShape;
        this.activeShape = null;
        this._renderInk();
        this.onChange?.({ type: 'shape', shape: sh });
      }
    };
    this.interactionLayer.addEventListener('pointerup', endInter);
    this.interactionLayer.addEventListener('pointercancel', endInter);

    const appendPt = (st, pt, carryP) => {
      const prev = st.pts[st.pts.length - 1];
      const np = carryP && prev ? prev[2] : pt.p;
      if (prev && Math.hypot(pt.u - prev[0], pt.v - prev[1]) < 0.0002 && Math.abs(np - prev[2]) <= 0.05) return false;
      st.pts.push([pt.u, pt.v, np]);
      return true;
    };

    this.inkWrap.addEventListener('pointerdown', (e) => {
      if (this.tool !== 'pen') return;
      e.preventDefault();
      this.inkWrap.setPointerCapture?.(e.pointerId);
      const pt = this._toPagePt(e);
      this.activeStroke = {
        id: uid('ink'),
        color: this.penColor,
        widthNorm: +(this.penWidthPx / pt.W).toFixed(5),
        pts: [[pt.u, pt.v, pt.p]],
      };
      const list = this.strokesByPage.get(this.pageIndex) || [];
      list.push(this.activeStroke);
      this.strokesByPage.set(this.pageIndex, list);
      this._renderInk();
    });

    this.inkWrap.addEventListener('pointermove', (e) => {
      if (!this.activeStroke || this.tool !== 'pen') return;
      const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      let added = false;
      for (const ev of evs) if (appendPt(this.activeStroke, this._toPagePt(ev), false)) added = true;
      if (!added) return;
      this.activeStroke._cachedD = '';
      if (this.activeStrokeEl) {
        const { width: W, height: H } = this._pageSize();
        this.activeStrokeEl.setAttribute('d', computeInkPathD(this.activeStroke, W, H));
      } else {
        this._renderInk();
      }
    });

    const endInk = (e) => {
      if (!this.activeStroke) return;
      const st = this.activeStroke;
      if (e?.type === 'pointerup') {
        const carryP = !(typeof e.pressure === 'number' && e.pressure > 0);
        appendPt(st, this._toPagePt(e), carryP);
      }
      this.activeStroke = null;
      this.activeStrokeEl = null;
      const { width: W, height: H } = this._pageSize();
      st._cachedD = computeInkPathD(st, W, H);
      st._cachedW = W;
      st._cachedH = H;
      this._renderInk();
      this.onChange?.({ type: 'ink', stroke: serializeStroke(st) });
    };
    this.inkWrap.addEventListener('pointerup', endInk);
    this.inkWrap.addEventListener('pointercancel', endInk);
  }
}
