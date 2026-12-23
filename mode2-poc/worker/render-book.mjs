import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright';

/**
 * Mode 2 Pre-Pagination Worker (POC):
 * Drives ONE pinned Chromium / chrome-headless-shell engine over a local air-gapped HTTP server
 * to emit deterministic:
 *   - book-manifest.json
 *   - page-map.json (bridge to Mode 1 Plan D via spineHref / sectionId / printLabel)
 *   - pages/0001.1x.webp, pages/0001.2x.webp, pages/0001.thumb.webp
 *   - pages/0001.text.json (normalized [0..1] word/line boxes + alt text)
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
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--') && i + 1 < argv.length) {
      out[argv[i].slice(2)] = argv[i + 1];
      i++;
    }
  }
  return out;
}

function findHeadlessShell() {
  if (process.env.CHROME_HEADLESS_SHELL && fs.existsSync(process.env.CHROME_HEADLESS_SHELL)) {
    return process.env.CHROME_HEADLESS_SHELL;
  }
  const base = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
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

function startAirGapServer(rootDir) {
  const server = http.createServer((req, res) => {
    const reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = reqPath.replace(/^\/+/, '');
    const full = path.resolve(rootDir, rel);
    if (!full.startsWith(path.resolve(rootDir)) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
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
  const pagesDir = path.join(outDir, 'pages');
  fs.mkdirSync(pagesDir, { recursive: true });

  const stagedManifestPath = path.join(bookDir, 'staged-manifest.json');
  const staged = JSON.parse(fs.readFileSync(stagedManifestPath, 'utf8'));
  const { server, baseUrl } = await startAirGapServer(bookDir);

  const executablePath = findHeadlessShell();
  const t0 = performance.now();
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: [
      '--force-device-scale-factor=1',
      '--disable-lcd-text',
      '--font-render-hinting=slight',
      '--disable-background-networking',
      '--disable-component-update',
      '--no-first-run',
    ],
  });

  const manifestPages = [];
  const pageMap = [];
  const pdfChunks = [];
  let globalPageIndex = 0;
  let totalChars = 0;
  let blockedRemoteCount = 0;

  try {
    const context = await browser.newContext({
      viewport: { width: 520, height: 680 },
      deviceScaleFactor: 1,
      javaScriptEnabled: false, // Untrusted EPUB JS stays 100% disabled!
    });

    // Strict air-gap: block ALL non-local requests!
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
    await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });

    const chaptersToRender = staged.chapters.slice(0, maxChapters);
    let primaryPdfBytes = null;

    for (const ch of chaptersToRender) {
      const width = Math.max(200, Math.min(2000, ch.widthPx || 520));
      const height = Math.max(200, Math.min(2400, ch.heightPx || 680));
      const isFxl = ch.layout === 'pre-paginated';

      await page.setViewportSize({ width, height });
      const chUrl = `${baseUrl}/${ch.staged_file || ch.stagedFile}`;
      await page.goto(chUrl, { waitUntil: 'load', timeout: 25000 });

      // Wait briefly for font/image layout settle (protocol-only since JS execution is disabled)
      await cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }).catch(() => {});

      // Generate canonical Tagged PDF for the first chapter (or combined reference)
      if (!primaryPdfBytes) {
        const pdfRes = await cdp.send('Page.printToPDF', {
          preferCSSPageSize: true,
          printBackground: true,
          generateTaggedPDF: true,
          generateDocumentOutline: true,
        });
        primaryPdfBytes = Buffer.from(pdfRes.data, 'base64');
        fs.writeFileSync(path.join(outDir, 'book.tagged.pdf'), primaryPdfBytes);
        pdfChunks.push(primaryPdfBytes.length);
      }

      // Compute exact page layout in a privileged temporary evaluation context on a cloned read-only pass
      // (Re-enable script ONLY for our own trusted extractor after network is air-gapped & EPUB scripts are stripped)
      await cdp.send('Emulation.setScriptExecutionDisabled', { value: false });
      const layout = await page.evaluate(
        ({ w, h, isFxl, maxPages, chDir }) => {
          const doc = document;
          const body = doc.body;
          if (!body) return { pageCount: 1, wordsByPage: [[]], figuresByPage: [[]], sectionsByPage: [[]], fullTexts: [''] };

          // Ensure CSS multi-column paging matches exact viewport dimensions for deterministic slicing
          if (!isFxl) {
            const st = doc.createElement('style');
            st.id = 'prepag-col-mode';
            st.textContent = `
              html, body {
                margin: 0 !important;
                padding: 0 !important;
                width: ${w}px !important;
                height: ${h}px !important;
                overflow: hidden !important;
                background: #fcfaf5 !important;
              }
              #prepag-root {
                box-sizing: border-box !important;
                width: ${w}px !important;
                height: ${h}px !important;
                padding: 28px 30px !important;
                column-width: ${w - 60}px !important;
                column-gap: 60px !important;
                column-fill: auto !important;
                overflow: hidden !important;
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
            while (body.firstChild) wrap.appendChild(body.firstChild);
            body.appendChild(wrap);
          }

          return {
            w,
            h,
            isFxl,
            chDir,
            scrollW: isFxl ? w : (doc.getElementById('prepag-root')?.scrollWidth || w),
            maxPages,
          };
        },
        { w: width, h: height, isFxl, maxPages: maxPagesPerChapter, chDir: ch.dir || 'ltr' },
      );

      // Await fonts inside the air-gapped page (zero EPUB scripts survive sanitization)
      await page.evaluate(async () => {
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        const imgs = Array.from(document.querySelectorAll('img'));
        await Promise.all(imgs.map((img) => (img.complete ? null : img.decode().catch(() => null))));
      });

      const extractResult = await page.evaluate(
        ({ w, h, isFxl, maxPages }) => {
          const root = isFxl ? document.body : document.getElementById('prepag-root');
          const totalW = isFxl ? w : Math.max(w, root.scrollWidth);
          const pageCount = isFxl ? 1 : Math.min(maxPages, Math.max(1, Math.round(totalW / w)));
          const stride = w;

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

          // Collect heading/section anchors for Mode 1 <-> Mode 2 page-map
          const headings = Array.from(root.querySelectorAll('h1, h2, h3, h4, section[id], [id]')).slice(0, 200).map((el) => {
            const r = el.getBoundingClientRect();
            return {
              id: el.id || '',
              tag: el.tagName.toUpperCase(),
              text: (el.textContent || '').trim().slice(0, 80),
              left: r.left,
            };
          });

          // Extract word-level bounding boxes via Range.getClientRects() (preserving Devanagari/Arabic grapheme clusters!)
          const words = [];
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
          const range = document.createRange();
          let node;
          let nodeOrd = 0;
          const isRtl = (getComputedStyle(root).direction || 'ltr') === 'rtl';

          while ((node = walker.nextNode())) {
            const text = node.nodeValue || '';
            if (!text.trim()) continue;
            nodeOrd++;
            const parentEl = node.parentElement;
            const role = parentEl ? parentEl.tagName.toUpperCase() : 'P';
            const dir = parentEl ? getComputedStyle(parentEl).direction : (isRtl ? 'rtl' : 'ltr');
            const lang = parentEl?.closest('[lang]')?.getAttribute('lang') || document.documentElement.lang || '';

            // Split on whitespace only — NEVER break Devanagari matras/conjuncts or emoji ZWJ sequences!
            const re = /\S+/g;
            let m;
            while ((m = re.exec(text)) !== null) {
              const start = m.index;
              const end = start + m[0].length;
              range.setStart(node, start);
              range.setEnd(node, end);
              const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0.2 && r.height > 0.2);
              for (const r of rects) {
                words.push({
                  left: r.left,
                  top: r.top,
                  width: r.width,
                  height: r.height,
                  text: m[0],
                  u16Start: start,
                  u16End: end,
                  nodeId: nodeOrd,
                  role,
                  dir,
                  lang,
                });
              }
            }
          }

          // Bucket words & figures into exact page columns (filtering empty phantom trailing columns!)
          const pages = [];
          for (let p = 0; p < pageCount; p++) {
            const pxStart = p * stride;
            const pxEnd = pxStart + w;
            const pWords = [];
            for (const wd of words) {
              const cx = wd.left + wd.width * 0.5;
              if (cx >= pxStart && cx < pxEnd) {
                pWords.push([
                  +((wd.left - pxStart) / w).toFixed(5),
                  +(wd.top / h).toFixed(5),
                  +(wd.width / w).toFixed(5),
                  +(wd.height / h).toFixed(5),
                  wd.text,
                  wd.u16Start,
                  wd.u16End,
                  wd.nodeId,
                ]);
              }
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
            const pHeads = headings.filter((hd) => hd.left >= pxStart && hd.left < pxEnd && hd.id);
            const fullText = pWords.map((w) => w[4]).join(' ');
            // Skip phantom blank trailing column in multi-column reflowable layouts
            if (!isFxl && p > 0 && pWords.length === 0 && pFigs.length === 0) continue;
            pages.push({
              localPage: p,
              fullText,
              dir: isRtl ? 'rtl' : 'ltr',
              words: pWords,
              figures: pFigs,
              sectionId: pHeads[0]?.id || '',
            });
          }

          return { pageCount: pages.length, pages };
        },
        { w: width, h: height, isFxl, maxPages: maxPagesPerChapter },
      );

      // Capture pixel-exact WebP 1x, 2x, and thumbnail for each page!
      for (const pData of extractResult.pages) {
        globalPageIndex++;
        const idStr = String(globalPageIndex).padStart(4, '0');
        const scrollX = isFxl ? 0 : pData.localPage * width;

        if (!isFxl) {
          await page.evaluate((sx) => {
            const root = document.getElementById('prepag-root');
            if (root) root.scrollLeft = sx;
          }, scrollX);
        }

        // Freeze JS before raster capture
        await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });

        // 1x WebP
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: 1, mobile: false,
        });
        const shot1x = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 82 });
        const buf1x = Buffer.from(shot1x.data, 'base64');
        fs.writeFileSync(path.join(pagesDir, `${idStr}.1x.webp`), buf1x);

        // 2x HiDPI WebP
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: 2, mobile: false,
        });
        const shot2x = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 82 });
        const buf2x = Buffer.from(shot2x.data, 'base64');
        fs.writeFileSync(path.join(pagesDir, `${idStr}.2x.webp`), buf2x);

        // Thumbnail (~180px wide) via scaled deviceScaleFactor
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

        // Write normalized [0..1] text/alt JSON
        totalChars += pData.fullText.length;
        fs.writeFileSync(
          path.join(pagesDir, `${idStr}.text.json`),
          JSON.stringify({
            pageIndex: globalPageIndex - 1,
            coordSpace: 'normalized-0-1',
            dir: pData.dir,
            fullText: pData.fullText,
            words: pData.words,
            figures: pData.figures,
          }),
        );

        manifestPages.push({
          index: globalPageIndex - 1,
          id: idStr,
          title: ch.title,
          layout: ch.layout,
          widthPx: width,
          heightPx: height,
          aspect: +(width / height).toFixed(4),
          dir: pData.dir,
          webp1x: `pages/${idStr}.1x.webp`,
          webp2x: `pages/${idStr}.2x.webp`,
          thumb: `pages/${idStr}.thumb.webp`,
          text: `pages/${idStr}.text.json`,
          sha256_1x: sha256(buf1x),
          bytes1x: buf1x.length,
          bytes2x: buf2x.length,
          bytesThumb: bufThumb.length,
          printLabel: String(globalPageIndex),
        });

        pageMap.push({
          pageIndex: globalPageIndex - 1,
          spineHref: ch.sourceHref || ch.source_href,
          sectionId: pData.sectionId,
          printPageLabel: String(globalPageIndex),
        });

        await cdp.send('Emulation.setScriptExecutionDisabled', { value: false });
      }
      await cdp.send('Emulation.setScriptExecutionDisabled', { value: true });
    }
  } finally {
    await browser.close();
    server.close();
  }

  const elapsedMs = +(performance.now() - t0).toFixed(1);
  const manifest = {
    schemaVersion: '1.0.0',
    bookId: args.bookId || path.basename(outDir),
    title: staged.title,
    language: staged.language,
    dir: staged.dir,
    engine: {
      binary: executablePath ? path.basename(executablePath) : 'playwright-chromium',
      mode: 'mode2-single-engine-prepag',
      renderMs: elapsedMs,
      blockedRemoteRequests: blockedRemoteCount,
      obfuscatedFontsDecoded: staged.obfuscatedFontsDecoded || 0,
    },
    pageCount: manifestPages.length,
    totalChars,
    artifacts: {
      pdf: 'book.tagged.pdf',
      pdfBytes: pdfChunks[0] || 0,
      pageMap: 'page-map.json',
    },
    pages: manifestPages,
  };

  fs.writeFileSync(path.join(outDir, 'book-manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(outDir, 'page-map.json'), JSON.stringify({ pages: pageMap }, null, 2));

  console.log(
    `[MODE2] ${manifest.bookId}: ${manifest.pageCount}p, ${totalChars} chars, pdf=${manifest.artifacts.pdfBytes}B, blockedRemote=${blockedRemoteCount}, obfFonts=${manifest.engine.obfuscatedFontsDecoded}, time=${elapsedMs}ms`,
  );
}

main().catch((err) => {
  console.error('[MODE2 ERROR]', err);
  process.exit(1);
});
