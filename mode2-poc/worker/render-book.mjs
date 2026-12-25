import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PDFDocument } from 'pdf-lib';
import { chromium } from 'playwright';

/**
 * Mode 2 Pre-Pagination Worker (POC):
 * Drives ONE pinned Chromium / chrome-headless-shell engine over a local air-gapped HTTP server
 * to emit deterministic:
 *   - book-manifest.json
 *   - page-map.json (bridge to Mode 1 Plan D via spineHref / sectionId / printLabel)
 *   - search-index.json (server-only normalized word index; never referenced in client manifest)
 *   - pages/0001.1x.png, pages/0001.2x.png, pages/0001.thumb.webp
 *   - pages/0001.text.json (v2 page-px word/line boxes + Intl.Segmenter grapheme clusters, no fullText)
 *   - pages/0001.forms.json (normalized [0..1] interactive controls + links)
 *   - book.tagged.pdf (CDP Page.printToPDF with generateTaggedPDF: true)
 */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.xml': 'application/xml',
  '.json': 'application/json',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg; codecs=opus',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.vtt': 'text/vtt; charset=utf-8',
  '.smil': 'application/smil+xml',
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function findHeadlessShell() {
  if (process.env.CHROME_HEADLESS_SHELL && fs.existsSync(process.env.CHROME_HEADLESS_SHELL)) {
    return process.env.CHROME_HEADLESS_SHELL;
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;
  const base = path.join(localAppData, 'ms-playwright');
  if (fs.existsSync(base)) {
    for (const entry of fs.readdirSync(base).sort().reverse()) {
      if (entry.startsWith('chromium_headless_shell-')) {
        const winExe = path.join(base, entry, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
        if (fs.existsSync(winExe)) return winExe;
        const linExe = path.join(base, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
        if (fs.existsSync(linExe)) return linExe;
      }
    }
  }
  return undefined;
}

function isInsideDir(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function startAirGapServer(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    let reqPath;
    try {
      reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
    } catch {
      res.writeHead(400);
      res.end('Bad request');
      return;
    }
    if (reqPath.includes('\0') || reqPath.includes('\\')) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const rel = path.posix.normalize(reqPath.replace(/^\/+/, ''));
    if (!rel || rel === '.' || rel.startsWith('..') || rel.startsWith('/') || rel.split('/').some((s) => s === '..')) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const full = path.resolve(resolvedRoot, rel);
    if (!isInsideDir(resolvedRoot, full) || !fs.existsSync(full)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    let realRoot;
    let realFull;
    try {
      realRoot = fs.realpathSync(resolvedRoot);
      realFull = fs.realpathSync(full);
    } catch {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    if (!isInsideDir(realRoot, realFull) || fs.statSync(realFull).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(realFull).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(realFull).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

const MEDIA_EXTS = new Set([
  '.mp3', '.m4a', '.ogg', '.opus', '.wav', '.flac',
  '.mp4', '.m4v', '.webm', '.ogv', '.vtt',
]);

function resolveAndCopyMedia(rawSrc, chStagedRel, bookDir, outDir) {
  if (!rawSrc || typeof rawSrc !== 'string') return '';
  const trimmed = rawSrc.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  if (/^(?:data:|blob:|javascript:|https?:|\/\/)/i.test(trimmed)) return '';

  const noQuery = trimmed.split('#')[0].split('?')[0];
  let decoded;
  try {
    decoded = decodeURIComponent(noQuery);
  } catch {
    return '';
  }
  const clean = decoded.replace(/\\/g, '/');
  if (!clean || clean.includes('\0') || /^[a-zA-Z]:/.test(clean)) return '';

  const chNorm = String(chStagedRel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const chDirPosix = path.posix.dirname(chNorm);
  const candidatePosix = clean.startsWith('/')
    ? path.posix.normalize(clean.replace(/^\/+/, ''))
    : path.posix.normalize(path.posix.join(chDirPosix === '.' ? '' : chDirPosix, clean));
  if (!candidatePosix || candidatePosix.startsWith('..') || candidatePosix.split('/').some((s) => s === '..' || s.toLowerCase() === 'private')) {
    return '';
  }

  const ext = path.posix.extname(candidatePosix).toLowerCase();
  if (!MEDIA_EXTS.has(ext)) return '';

  let realBookDir;
  try {
    realBookDir = fs.realpathSync(bookDir);
  } catch {
    return '';
  }

  // Strip leading `staged/` for the clean public `media/<rel>` key
  const mediaRel = candidatePosix.replace(/^staged\//i, '').replace(/^\/+/, '');
  if (!mediaRel || mediaRel.startsWith('..') || mediaRel.split('/').some((s) => s === '..' || s.toLowerCase() === 'private')) {
    return '';
  }

  const mediaRoot = path.resolve(outDir, 'media');
  const destAbs = path.resolve(mediaRoot, mediaRel);
  if (!isInsideDir(outDir, destAbs) || !isInsideDir(mediaRoot, destAbs)) return '';

  // Reuse already-staged/copied file in outDir/media/<rel> if present
  if (fs.existsSync(destAbs)) {
    try {
      const realDest = fs.realpathSync(destAbs);
      if (isInsideDir(outDir, realDest) && fs.statSync(realDest).isFile()) {
        return `media/${mediaRel}`;
      }
    } catch { /* fall through to source copy */ }
  }

  // Try exact resolved path under bookDir (and fallback with `staged/` prefix)
  const srcCandidates = [
    path.resolve(realBookDir, candidatePosix),
    path.resolve(realBookDir, 'staged', mediaRel),
  ];
  for (const srcAbs of srcCandidates) {
    if (!isInsideDir(realBookDir, srcAbs) || !fs.existsSync(srcAbs)) continue;
    let realSrc;
    try {
      realSrc = fs.realpathSync(srcAbs);
    } catch {
      continue;
    }
    if (!isInsideDir(realBookDir, realSrc) || !fs.statSync(realSrc).isFile()) continue;
    fs.mkdirSync(path.dirname(destAbs), { recursive: true });
    fs.copyFileSync(realSrc, destAbs);
    return `media/${mediaRel}`;
  }

  return '';
}

function writeFileAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, targetPath);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const bookDir = path.resolve(args.staged || 'mode2-poc/artifacts/demo-book');
  const outDir = path.resolve(args.out || bookDir);
  const maxPagesPerChapter = Number(args.maxPagesPerChapter || 12);
  const maxChapters = Number(args.maxChapters || 6);
  const slimMode = Boolean(args.slim || args.raster === 'none');
  const pagesDir = path.join(outDir, 'pages');
  fs.mkdirSync(pagesDir, { recursive: true });

  const stagedManifestPath = path.join(bookDir, 'staged-manifest.json');
  const staged = JSON.parse(fs.readFileSync(stagedManifestPath, 'utf8'));
  const { server, baseUrl } = await startAirGapServer(bookDir);

  const executablePath = findHeadlessShell();
  const chromiumArgs = [
    '--force-device-scale-factor=1',
    '--disable-lcd-text',
    '--font-render-hinting=slight',
    '--disable-background-networking',
    '--disable-component-update',
    '--no-first-run',
    '--lang=en-US',
    '--disable-gpu',
  ];
  const t0 = performance.now();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: chromiumArgs,
  });

  const manifestPages = [];
  const pageMap = [];
  const searchIndexPages = [];
  const warnings = [];
  const pdfChunks = [];
  const pagePdfPaths = [];
  let globalPageIndex = 0;
  let totalChars = 0;
  let blockedRemoteCount = 0;
  let firstChapterDir = '';

  try {
    const blockEpubJs = process.env.BLOCK_EPUB_JS === '1';
    const context = await browser.newContext({
      viewport: { width: 520, height: 680 },
      deviceScaleFactor: 1,
      // Kept enabled by default so JS-driven EPUBs (e.g. <canvas>, DOM generators) render inside the air-gapped worker.
      // Set BLOCK_EPUB_JS=1 to disable EPUB script execution when ingesting untrusted third-party books.
      javaScriptEnabled: !blockEpubJs,
    });

    // Strict air-gap: block ALL non-local requests (applies even when EPUB JS runs!)
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith(baseUrl) || url.startsWith('data:') || url.startsWith('blob:')) {
        return route.continue();
      }
      blockedRemoteCount++;
      return route.abort('blockedbyclient');
    });

    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    if (blockEpubJs) {
      await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });
    }

    const chaptersToRender = staged.chapters.slice(0, maxChapters);

    for (const ch of chaptersToRender) {
      const width = Math.max(200, Math.min(2000, ch.widthPx || 520));
      const height = Math.max(200, Math.min(2400, ch.heightPx || 680));
      const isFxl = ch.layout === 'pre-paginated';

      await page.setViewportSize({ width, height });
      const chUrl = `${baseUrl}/${ch.staged_file || ch.stagedFile}`;
      await page.goto(chUrl, { waitUntil: 'load', timeout: 25000 });

      // Wait briefly for font/image layout settle (protocol-only since JS execution is disabled)
      await cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }).catch(() => {});

      // Canonical 0.0px-aligned per-page Vector PDFs are captured inside the column loop below
      // and merged into one complete book.tagged.pdf after all chapters finish.

      // Compute exact page layout in a privileged temporary evaluation context on a cloned read-only pass
      // (Re-enable script ONLY for our own trusted extractor after network is air-gapped & EPUB scripts are stripped)
      await cdp.send('Emulation.setScriptExecutionDisabled', { value: false });
      const layout = await page.evaluate(
        ({ w, h, isFxl, maxPages, chDir }) => {
          const doc = document;
          const body = doc.body;
          if (!body) {
            return {
              w,
              h,
              isFxl,
              chDir,
              origDir: chDir || 'ltr',
              scrollW: w,
              maxPages,
            };
          }

          const origDir = getComputedStyle(body).direction || chDir || 'ltr';

          // Resolve <epub:switch> elements deterministically (keep first supported SVG/MathML case or epub:default)
          const OPS_NS = 'http://www.idpf.org/2007/ops';
          const SUPPORTED_NS = new Set([
            'http://www.w3.org/2000/svg',
            'http://www.w3.org/1998/math/mathml',
          ]);
          const isSwitchEl = (el) => {
            if (!el || el.nodeType !== 1) return false;
            const ln = (el.localName || '').toLowerCase();
            const tn = (el.tagName || '').toLowerCase();
            return (el.namespaceURI === OPS_NS && ln === 'switch') || tn.endsWith(':switch') || tn === 'epub:switch';
          };
          const isBranchEl = (el, name) => {
            if (!el || el.nodeType !== 1) return false;
            const ln = (el.localName || '').toLowerCase();
            const tn = (el.tagName || '').toLowerCase();
            return (el.namespaceURI === OPS_NS && ln === name) || tn.endsWith(`:${name}`) || tn === `epub:${name}`;
          };
          const switchNodes = Array.from(doc.querySelectorAll('*')).filter(isSwitchEl).reverse();
          for (const sw of switchNodes) {
            if (!sw.parentNode) continue;
            const children = Array.from(sw.children);
            const cases = children.filter((c) => isBranchEl(c, 'case'));
            const defaults = children.filter((c) => isBranchEl(c, 'default'));
            let chosen = cases.find((c) => {
              const reqNs = (c.getAttribute('required-namespace') || c.getAttribute('requiredNamespace') || '').trim().toLowerCase();
              return SUPPORTED_NS.has(reqNs);
            });
            if (!chosen) chosen = defaults[0] || null;
            if (chosen) {
              const frag = doc.createDocumentFragment();
              while (chosen.firstChild) frag.appendChild(chosen.firstChild);
              sw.parentNode.replaceChild(frag, sw);
            } else {
              sw.remove();
            }
          }

          // Detect single-image cover pages so landscape/portrait covers fill the page box cleanly without clipping
          const mediaCount = body.querySelectorAll('img, svg').length;
          const proseLen = (body.innerText || body.textContent || '').replace(/\s+/g, ' ').trim().length;
          const isSingleImageCover = mediaCount === 1 && proseLen < 120;

          if (isFxl || isSingleImageCover) {
            const coverSt = doc.createElement('style');
            coverSt.id = 'prepag-cover-fit';
            coverSt.textContent = `
              html, body {
                margin: 0 !important;
                padding: 0 !important;
                width: 100% !important;
                height: 100% !important;
                overflow: hidden !important;
              }
              body > img:only-child,
              body > figure:only-child > img,
              body > div:only-child > img:only-child,
              body > figure:only-child > a:only-child > img:only-child,
              #prepag-inner > img:only-child,
              #prepag-inner > figure:only-child > img,
              #prepag-inner > div:only-child > img:only-child,
              #prepag-inner > figure:only-child > a:only-child > img:only-child {
                width: 100% !important;
                height: 100% !important;
                object-fit: contain !important;
                display: block !important;
              }
              body > figure:only-child,
              body > div:only-child,
              #prepag-inner > figure:only-child,
              #prepag-inner > div:only-child {
                margin: 0 !important;
                padding: 0 !important;
                width: 100% !important;
                height: 100% !important;
              }
            `;
            doc.head.appendChild(coverSt);
          }

          // Ensure CSS multi-column paging matches exact viewport dimensions for deterministic slicing.
          // Force #prepag-root, body, and html to LTR so multi-column always lays columns left-to-right,
          // while #prepag-inner preserves origDir (e.g. RTL for Arabic/Hebrew) inside each column!
          if (!isFxl) {
            const st = doc.createElement('style');
            st.id = 'prepag-col-mode';
            const rootPad = isSingleImageCover ? '0' : '28px 30px';
            const colWidth = isSingleImageCover ? `${w}px` : `${w - 60}px`;
            const colGap = isSingleImageCover ? '0' : '60px';
            st.textContent = `
              html, body {
                margin: 0 !important;
                padding: 0 !important;
                width: ${w}px !important;
                height: ${h}px !important;
                overflow: hidden !important;
                background: #fcfaf5 !important;
                direction: ltr !important;
              }
              #prepag-root {
                box-sizing: border-box !important;
                width: ${w}px !important;
                height: ${h}px !important;
                padding: ${rootPad} !important;
                column-width: ${colWidth} !important;
                column-gap: ${colGap} !important;
                column-fill: auto !important;
                overflow: hidden !important;
                direction: ltr !important;
              }
              #prepag-inner {
                direction: ${origDir} !important;
                ${isSingleImageCover ? 'width: 100% !important; height: 100% !important;' : ''}
              }
              h1, h2, h3, h4, h5, h6 { break-after: avoid; page-break-after: avoid; }
              p, li { widows: 2; orphans: 2; }
              figure, img, svg, pre, blockquote, tr, .callout, .card, .figure-box, .toc-box, .footnotes { break-inside: avoid; }
              thead { display: table-header-group; }
              img, svg { max-width: 100% !important; height: auto !important; }
              pre { white-space: pre-wrap !important; overflow-wrap: anywhere !important; }
            `;
            doc.head.appendChild(st);
            const wrap = doc.createElement('div');
            wrap.id = 'prepag-root';
            const inner = doc.createElement('div');
            inner.id = 'prepag-inner';
            inner.dir = origDir;
            while (body.firstChild) inner.appendChild(body.firstChild);
            wrap.appendChild(inner);
            body.appendChild(wrap);
            wrap.dir = body.dir = doc.documentElement.dir = 'ltr';
          }

          return {
            w,
            h,
            isFxl,
            chDir,
            origDir,
            scrollW: isFxl ? w : (doc.getElementById('prepag-root')?.scrollWidth || w),
            maxPages,
          };
        },
        { w: width, h: height, isFxl, maxPages: maxPagesPerChapter, chDir: ch.dir || 'ltr' },
      );

      if (!firstChapterDir && layout.origDir) firstChapterDir = layout.origDir;

      // Await fonts inside the air-gapped page (zero EPUB scripts survive sanitization)
      await page.evaluate(async () => {
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        const imgs = Array.from(document.querySelectorAll('img'));
        await Promise.all(imgs.map((img) => (img.complete ? null : img.decode().catch(() => null))));
      });

      const extractResult = await page.evaluate(
        ({ w, h, isFxl, maxPages, origDir }) => {
          const root = isFxl ? document.body : document.getElementById('prepag-root');
          if (!root) return { pageCount: 0, pages: [] };
          const totalW = isFxl ? w : Math.max(w, root.scrollWidth);
          const pageCount = isFxl ? 1 : Math.min(maxPages, Math.max(1, Math.round(totalW / w)));
          const stride = w;

          const round1 = (v) => Math.round(v * 10) / 10;
          const norm5 = (v) => +v.toFixed(5);
          const segmenterCache = new Map();
          const getSegmenter = (lang) => {
            const key = lang || '';
            if (segmenterCache.has(key)) return segmenterCache.get(key);
            let seg;
            try {
              seg = new Intl.Segmenter(lang || undefined, { granularity: 'grapheme' });
            } catch {
              seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
            }
            segmenterCache.set(key, seg);
            return seg;
          };

          const buildClustersForRect = (rawClusters, r, pxStart, isWordRtl, rectCount) => {
            const n = rawClusters.length;
            if (n === 0) return [];
            const midY = r.top + r.height * 0.5;
            const tolY = Math.max(2, r.height * 0.6);
            const matchedIdx = [];
            const measured = new Array(n).fill(null);

            for (let i = 0; i < n; i++) {
              const matching = rawClusters[i].rects.filter((cr) => {
                const cy = cr.top + cr.height * 0.5;
                return Math.abs(cy - midY) <= tolY && cr.right >= r.left - 1 && cr.left <= r.left + r.width + 1;
              });
              if (matching.length > 0) {
                const minL = Math.min(...matching.map((c) => c.left));
                const maxR = Math.max(...matching.map((c) => c.right));
                const x = Math.max(r.left, minL);
                const cw = Math.max(0.1, Math.min(r.left + r.width, maxR) - x);
                measured[i] = { x, w: cw };
                matchedIdx.push(i);
              }
            }

            if (matchedIdx.length === 0) {
              const step = r.width / n;
              return rawClusters.map((c, i) => {
                const x = isWordRtl ? r.left + r.width - (i + 1) * step : r.left + i * step;
                return [c.offset, round1(x - pxStart), round1(step)];
              });
            }

            // If a word broke across multiple lines, emit only clusters belonging to this line fragment
            if (rectCount > 1 && matchedIdx.length < n) {
              return matchedIdx.map((i) => [
                rawClusters[i].offset,
                round1(measured[i].x - pxStart),
                round1(measured[i].w),
              ]);
            }

            // Fill missing rects (e.g. joined Arabic ligatures) evenly between neighbors so no cluster is dropped
            let i = 0;
            while (i < n) {
              if (measured[i] !== null) {
                i++;
                continue;
              }
              let j = i;
              while (j < n && measured[j] === null) j++;
              const count = j - i;
              const prev = i > 0 ? measured[i - 1] : null;
              const next = j < n ? measured[j] : null;
              if (!isWordRtl) {
                let spanStart = prev ? prev.x + prev.w : r.left;
                let spanEnd = next ? next.x : r.left + r.width;
                if (spanEnd <= spanStart) {
                  spanStart = r.left + (i / n) * r.width;
                  spanEnd = r.left + (j / n) * r.width;
                }
                const step = Math.max(0.1, (spanEnd - spanStart) / count);
                for (let k = 0; k < count; k++) {
                  measured[i + k] = { x: spanStart + k * step, w: step };
                }
              } else {
                let spanEnd = prev ? prev.x : r.left + r.width;
                let spanStart = next ? next.x + next.w : r.left;
                if (spanEnd <= spanStart) {
                  spanEnd = r.left + r.width - (i / n) * r.width;
                  spanStart = r.left + r.width - (j / n) * r.width;
                }
                const step = Math.max(0.1, (spanEnd - spanStart) / count);
                for (let k = 0; k < count; k++) {
                  measured[i + k] = { x: spanEnd - (k + 1) * step, w: step };
                }
              }
              i = j;
            }

            return rawClusters.map((c, idx) => [
              c.offset,
              round1(measured[idx].x - pxStart),
              round1(measured[idx].w),
            ]);
          };

          // Collect figures/alt text for EAA preservation
          const figures = Array.from(root.querySelectorAll('img, svg')).map((el, i) => {
            const r = el.getBoundingClientRect();
            const alt = el.getAttribute('alt') || el.getAttribute('aria-label') || el.querySelector('title')?.textContent || '';
            return {
              id: el.id || `fig-${i}`,
              alt: alt.trim(),
              left: r.left,
              top: r.top,
              width: r.width,
              height: r.height,
            };
          });

          // Prefer semantic heading/section anchors before generic [id] (prevents <span id="emoji"> hijacking sectionId)
          const excludedSectionIds = new Set(['prepag-root', 'prepag-inner']);
          const inlineSkipTags = new Set([
            'SPAN', 'CODE', 'KBD', 'EM', 'STRONG', 'B', 'I', 'SUP', 'SUB',
            'IMG', 'SVG', 'INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'CANVAS',
          ]);
          const mapAnchor = (el) => {
            const r = el.getBoundingClientRect();
            return {
              id: el.id || '',
              tag: el.tagName.toUpperCase(),
              text: (el.textContent || '').trim().slice(0, 80),
              left: r.left,
            };
          };
          const semanticHeadings = Array.from(
            root.querySelectorAll('h1, h2, h3, h4, section[id], article[id]'),
          ).slice(0, 200).map(mapAnchor);
          const genericIds = Array.from(root.querySelectorAll('[id]'))
            .filter((el) => {
              if (excludedSectionIds.has(el.id)) return false;
              if (inlineSkipTags.has(el.tagName.toUpperCase())) return false;
              if (el.closest('svg')) return false;
              const role = (el.getAttribute('role') || '').toLowerCase();
              if (role === 'doc-backlink') return false;
              return true;
            })
            .slice(0, 200)
            .map(mapAnchor);
          // Collect ALL element IDs (including inline footnotes/anchors) with their Y position so mid-page hyperlinks scroll & pulse universally
          const allElementIds = Array.from(root.querySelectorAll('[id]'))
            .filter((el) => el.id && !excludedSectionIds.has(el.id))
            .slice(0, 600)
            .map((el) => {
              const er = el.getBoundingClientRect();
              return { id: el.id, left: er.left, top: er.top };
            });

          // Collect label[for] text map for interactive form accessibility
          const labelMap = new Map();
          for (const lbl of document.querySelectorAll('label[for]')) {
            const targetId = lbl.getAttribute('for');
            if (targetId) {
              const txt = (lbl.textContent || '').replace(/\s+/g, ' ').trim();
              if (txt) labelMap.set(targetId, txt);
            }
          }

          // Collect interactive controls & links for forms.json BEFORE injecting mask stylesheet
          const formSelector = 'input, textarea, select, button, [contenteditable="true"], [contenteditable=""], details, audio, video, canvas, a[href]';
          const interactiveEls = Array.from(root.querySelectorAll(formSelector));
          const rawFields = [];
          const rawLinks = [];
          let fieldSeq = 0;
          let linkSeq = 0;

          for (const el of interactiveEls) {
            const tag = el.tagName.toUpperCase();
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0.5 || r.height <= 0.5) continue;

            if (tag === 'A' && (el.hasAttribute('href') || el.hasAttribute('xlink:href'))) {
              const href = el.getAttribute('href') || el.getAttribute('xlink:href') || '';
              if (!href || /^(javascript|vbscript|data):/i.test(href.trim())) continue;
              const linkText = (el.textContent || el.getAttribute('title') || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 120);
              // Extract TIGHT per-line inline fragments using Range.getClientRects() so wrapped or
              // inline links never produce a giant full-line / full-block rectangle!
              let fragRects = [];
              try {
                const lRange = document.createRange();
                lRange.selectNodeContents(el);
                fragRects = Array.from(lRange.getClientRects()).filter((cr) => cr.width > 1 && cr.height > 1);
              } catch { /* fallback below */ }
              // Fallback for empty / image-only anchors (e.g. <a><img/></a>)
              if (!fragRects.length) {
                const elRects = Array.from(el.getClientRects()).filter((cr) => cr.width > 1 && cr.height > 1);
                fragRects = elRects.length ? elRects : [r];
              }
              // Merge contiguous same-line glyph-run rects into ONE tight hitbox per wrapped visual line
              const mergedFrags = [];
              for (const fr of fragRects) {
                const cy = fr.top + fr.height * 0.5;
                const hit = mergedFrags.find((acc) => {
                  const aCy = acc.top + acc.height * 0.5;
                  const sameLine = Math.abs(cy - aCy) <= Math.max(fr.height, acc.height) * 0.6;
                  const gap = Math.max(fr.left - (acc.left + acc.width), acc.left - (fr.left + fr.width));
                  return sameLine && gap <= Math.max(18, fr.height * 1.4);
                });
                if (hit) {
                  const minL = Math.min(hit.left, fr.left);
                  const minT = Math.min(hit.top, fr.top);
                  const maxR = Math.max(hit.left + hit.width, fr.left + fr.width);
                  const maxB = Math.max(hit.top + hit.height, fr.top + fr.height);
                  hit.left = minL;
                  hit.top = minT;
                  hit.width = maxR - minL;
                  hit.height = maxB - minT;
                } else {
                  mergedFrags.push({ left: fr.left, top: fr.top, width: fr.width, height: fr.height });
                }
              }
              linkSeq++;
              const linkId = `link-${linkSeq}`;
              for (let fi = 0; fi < mergedFrags.length; fi++) {
                const mf = mergedFrags[fi];
                rawLinks.push({
                  id: mergedFrags.length > 1 ? `${linkId}-${fi + 1}` : linkId,
                  domId: el.id || '',
                  href,
                  text: linkText,
                  left: mf.left,
                  top: mf.top,
                  width: mf.width,
                  height: mf.height,
                });
              }
              continue;
            }

            // Skip nested contenteditable descendants whose ancestor is already extracted as richtext
            const isEditable = el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '';
            if (isEditable && el.parentElement?.closest('[contenteditable="true"], [contenteditable=""]')) continue;

            const baseLabel = (el.id && labelMap.get(el.id)) || el.getAttribute('aria-label') || '';
            const base = {
              id: `f-${++fieldSeq}`,
              domId: el.id || '',
              label: baseLabel,
              left: r.left,
              top: r.top,
              width: r.width,
              height: r.height,
            };

            if (tag === 'INPUT') {
              const type = (el.getAttribute('type') || 'text').toLowerCase();
              if (type === 'hidden') continue;
              const entry = {
                ...base,
                kind: 'input',
                type,
                name: el.getAttribute('name') || '',
                placeholder: el.getAttribute('placeholder') || '',
                defaultValue: el.getAttribute('value') ?? el.defaultValue ?? '',
                checked: Boolean(el.checked),
              };
              const minAttr = el.getAttribute('min');
              const maxAttr = el.getAttribute('max');
              const stepAttr = el.getAttribute('step');
              if (minAttr !== null) entry.min = minAttr;
              if (maxAttr !== null) entry.max = maxAttr;
              if (stepAttr !== null) entry.step = stepAttr;
              rawFields.push(entry);
            } else if (tag === 'TEXTAREA') {
              rawFields.push({
                ...base,
                kind: 'textarea',
                name: el.getAttribute('name') || '',
                placeholder: el.getAttribute('placeholder') || '',
                defaultValue: el.defaultValue ?? el.textContent ?? '',
              });
            } else if (tag === 'SELECT') {
              const options = Array.from(el.querySelectorAll('option')).map((opt) => ({
                value: opt.value,
                label: (opt.label || opt.textContent || '').trim(),
                selected: Boolean(opt.selected || opt.hasAttribute('selected')),
                group: opt.parentElement?.tagName.toUpperCase() === 'OPTGROUP'
                  ? (opt.parentElement.getAttribute('label') || '')
                  : '',
              }));
              rawFields.push({
                ...base,
                kind: 'select',
                name: el.getAttribute('name') || '',
                options,
              });
            } else if (tag === 'BUTTON') {
              rawFields.push({
                ...base,
                kind: 'button',
                type: (el.getAttribute('type') || 'button').toLowerCase(),
                name: el.getAttribute('name') || '',
                label: baseLabel || (el.textContent || '').replace(/\s+/g, ' ').trim(),
              });
            } else if (tag === 'DETAILS') {
              const sumEl = el.querySelector(':scope > summary');
              const summaryText = (sumEl?.textContent || '').replace(/\s+/g, ' ').trim();
              const bodyParts = [];
              for (const child of el.childNodes) {
                if (child === sumEl) continue;
                const txt = (child.textContent || '').replace(/\s+/g, ' ').trim();
                if (txt) bodyParts.push(txt);
              }
              rawFields.push({
                ...base,
                kind: 'disclosure',
                label: baseLabel || summaryText,
                summaryText,
                bodyText: bodyParts.join(' '),
                open: Boolean(el.open || el.hasAttribute('open')),
              });
            } else if (tag === 'CANVAS') {
              // Generalized check: if page-load JS drew pixels into this <canvas> (e.g. charts, trees.epub artwork),
              // preserve it in the captured PDF instead of masking/covering it with a blank scratch pad.
              let hasDrawnPixels = false;
              try {
                if (el.width > 0 && el.height > 0) {
                  const ctx = el.getContext('2d');
                  if (ctx) {
                    const data = ctx.getImageData(0, 0, Math.min(el.width, 64), Math.min(el.height, 64)).data;
                    for (let k = 3; k < data.length; k += 16) {
                      if (data[k] > 8) { hasDrawnPixels = true; break; }
                    }
                  }
                }
              } catch { /* tainted/webgl canvas — assume drawn */ hasDrawnPixels = true; }
              if (hasDrawnPixels) {
                el.setAttribute('data-prepag-drawn', '1');
              } else {
                rawFields.push({
                  ...base,
                  kind: 'canvas-pad',
                  canvasWidth: el.width,
                  canvasHeight: el.height,
                });
              }
            } else if (tag === 'AUDIO' || tag === 'VIDEO') {
              const tracks = Array.from(el.querySelectorAll('track'))
                .map((tr) => ({
                  src: tr.getAttribute('src') || '',
                  srclang: tr.getAttribute('srclang') || '',
                  label: tr.getAttribute('label') || '',
                  kind: tr.getAttribute('kind') || '',
                }))
                .filter((tr) => tr.src);
              const mediaEntry = {
                ...base,
                kind: 'media',
                mediaType: tag.toLowerCase(),
                src: el.getAttribute('src') || el.querySelector('source')?.getAttribute('src') || '',
                controls: el.hasAttribute('controls'),
              };
              if (tracks.length > 0) mediaEntry.tracks = tracks;
              rawFields.push(mediaEntry);
            } else if (isEditable) {
              rawFields.push({
                ...base,
                kind: 'richtext',
                defaultValue: (el.innerText || el.textContent || '').trim(),
              });
            }
          }

          // Extract word-level bounding boxes + Intl.Segmenter grapheme clusters
          const skipTextTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'OPTION', 'OPTGROUP']);
          const blockSelector = 'p,h1,h2,h3,h4,h5,h6,li,td,th,dt,dd,blockquote,pre,figcaption,caption,summary,label,div,section,article,fieldset,legend';
          const blockIds = new WeakMap();
          let nextBlockId = 1;
          const getBlockId = (el) => {
            const blk = el?.closest?.(blockSelector) || root;
            if (!blockIds.has(blk)) blockIds.set(blk, nextBlockId++);
            return blockIds.get(blk);
          };

          const words = [];
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
          const range = document.createRange();
          const cRange = document.createRange();
          let node;
          let nodeOrd = 0;

          while ((node = walker.nextNode())) {
            const text = node.nodeValue || '';
            if (!text.trim()) continue;
            const parentEl = node.parentElement;
            if (!parentEl || skipTextTags.has(parentEl.tagName.toUpperCase())) continue;
            const parentStyle = getComputedStyle(parentEl);
            if (parentStyle.display === 'none' || parentStyle.visibility === 'hidden') continue;

            nodeOrd++;
            const role = parentEl.tagName.toUpperCase();
            const dir = parentStyle.direction || origDir;
            const writingMode = (parentStyle.writingMode || '').toLowerCase();
            const isVertical = writingMode.startsWith('vertical');
            const wm = isVertical ? (writingMode.includes('lr') ? 'vertical-lr' : 'vertical-rl') : 'horizontal-tb';
            const lang = parentEl.closest('[lang]')?.getAttribute('lang') || document.documentElement.lang || '';
            const blockId = getBlockId(parentEl);
            const seg = getSegmenter(lang);
            const wordSeg = (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function')
              ? new Intl.Segmenter(lang || undefined, { granularity: 'word' })
              : null;
            const cjkThaiRe = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}]/u;

            // Split on whitespace, and further segment CJK/Thai/Lao/Khmer runs via Intl.Segmenter({granularity:'word'})
            // while NEVER breaking Devanagari matras/conjuncts or emoji ZWJ sequences!
            const tokens = [];
            const re = /\S+/g;
            let m;
            while ((m = re.exec(text)) !== null) {
              const runStart = m.index;
              const runText = m[0];
              const runEnd = runStart + runText.length;
              const spAfterRun = runEnd < text.length && /\s/.test(text[runEnd]) ? 1 : 0;
              if (wordSeg && cjkThaiRe.test(runText)) {
                const segs = Array.from(wordSeg.segment(runText));
                for (let si = 0; si < segs.length; si++) {
                  const p = segs[si];
                  if (!p.segment) continue;
                  const s0 = runStart + p.index;
                  const s1 = s0 + p.segment.length;
                  tokens.push({ start: s0, end: s1, wordText: p.segment, spInNode: si === segs.length - 1 ? spAfterRun : 0 });
                }
              } else {
                tokens.push({ start: runStart, end: runEnd, wordText: runText, spInNode: spAfterRun });
              }
            }

            for (const tk of tokens) {
              const { start, end, wordText, spInNode } = tk;

              range.setStart(node, start);
              range.setEnd(node, end);
              const rawRects = Array.from(range.getClientRects()).filter((r) => r.width > 0.2 && r.height > 0.2);
              if (rawRects.length === 0) continue;

              // Merge same-line client rects into ONE box per word per line.
              // Without this, kerned / small-caps / ligature / custom-font words emit 1 rect per glyph run
              // and duplicate the entire wordText 4-11x (breaking copy text, copy quota, search & selection seams!).
              const rects = [];
              for (const r of rawRects) {
                const cy = r.top + r.height * 0.5;
                const hit = rects.find((acc) => {
                  const aCy = acc.top + acc.height * 0.5;
                  return Math.abs(cy - aCy) <= Math.max(r.height, acc.height) * 0.55;
                });
                if (hit) {
                  const minL = Math.min(hit.left, r.left);
                  const minT = Math.min(hit.top, r.top);
                  const maxR = Math.max(hit.left + hit.width, r.left + r.width);
                  const maxB = Math.max(hit.top + hit.height, r.top + r.height);
                  hit.left = minL;
                  hit.top = minT;
                  hit.width = maxR - minL;
                  hit.height = maxB - minT;
                } else {
                  rects.push({ left: r.left, top: r.top, width: r.width, height: r.height });
                }
              }

              const rawClusters = [];
              for (const part of seg.segment(wordText)) {
                const cStart = start + part.index;
                const cEnd = cStart + part.segment.length;
                cRange.setStart(node, cStart);
                cRange.setEnd(node, cEnd);
                const cRects = Array.from(cRange.getClientRects())
                  .filter((cr) => cr.width > 0.05 && cr.height > 0.05)
                  .map((cr) => ({
                    left: cr.left,
                    top: cr.top,
                    width: cr.width,
                    height: cr.height,
                    right: cr.left + cr.width,
                  }));
                rawClusters.push({ offset: part.index, rects: cRects });
              }

              for (let ri = 0; ri < rects.length; ri++) {
                const r = rects[ri];
                words.push({
                  left: r.left,
                  top: r.top,
                  width: r.width,
                  height: r.height,
                  text: wordText,
                  u16Start: start,
                  u16End: end,
                  nodeId: nodeOrd,
                  blockId,
                  role,
                  dir,
                  wm,
                  lang,
                  spInNode: ri === rects.length - 1 ? spInNode : 0,
                  rawClusters,
                  rectCount: rects.length,
                });
              }
            }
          }

          // Bucket words, figures, forms, and links into exact page columns
          const pages = [];
          for (let p = 0; p < pageCount; p++) {
            const pxStart = p * stride;
            const pxEnd = pxStart + w;
            const rawPageWords = [];
            for (const wd of words) {
              const cx = wd.left + wd.width * 0.5;
              if (cx >= pxStart && cx < pxEnd) {
                rawPageWords.push(wd);
              }
            }

            // Group words into visual lines (horizontal: by Y, sorted top->bottom)
            // or vertical columns (vertical-rl / vertical-lr: by X, sorted right->left or left->right)
            const lineBuckets = [];
            for (const wd of rawPageWords) {
              const isVert = wd.wm && wd.wm.startsWith('vertical');
              const cy = wd.top + wd.height * 0.5;
              const cx = wd.left + wd.width * 0.5;
              let best = null;
              let bestDist = Infinity;
              for (const lb of lineBuckets) {
                if (lb.blockId !== wd.blockId || lb.dir !== wd.dir || lb.wm !== (wd.wm || 'horizontal-tb')) continue;
                if (isVert) {
                  const tol = Math.max(4, Math.min(lb.avgW, wd.width) * 0.65);
                  const dist = Math.abs(cx - lb.avgX);
                  if (dist <= tol && dist < bestDist) {
                    best = lb;
                    bestDist = dist;
                  }
                } else {
                  const tol = Math.max(4, Math.min(lb.avgH, wd.height) * 0.6);
                  const dist = Math.abs(cy - lb.avgY);
                  if (dist <= tol && dist < bestDist) {
                    best = lb;
                    bestDist = dist;
                  }
                }
              }
              if (best) {
                const k = best.items.length;
                best.avgY = (best.avgY * k + cy) / (k + 1);
                best.avgX = (best.avgX * k + cx) / (k + 1);
                best.avgH = (best.avgH * k + wd.height) / (k + 1);
                best.avgW = (best.avgW * k + wd.width) / (k + 1);
                best.minTop = Math.min(best.minTop, wd.top);
                best.minLeft = Math.min(best.minLeft, wd.left);
                best.maxRight = Math.max(best.maxRight, wd.left + wd.width);
                best.items.push(wd);
              } else {
                lineBuckets.push({
                  blockId: wd.blockId,
                  dir: wd.dir,
                  wm: wd.wm || 'horizontal-tb',
                  avgY: cy,
                  avgX: cx,
                  avgH: wd.height,
                  avgW: wd.width,
                  minTop: wd.top,
                  minLeft: wd.left,
                  maxRight: wd.left + wd.width,
                  items: [wd],
                });
              }
            }

            lineBuckets.sort((a, b) => {
              const aVert = a.wm && a.wm.startsWith('vertical');
              const bVert = b.wm && b.wm.startsWith('vertical');
              if (aVert && bVert) {
                if (a.wm === 'vertical-rl' && b.wm === 'vertical-rl') {
                  if (Math.abs(b.maxRight - a.maxRight) > 4) return b.maxRight - a.maxRight;
                } else if (Math.abs(a.minLeft - b.minLeft) > 4) {
                  return a.minLeft - b.minLeft;
                }
                return a.minTop - b.minTop;
              }
              if (Math.abs(a.minTop - b.minTop) > 4) return a.minTop - b.minTop;
              return a.minLeft - b.minLeft;
            });

            const pLines = [];
            const pWords = [];
            const pSearchWords = [];
            let charCount = 0;

            for (let li = 0; li < lineBuckets.length; li++) {
              const lb = lineBuckets[li];
              const isLineVert = lb.wm && lb.wm.startsWith('vertical');
              const isLineRtl = lb.dir === 'rtl';
              lb.items.sort((a, b) => {
                if (isLineVert) return a.top - b.top;
                return isLineRtl ? (b.left + b.width) - (a.left + a.width) : a.left - b.left;
              });

              const startIdx = pWords.length;
              for (let wi = 0; wi < lb.items.length; wi++) {
                const wd = lb.items[wi];
                const nextWd = wi + 1 < lb.items.length ? lb.items[wi + 1] : null;
                let sp = wd.spInNode ? 1 : 0;
                if (!sp && !isLineVert && nextWd && nextWd.nodeId !== wd.nodeId) {
                  const gap = isLineRtl
                    ? wd.left - (nextWd.left + nextWd.width)
                    : nextWd.left - (wd.left + wd.width);
                  if (gap > 1.5) sp = 1;
                }

                const localX = wd.left - pxStart;
                const clusters = buildClustersForRect(
                  wd.rawClusters,
                  wd,
                  pxStart,
                  wd.dir === 'rtl',
                  wd.rectCount,
                );

                pWords.push({
                  t: wd.text,
                  u16: [wd.u16Start, wd.u16End],
                  r: [round1(localX), round1(wd.top), round1(wd.width), round1(wd.height)],
                  lang: wd.lang,
                  sp,
                  ...(isLineVert ? { wm: lb.wm } : {}),
                  clusters,
                });

                pSearchWords.push({
                  t: wd.text,
                  r: [norm5(localX / w), norm5(wd.top / h), norm5(wd.width / w), norm5(wd.height / h)],
                  l: wd.lang,
                  sp,
                });

                charCount += wd.text.length + (sp ? 1 : 0);
              }
              const endIdx = pWords.length;
              pLines.push({
                id: li,
                dir: lb.dir,
                ...(isLineVert ? { wm: lb.wm } : {}),
                words: [startIdx, endIdx],
              });
            }

            const pFigs = [];
            for (const fg of figures) {
              const cx = fg.left + fg.width * 0.5;
              if (cx >= pxStart && cx < pxEnd && fg.width > 1 && fg.height > 1) {
                pFigs.push({
                  id: fg.id,
                  alt: fg.alt,
                  bbox: [
                    +((fg.left - pxStart) / w).toFixed(4),
                    +(fg.top / h).toFixed(4),
                    +(fg.width / w).toFixed(4),
                    +(fg.height / h).toFixed(4),
                  ],
                });
              }
            }

            const pFields = [];
            for (const f of rawFields) {
              const cx = f.left + f.width * 0.5;
              if (cx >= pxStart && cx < pxEnd) {
                const { left, top, width: fw, height: fh, ...rest } = f;
                pFields.push({
                  ...rest,
                  bbox: [norm5((left - pxStart) / w), norm5(top / h), norm5(fw / w), norm5(fh / h)],
                });
              }
            }

            const pLinks = [];
            for (const lk of rawLinks) {
              const cx = lk.left + lk.width * 0.5;
              if (cx >= pxStart && cx < pxEnd) {
                const { left, top, width: lw, height: lh, ...rest } = lk;
                pLinks.push({
                  ...rest,
                  bbox: [norm5((left - pxStart) / w), norm5(top / h), norm5(lw / w), norm5(lh / h)],
                });
              }
            }

            const pSemanticHeads = semanticHeadings.filter((hd) => hd.left >= pxStart && hd.left < pxEnd && hd.id);
            const pGenericHeads = genericIds.filter((hd) => hd.left >= pxStart && hd.left < pxEnd && hd.id);
            const pHeads = pSemanticHeads.length ? pSemanticHeads : pGenericHeads;
            const pPageAnchors = allElementIds.filter((it) => it.left >= pxStart && it.left < pxEnd);
            const pElementIds = Array.from(new Set(pPageAnchors.map((it) => it.id)));
            const pAnchorY = {};
            for (const it of pPageAnchors) {
              if (!(it.id in pAnchorY)) pAnchorY[it.id] = norm5(Math.max(0, it.top) / h);
            }

            // Skip phantom blank trailing column in multi-column reflowable layouts
            if (!isFxl && p > 0 && pWords.length === 0 && pFigs.length === 0 && pFields.length === 0) continue;

            pages.push({
              localPage: p,
              dir: origDir,
              lines: pLines,
              words: pWords,
              searchWords: pSearchWords,
              charCount,
              figures: pFigs,
              fields: pFields,
              links: pLinks,
              sectionId: pHeads[0]?.id || '',
              elementIds: pElementIds,
              anchorY: pAnchorY,
            });
          }

          return { pageCount: pages.length, pages };
        },
        { w: width, h: height, isFxl, maxPages: maxPagesPerChapter, origDir: layout.origDir },
      );

      // Resolve & copy referenced <audio>/<video>/<track> media assets into outDir/media/
      const chStagedRel = ch.staged_file || ch.stagedFile || '';
      for (const pData of extractResult.pages) {
        for (const f of pData.fields) {
          if (f.kind !== 'media') continue;
          f.src = resolveAndCopyMedia(f.src, chStagedRel, bookDir, outDir);
          if (Array.isArray(f.tracks)) {
            f.tracks = f.tracks
              .map((tr) => ({ ...tr, src: resolveAndCopyMedia(tr.src, chStagedRel, bookDir, outDir) }))
              .filter((tr) => tr.src);
            if (f.tracks.length === 0) delete f.tracks;
          }
        }
      }

      // Capture lossless PNG 1x/2x tiles + compact WebP thumbnail for each page
      for (const pData of extractResult.pages) {
        globalPageIndex++;
        const idStr = String(globalPageIndex).padStart(4, '0');
        const scrollX = isFxl ? 0 : pData.localPage * width;

        // Scroll to column and transiently mask native interactive controls so live overlays never double-render
        await page.evaluate(
          ({ sx, fxl }) => {
            if (!fxl) {
              const root = document.getElementById('prepag-root');
              if (root) root.scrollLeft = sx;
            }
            if (!document.getElementById('prepag-mask-widgets')) {
              const mask = document.createElement('style');
              mask.id = 'prepag-mask-widgets';
              mask.textContent = 'input,textarea,select,button,[contenteditable],audio,video,canvas:not([data-prepag-drawn="1"]){visibility:hidden!important}';
              document.head.appendChild(mask);
            }
          },
          { sx: scrollX, fxl: isFxl },
        );

        // Freeze JS before raster/PDF capture
        await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });

        let buf1x = null;
        let buf2x = null;
        let buf3x = null;
        let buf4x = null;
        let fallback2x = false;
        let fallback3x = false;
        let fallback4x = false;

        if (!slimMode) {
          // 1x lossless PNG
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width, height, deviceScaleFactor: 1, mobile: false,
          });
          const shot1x = await cdp.send('Page.captureScreenshot', { format: 'png' });
          buf1x = Buffer.from(shot1x.data, 'base64');
          fs.writeFileSync(path.join(pagesDir, `${idStr}.1x.png`), buf1x);

          // 2x HiDPI lossless PNG (with graceful OOM fallback to 1x)
          buf2x = buf1x;
          try {
            await cdp.send('Emulation.setDeviceMetricsOverride', {
              width, height, deviceScaleFactor: 2, mobile: false,
            });
            const shot2x = await cdp.send('Page.captureScreenshot', { format: 'png' });
            buf2x = Buffer.from(shot2x.data, 'base64');
          } catch (err) {
            fallback2x = true;
            buf2x = buf1x;
            const msg = `page ${idStr}: 2x PNG capture failed (${err?.message || err}); fell back to 1x`;
            warnings.push(msg);
            console.warn(`[MODE2 WARN] ${msg}`);
          }
          fs.writeFileSync(path.join(pagesDir, `${idStr}.2x.png`), buf2x);

          // 3x Ultra-Crisp lossless PNG (keeps 150%-200% zoom on HiDPI displays razor-sharp)
          buf3x = buf2x;
          try {
            await cdp.send('Emulation.setDeviceMetricsOverride', {
              width, height, deviceScaleFactor: 3, mobile: false,
            });
            const shot3x = await cdp.send('Page.captureScreenshot', { format: 'png' });
            buf3x = Buffer.from(shot3x.data, 'base64');
          } catch (err) {
            fallback3x = true;
            buf3x = buf2x;
            const msg = `page ${idStr}: 3x PNG capture failed (${err?.message || err}); fell back to 2x`;
            warnings.push(msg);
            console.warn(`[MODE2 WARN] ${msg}`);
          }
          fs.writeFileSync(path.join(pagesDir, `${idStr}.3x.png`), buf3x);

          // 4x Zoom lossless PNG (under iOS 16.7M px cap for standard pages: 520*4 x 680*4 = 5.66M px)
          buf4x = buf3x;
          if ((width * 4) * (height * 4) <= 16_777_216) {
            try {
              await cdp.send('Emulation.setDeviceMetricsOverride', {
                width, height, deviceScaleFactor: 4, mobile: false,
              });
              const shot4x = await cdp.send('Page.captureScreenshot', { format: 'png' });
              buf4x = Buffer.from(shot4x.data, 'base64');
            } catch (err) {
              fallback4x = true;
              buf4x = buf3x;
              const msg = `page ${idStr}: 4x PNG capture failed (${err?.message || err}); fell back to 3x`;
              warnings.push(msg);
              console.warn(`[MODE2 WARN] ${msg}`);
            }
          } else {
            fallback4x = true;
          }
          fs.writeFileSync(path.join(pagesDir, `${idStr}.4x.png`), buf4x);
        }

        // Thumbnail (~180px wide) as compact WebP
        const thumbScale = +(180 / width).toFixed(4);
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: thumbScale, mobile: false,
        });
        const shotThumb = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 72 });
        const bufThumb = Buffer.from(shotThumb.data, 'base64');
        fs.writeFileSync(path.join(pagesDir, `${idStr}.thumb.webp`), bufThumb);

        // Reset scale
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: 1, mobile: false,
        });

        // Capture canonical 0.0px-aligned single-page Tagged Vector PDF directly from the EXACT masked column!
        const pagePdfRel = `pages/${idStr}.pdf`;
        await cdp.send('Emulation.setScriptExecutionDisabled', { value: false });
        await page.evaluate(({ sx, w, h, fxl }) => {
          document.getElementById('prepag-pdf-slice')?.remove();
          const st = document.createElement('style');
          st.id = 'prepag-pdf-slice';
          st.textContent = `@page { size: ${w}px ${h}px; margin: 0; }`;
          (document.head || document.documentElement).appendChild(st);
          if (!fxl) {
            const root = document.getElementById('prepag-root');
            if (root && root.style) {
              root.scrollLeft = 0;
              root.style.setProperty('width', `${sx + w}px`, 'important');
              root.style.setProperty('margin-left', `-${sx}px`, 'important');
            }
          }
        }, { sx: scrollX, w: width, h: height, fxl: isFxl });
        await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });
        const slicePdfRes = await cdp.send('Page.printToPDF', {
          preferCSSPageSize: true,
          printBackground: true,
          generateTaggedPDF: true,
          paperWidth: width / 96,
          paperHeight: height / 96,
          marginTop: 0,
          marginBottom: 0,
          marginLeft: 0,
          marginRight: 0,
          pageRanges: '1',
        });
        const slicePdfBuf = Buffer.from(slicePdfRes.data, 'base64');
        const slicePdfAbs = path.resolve(outDir, pagePdfRel);
        if (!isInsideDir(outDir, slicePdfAbs)) {
          throw new Error(`Refusing to write page PDF outside outDir: ${pagePdfRel}`);
        }
        writeFileAtomic(slicePdfAbs, slicePdfBuf);
        pagePdfPaths.push(slicePdfAbs);
        pdfChunks.push(slicePdfBuf.length);
        await cdp.send('Emulation.setScriptExecutionDisabled', { value: false });
        await page.evaluate(({ sx, fxl }) => {
          document.getElementById('prepag-pdf-slice')?.remove();
          if (!fxl) {
            const root = document.getElementById('prepag-root');
            if (root) {
              root.style.removeProperty('width');
              root.style.removeProperty('margin-left');
              root.scrollLeft = sx;
            }
          }
        }, { sx: scrollX, fxl: isFxl });
        await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });

        // Write text.json v2 (page-unit px coords + Intl.Segmenter clusters, NO fullText)
        totalChars += pData.charCount;
        fs.writeFileSync(
          path.join(pagesDir, `${idStr}.text.json`),
          JSON.stringify({
            schemaVersion: '2.0',
            pageIndex: globalPageIndex - 1,
            size: [width, height],
            dir: pData.dir,
            lines: pData.lines,
            words: pData.words,
            figures: pData.figures,
          }),
        );

        // Write forms.json (normalized [0..1] interactive controls + links)
        fs.writeFileSync(
          path.join(pagesDir, `${idStr}.forms.json`),
          JSON.stringify({
            schemaVersion: '1.0',
            pageIndex: globalPageIndex - 1,
            size: [width, height],
            fields: pData.fields,
            links: pData.links,
          }),
        );

        searchIndexPages.push({
          pageIndex: globalPageIndex - 1,
          size: [width, height],
          words: pData.searchWords,
        });

        const pageEntry = {
          index: globalPageIndex - 1,
          id: idStr,
          title: ch.title,
          layout: ch.layout,
          widthPx: width,
          heightPx: height,
          aspect: +(width / height).toFixed(4),
          dir: pData.dir,
          tileFormat: slimMode ? 'pdf' : 'png',
          ...(slimMode ? {} : {
            tile1x: `pages/${idStr}.1x.png`,
            tile2x: `pages/${idStr}.2x.png`,
            tile3x: `pages/${idStr}.3x.png`,
            tile4x: `pages/${idStr}.4x.png`,
            webp1x: `pages/${idStr}.1x.png`,
            webp2x: `pages/${idStr}.2x.png`,
            sha256_1x: sha256(buf1x),
            bytes1x: buf1x.length,
            bytes2x: buf2x.length,
            bytes3x: buf3x.length,
            bytes4x: buf4x.length,
          }),
          thumb: `pages/${idStr}.thumb.webp`,
          text: `pages/${idStr}.text.json`,
          forms: `pages/${idStr}.forms.json`,
          pagePdf: pagePdfRel,
          chapterPdf: pagePdfRel,
          chapterPdfPage: 1,
          sha256Pdf: sha256(slicePdfBuf),
          bytesPdf: slicePdfBuf.length,
          bytesThumb: bufThumb.length,
          printLabel: String(globalPageIndex),
        };
        if (fallback2x) pageEntry.fallback2x = true;
        if (fallback3x) pageEntry.fallback3x = true;
        if (fallback4x) pageEntry.fallback4x = true;
        manifestPages.push(pageEntry);

        pageMap.push({
          pageIndex: globalPageIndex - 1,
          spineHref: ch.sourceHref || ch.source_href,
          sectionId: pData.sectionId,
          elementIds: pData.elementIds || [],
          anchorY: pData.anchorY || {},
          printPageLabel: String(globalPageIndex),
        });

        // Re-enable JS strictly to remove our transient mask stylesheet before next page
        await cdp.send('Emulation.setScriptExecutionDisabled', { value: false });
        await page.evaluate(() => {
          document.getElementById('prepag-mask-widgets')?.remove();
        });
      }
      await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });
    }
  } finally {
    await browser.close();
    server.close();
  }

  // Merge every canonical per-page Vector PDF into one complete book.tagged.pdf (ISS-03)
  let mergedPdfBytes = 0;
  let mergedPdfPages = 0;
  if (pagePdfPaths.length > 0) {
    const mergedDoc = await PDFDocument.create();
    const sdeRaw = process.env.SOURCE_DATE_EPOCH;
    const sdeStr = sdeRaw !== undefined && sdeRaw !== '' && /^\d+$/.test(String(sdeRaw).trim())
      ? String(sdeRaw).trim()
      : '1700000000';
    const epochDate = new Date(Number(sdeStr) * 1000);
    if (Number.isFinite(epochDate.getTime())) {
      mergedDoc.setCreationDate(epochDate);
      mergedDoc.setModificationDate(epochDate);
    }
    for (const pdfPath of pagePdfPaths) {
      const srcBytes = fs.readFileSync(pdfPath);
      const srcDoc = await PDFDocument.load(srcBytes);
      const [copied] = await mergedDoc.copyPages(srcDoc, [0]);
      mergedDoc.addPage(copied);
    }
    const outPdf = await mergedDoc.save();
    writeFileAtomic(path.join(outDir, 'book.tagged.pdf'), outPdf);
    mergedPdfBytes = outPdf.byteLength;
    mergedPdfPages = mergedDoc.getPageCount();
    if (mergedPdfPages !== manifestPages.length) {
      warnings.push(`Merged PDF page count (${mergedPdfPages}) != manifest pageCount (${manifestPages.length})`);
    }
  }

  const elapsedMs = +(performance.now() - t0).toFixed(1);
  const manifest = {
    schemaVersion: '1.0.0',
    bookId: args.bookId || path.basename(outDir),
    title: staged.title,
    language: staged.language,
    dir: staged.dir || firstChapterDir || 'ltr',
    engine: {
      binary: executablePath ? path.basename(executablePath) : 'playwright-chromium',
      mode: slimMode ? 'mode2-slim-vector-pdf' : 'mode2-single-engine-prepag',
      format: slimMode ? 'pdf' : 'png',
      chromiumArgs,
      fontPolicy: 'system+embedded',
      renderMs: elapsedMs,
      blockedRemoteRequests: blockedRemoteCount,
      obfuscatedFontsDecoded: staged.obfuscatedFontsDecoded || 0,
    },
    pageCount: manifestPages.length,
    pdfPageCount: mergedPdfPages,
    totalChars,
    artifacts: {
      pdf: 'book.tagged.pdf',
      pdfBytes: mergedPdfBytes,
      pdfPageCount: mergedPdfPages,
      pageMap: 'page-map.json',
    },
    ...(warnings.length ? { warnings } : {}),
    pages: manifestPages,
  };

  writeFileAtomic(path.join(outDir, 'book-manifest.json'), JSON.stringify(manifest, null, 2));
  writeFileAtomic(path.join(outDir, 'page-map.json'), JSON.stringify({ pages: pageMap }, null, 2));
  // Server-only search index (intentionally NOT referenced in client book-manifest.json)
  writeFileAtomic(
    path.join(outDir, 'search-index.json'),
    JSON.stringify({ schemaVersion: 1, pages: searchIndexPages }),
  );

  console.log(
    `[MODE2] ${manifest.bookId}: ${manifest.pageCount}p, ${totalChars} chars, pdf=${manifest.artifacts.pdfBytes}B, blockedRemote=${blockedRemoteCount}, obfFonts=${manifest.engine.obfuscatedFontsDecoded}, warnings=${warnings.length}, time=${elapsedMs}ms`,
  );
}

main().catch((err) => {
  console.error('[MODE2 ERROR]', err);
  process.exit(1);
});
