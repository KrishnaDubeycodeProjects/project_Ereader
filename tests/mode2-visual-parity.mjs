import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGatewayServer } from '../mode2-poc/gateway/server.mjs';

/**
 * Real Client-Side Visual, Overlay & Scroll-Mode Parity Suite (ISS-02 + ISS-01).
 *
 * Unlike tests/mode2-verify.mjs (which verifies identical SERVER ARTIFACT BYTES),
 * this suite captures ACTUAL displayed page screenshots, measures live DOM
 * bounding boxes, verifies Safari/WebKit alpha highlight fallback legibility
 * (`data-blend-fallback="alpha"`), and proves Scroll Mode renders non-blank
 * PDF canvases across Chromium, Firefox, and WebKit at locked viewport & DPR.
 *
 * Usage:
 *   node tests/mode2-visual-parity.mjs
 *   node tests/mode2-visual-parity.mjs --books=repo-samples,complex-workbook
 *   ONLY_ENGINE=chromium MAX_DIFF_PCT=5.5 node tests/mode2-visual-parity.mjs
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ARTIFACTS_DIR = path.join(ROOT_DIR, 'mode2-poc', 'artifacts');

const DEFAULT_BOOKS = [
  'repo-samples',
  'complex-workbook',
  'idpf-arabic-rtl',
  'idpf-moby-dick',
];

function parseCliFlag(prefix) {
  const arg = process.argv.slice(2).find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : '';
}

function pickTestBooks() {
  const cliBooks = parseCliFlag('--books=');
  const envBooks = process.env.BOOKS || process.env.BOOK_ID || '';
  const requestedRaw = cliBooks || envBooks;
  const candidates = requestedRaw
    ? requestedRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : DEFAULT_BOOKS;

  const available = candidates.filter((id) =>
    fs.existsSync(path.join(ARTIFACTS_DIR, id, 'book-manifest.json')),
  );
  if (requestedRaw && available.length !== candidates.length) {
    const missing = candidates.filter((id) => !available.includes(id));
    throw new Error(`Requested book(s) missing book-manifest.json: ${missing.join(', ')}`);
  }
  if (available.length === 0) {
    const any = fs.readdirSync(ARTIFACTS_DIR).find((n) =>
      fs.existsSync(path.join(ARTIFACTS_DIR, n, 'book-manifest.json')),
    );
    assert.ok(any, 'No rendered Mode 2 book found in mode2-poc/artifacts/');
    return [any];
  }
  return available;
}

async function decodePngBuffer(page, pngBuf, darkCutoff = 120) {
  const b64 = pngBuf.toString('base64');
  return page.evaluate(async ({ src, darkCutoff }) => {
    const img = new Image();
    img.src = `data:image/png;base64,${src}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, img.width, img.height).data;
    let darkPixels = 0;
    let totalLum = 0;
    const count = img.width * img.height;
    for (let i = 0; i < data.length; i += 4) {
      const lum = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      totalLum += lum;
      if (lum < darkCutoff) darkPixels++;
    }
    return {
      width: img.width,
      height: img.height,
      meanLum: +(totalLum / Math.max(1, count)).toFixed(2),
      darkRatio: +(darkPixels / Math.max(1, count)).toFixed(5),
    };
  }, { src: b64, darkCutoff });
}

async function comparePngsInBrowser(page, refBuf, testBuf, tol = 12) {
  const aB64 = refBuf.toString('base64');
  const bB64 = testBuf.toString('base64');
  return page.evaluate(async ({ aB64, bB64, tol }) => {
    const load = async (s) => {
      const img = new Image();
      img.src = `data:image/png;base64,${s}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return { w: img.width, h: img.height, data: ctx.getImageData(0, 0, img.width, img.height).data };
    };
    const a = await load(aB64);
    const b = await load(bB64);
    if (a.w !== b.w || a.h !== b.h) {
      return { dimMatch: false, aDims: `${a.w}x${a.h}`, bDims: `${b.w}x${b.h}`, diffPct: 100, maxDelta: 255 };
    }
    let diffPx = 0;
    let maxDelta = 0;
    let sumAbsDelta = 0;
    const total = a.w * a.h;
    for (let i = 0; i < a.data.length; i += 4) {
      const dr = Math.abs(a.data[i] - b.data[i]);
      const dg = Math.abs(a.data[i + 1] - b.data[i + 1]);
      const db = Math.abs(a.data[i + 2] - b.data[i + 2]);
      const d = Math.max(dr, dg, db);
      sumAbsDelta += (dr + dg + db) / 3;
      if (d > maxDelta) maxDelta = d;
      if (d > tol) diffPx++;
    }
    return {
      dimMatch: true,
      aDims: `${a.w}x${a.h}`,
      bDims: `${b.w}x${b.h}`,
      diffPct: +((diffPx / Math.max(1, total)) * 100).toFixed(3),
      meanAbsDelta: +(sumAbsDelta / Math.max(1, total)).toFixed(2),
      maxDelta,
    };
  }, { aB64, bB64, tol });
}

async function captureBookOnEngine(browser, spec, baseUrl, bookId) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const errors = [];
  const consoleErrors = [];
  const failedReqs = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('response', (res) => { if (res.status() >= 400) failedReqs.push(`${res.status()} ${new URL(res.url()).pathname}`); });

  try {
    await page.goto(`${baseUrl}/host.html?backend=exact&book=${encodeURIComponent(bookId)}&view=pdf`, {
      waitUntil: 'domcontentloaded',
    });
    try {
      await page.waitForFunction(() => {
        const c = document.querySelector('.exact-pdf-canvas');
        if (c && getComputedStyle(c).display !== 'none' && c.width > 0 && c.height > 0) {
          try {
            const ctx = c.getContext('2d');
            const d = ctx.getImageData(0, 0, c.width, c.height).data;
            let dark = 0;
            for (let i = 0; i < d.length; i += 16) {
              if (d[i] < 160 && d[i + 1] < 160 && d[i + 2] < 160) dark++;
            }
            if (dark > 100) return true;
          } catch {}
        }
        return false;
      }, null, { timeout: 30000 });
    } catch (waitErr) {
      const diag = await page.evaluate(() => {
        const c = document.querySelector('.exact-pdf-canvas');
        const status = document.getElementById('status-info')?.textContent?.trim() || '';
        const errEl = document.querySelector('.exact-error, #error-msg')?.textContent?.trim() || '';
        let dark = -1;
        if (c && c.width > 0 && c.height > 0) {
          try {
            const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
            dark = 0;
            for (let i = 0; i < d.length; i += 16) {
              if (d[i] < 160 && d[i + 1] < 160 && d[i + 2] < 160) dark++;
            }
          } catch (e) { dark = -2; }
        }
        return {
          hasCanvas: Boolean(c),
          display: c ? getComputedStyle(c).display : 'none',
          w: c?.width || 0,
          h: c?.height || 0,
          dark,
          status,
          errEl,
        };
      }).catch(() => ({}));
      throw new Error(
        `[${spec.name}/${bookId}] PDF canvas timeout: ${JSON.stringify(diag)} pageErrors=${JSON.stringify(errors)} consoleErrors=${JSON.stringify(consoleErrors.slice(0, 3))} failedReqs=${JSON.stringify(failedReqs.slice(0, 5))}`,
      );
    }
    await page.waitForTimeout(700);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    // Measure live box geometry (relative to .exact-page-box)
    const boxGeom = await page.evaluate(() => {
      const pb = document.querySelector('.exact-page-box');
      const r = pb.getBoundingClientRect();
      const rel = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return {
          x: +(b.x - r.x).toFixed(1),
          y: +(b.y - r.y).toFixed(1),
          w: +b.width.toFixed(1),
          h: +b.height.toFixed(1),
        };
      };
      return {
        pageW: +r.width.toFixed(1),
        pageH: +r.height.toFixed(1),
        hlLayer: rel('.exact-hl-layer'),
        selLayer: rel('.exact-sel-layer'),
        inkLayer: rel('.exact-ink-layer'),
        formLayer: rel('.exact-form-layer'),
        wm: rel('.exact-watermark'),
        pdfVisible: getComputedStyle(document.querySelector('.exact-pdf-canvas')).display !== 'none',
        hlBlend: getComputedStyle(document.querySelector('.exact-hl-layer')).mixBlendMode,
      };
    });

    let pagePng = await page.locator('.exact-page-box').screenshot();
    let baseStats = await decodePngBuffer(page, pagePng);
    for (let attempt = 0; attempt < 4 && baseStats.darkRatio < 0.002; attempt++) {
      await page.waitForTimeout(400);
      pagePng = await page.locator('.exact-page-box').screenshot();
      baseStats = await decodePngBuffer(page, pagePng);
    }
    assert.ok(baseStats.darkRatio >= 0.002, `${spec.name}/${bookId}: baseline screenshot has no text pixels (darkRatio=${baseStats.darkRatio})`);

    // ISS-01 check: trigger full-page yellow highlight and verify alpha fallback keeps text dark & legible
    await page.evaluate(() => {
      const hlLayer = document.querySelector('.exact-hl-layer');
      const shell = document.querySelector('.exact-shell');
      shell.dataset.blendFallback = 'alpha';
      const rect = document.createElement('div');
      rect.className = 'exact-hl-rect';
      rect.style.cssText = 'left:0%;top:0%;width:100%;height:100%;background:rgba(250,204,21,0.42);';
      hlLayer.innerHTML = '';
      hlLayer.appendChild(rect);
    });
    const fallbackBlend = await page.evaluate(() => getComputedStyle(document.querySelector('.exact-hl-layer')).mixBlendMode);
    assert.equal(fallbackBlend, 'normal', `${spec.name}/${bookId}: data-blend-fallback="alpha" must disable mix-blend-mode`);
    const alphaShot = await page.locator('.exact-page-box').screenshot();
    // Exact alpha-blended luminance cutoff for rgba(250,204,21,0.42) over dark ink (<120 -> <0.58*120 + 0.42*204 = 155.3)
    const alphaStats = await decodePngBuffer(page, alphaShot, 156);
    assert.ok(
      alphaStats.darkRatio >= baseStats.darkRatio * 0.65 && alphaStats.darkRatio > 0.0005,
      `${spec.name}/${bookId}: text pixels washed out under alpha highlight (base=${baseStats.darkRatio}, alpha=${alphaStats.darkRatio})`,
    );

    // Clean synthetic highlight before Scroll Mode probe
    await page.evaluate(() => {
      document.querySelector('.exact-hl-layer').innerHTML = '';
      delete document.querySelector('.exact-shell').dataset.blendFallback;
    });

    // Scroll Mode parity check: confirm real non-blank PDF canvas renders in slot 0
    await page.click('#mode-btn');
    try {
      await page.waitForFunction(() => {
        const btn = document.getElementById('mode-btn');
        if (!btn || btn.textContent?.trim() !== 'Scroll') return false;
        const slots = document.querySelectorAll('.exact-page-slot');
        if (slots.length < 1) return false;
        const c = slots[0].querySelector('canvas.exact-pdf-canvas');
        if (!c || getComputedStyle(c).display === 'none' || c.width === 0 || c.height === 0) return false;
        try {
          const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          let dark = 0;
          for (let i = 0; i < d.length; i += 16) {
            if (d[i + 3] > 128 && d[i] < 180 && d[i + 1] < 180 && d[i + 2] < 180) dark++;
          }
          return dark > 100;
        } catch {
          return false;
        }
      }, null, { timeout: 25000 });
    } catch {
      const diag = await page.evaluate(() => {
        const btn = document.getElementById('mode-btn');
        const slots = Array.from(document.querySelectorAll('.exact-page-slot'));
        const slot0 = slots[0];
        const c = slot0?.querySelector('canvas.exact-pdf-canvas');
        const img = slot0?.querySelector('img.exact-page-img');
        let dark = -1;
        if (c && c.width > 0 && c.height > 0) {
          try {
            const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
            dark = 0;
            for (let i = 0; i < d.length; i += 16) {
              if (d[i + 3] > 128 && d[i] < 180 && d[i + 1] < 180 && d[i + 2] < 180) dark++;
            }
          } catch { dark = -2; }
        }
        return {
          modeLabel: btn?.textContent?.trim() || '',
          slotCount: slots.length,
          hasCanvas: Boolean(c),
          display: c ? getComputedStyle(c).display : 'none',
          w: c?.width || 0,
          h: c?.height || 0,
          dark,
          imgDisplay: img ? getComputedStyle(img).display : 'none',
          hasImgSrc: Boolean(img?.getAttribute('src')),
          imgNatW: img?.naturalWidth || 0,
        };
      }).catch(() => ({}));
      throw new Error(
        `[${spec.name}/${bookId}] Scroll Mode timeout: ${JSON.stringify(diag)} pageErrors=${JSON.stringify(errors)} consoleErrors=${JSON.stringify(consoleErrors.slice(0, 5))} failedReqs=${JSON.stringify(failedReqs.slice(0, 5))}`,
      );
    }
    await page.waitForTimeout(300);

    const scrollAudit = await page.evaluate(() => {
      const slots = Array.from(document.querySelectorAll('.exact-page-slot'));
      const canvases = Array.from(document.querySelectorAll('.exact-page-slot canvas.exact-pdf-canvas'))
        .filter((c) => getComputedStyle(c).display !== 'none' && c.width > 0 && c.height > 0);
      let slot0Dark = 0;
      if (canvases[0]) {
        const d = canvases[0].getContext('2d').getImageData(0, 0, canvases[0].width, canvases[0].height).data;
        for (let i = 0; i < d.length; i += 16) {
          if (d[i] < 180 && d[i + 1] < 180 && d[i + 2] < 180) slot0Dark++;
        }
      }
      return {
        modeLabel: document.getElementById('mode-btn')?.textContent?.trim() || '',
        slotCount: slots.length,
        renderedCanvases: canvases.length,
        slot0Dark,
      };
    });
    assert.equal(scrollAudit.modeLabel, 'Scroll', `${spec.name}/${bookId}: expected Scroll mode active`);
    assert.ok(scrollAudit.renderedCanvases >= 1, `${spec.name}/${bookId}: Scroll mode rendered 0 PDF canvases`);
    assert.ok(scrollAudit.slot0Dark > 100, `${spec.name}/${bookId}: Scroll mode slot 0 appears blank (dark=${scrollAudit.slot0Dark})`);

    // Toggle back to Paginated cleanly
    await page.click('#mode-btn');
    await page.waitForFunction(() => document.getElementById('mode-btn')?.textContent?.trim() === 'Paginated', null, { timeout: 10000 });

    assert.equal(errors.length, 0, `${spec.name}/${bookId}: pageErrors=${errors.join('; ')}`);
    return {
      engine: spec.name,
      bookId,
      boxGeom,
      pagePng,
      baseStats,
      alphaStats,
      scrollAudit,
    };
  } finally {
    await context.close();
  }
}

async function main() {
  const books = pickTestBooks();
  const pw = await import('playwright');
  const server = createGatewayServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const specs = [
    { name: 'Chromium', engine: 'chromium' },
    { name: 'Firefox', engine: 'firefox' },
    { name: 'WebKit', engine: 'webkit' },
  ];
  const only = (process.env.ONLY_ENGINE || '').toLowerCase();
  const activeSpecs = only ? specs.filter((s) => s.engine === only) : specs;
  const maxAllowedDiffPct = Number(process.env.MAX_DIFF_PCT || 8.0);
  const maxMeanAbsDelta = Number(process.env.MAX_MEAN_DELTA || 6.0);

  console.log(`\n=== Mode 2 REAL Visual, Overlay & Scroll Parity (${books.length} books × ${activeSpecs.length} engines) ===`);
  console.log(`Books: ${books.join(', ')}`);

  // Map<bookId, result[]>
  const resultsByBook = new Map(books.map((b) => [b, []]));
  const summaryRows = [];

  try {
    for (const spec of activeSpecs) {
      const browser = await pw[spec.engine].launch({ headless: true, timeout: 45000 });
      try {
        for (const bookId of books) {
          const r = await captureBookOnEngine(browser, spec, baseUrl, bookId);
          resultsByBook.get(bookId).push(r);
          console.log(
            `  [${spec.name}] ${bookId}: page=${r.boxGeom.pageW}x${r.boxGeom.pageH} baseDark=${r.baseStats.darkRatio} alphaDark=${r.alphaStats.darkRatio} scroll=${r.scrollAudit.renderedCanvases}/${r.scrollAudit.slotCount} (slot0Dark=${r.scrollAudit.slot0Dark})`,
          );
        }
      } finally {
        await browser.close();
      }
    }

    let failed = false;
    const cmpBrowser = activeSpecs.length >= 2 ? await pw.chromium.launch({ headless: true }) : null;
    try {
      const cmpPage = cmpBrowser ? await cmpBrowser.newPage() : null;

      for (const bookId of books) {
        const list = resultsByBook.get(bookId);
        const ref = list[0];
        const row = {
          bookId,
          dims: `${ref.boxGeom.pageW}x${ref.boxGeom.pageH}`,
          engines: {},
        };
        for (const r of list) {
          const entry = {
            page: `${r.boxGeom.pageW}x${r.boxGeom.pageH}`,
            pdfVisible: r.boxGeom.pdfVisible,
            baseDark: r.baseStats.darkRatio,
            alphaDark: r.alphaStats.darkRatio,
            scrollCanvases: r.scrollAudit.renderedCanvases,
            slotCount: r.scrollAudit.slotCount,
            slot0Dark: r.scrollAudit.slot0Dark,
            diffPctVsRef: 0,
            maxDeltaVsRef: 0,
            geomOk: true,
            pass: true,
          };
          if (cmpPage && r !== ref) {
            const geomOk =
              Math.abs(r.boxGeom.pageW - ref.boxGeom.pageW) <= 1 &&
              Math.abs(r.boxGeom.pageH - ref.boxGeom.pageH) <= 1 &&
              (!r.boxGeom.hlLayer || !ref.boxGeom.hlLayer || (
                Math.abs(r.boxGeom.hlLayer.w - ref.boxGeom.hlLayer.w) <= 1 &&
                Math.abs(r.boxGeom.hlLayer.h - ref.boxGeom.hlLayer.h) <= 1
              ));
            entry.geomOk = geomOk;
            const diff = await comparePngsInBrowser(cmpPage, ref.pagePng, r.pagePng, 12);
            entry.diffPctVsRef = diff.diffPct;
            entry.meanAbsDeltaVsRef = diff.meanAbsDelta ?? 0;
            entry.maxDeltaVsRef = diff.maxDelta;
            if (!geomOk || !diff.dimMatch || diff.diffPct > maxAllowedDiffPct || (diff.meanAbsDelta ?? 0) > maxMeanAbsDelta) {
              entry.pass = false;
              failed = true;
              const msg = `[FAIL] ${bookId} ${ref.engine} vs ${r.engine}: geomOk=${geomOk} dimMatch=${diff.dimMatch} diffPct=${diff.diffPct}% (max=${maxAllowedDiffPct}%) meanDelta=${diff.meanAbsDelta} (max=${maxMeanAbsDelta}) maxDelta=${diff.maxDelta}`;
              console.error(`  ${msg}`);
              if (process.env.GITHUB_ACTIONS === 'true') {
                console.log(`::error::${msg}`);
              }
            }
          }
          row.engines[r.engine] = entry;
        }
        summaryRows.push(row);
      }
    } finally {
      if (cmpBrowser) await cmpBrowser.close();
    }

    console.log('\n=== SUMMARY (JSON) ===');
    console.log(JSON.stringify({ maxAllowedDiffPct, books: summaryRows }, null, 2));
    if (process.env.GITHUB_ACTIONS === 'true') {
      for (const row of summaryRows) {
        const parts = Object.entries(row.engines).map(([eng, e]) =>
          `${eng}:${e.page} d=${e.diffPctVsRef}% m=${e.meanAbsDeltaVsRef ?? 0} g=${e.geomOk ? 'ok' : 'FAIL'}`,
        );
        console.log(`::notice::${row.bookId} (${parts.join(' | ')})`);
      }
    }
    assert.equal(failed, false, 'One or more book/browser combinations exceeded real visual or geometry parity tolerance');
    console.log('\nALL REAL VISUAL, OVERLAY & SCROLL PARITY CHECKS PASSED!');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

main().catch((err) => {
  console.error('\n[VISUAL PARITY FAILED]', err);
  if (process.env.GITHUB_ACTIONS === 'true') {
    const line = String(err?.message || err).replace(/\r?\n/g, ' | ').slice(0, 800);
    console.log(`::error::VISUAL_PARITY_FAILED: ${line}`);
  }
  process.exit(1);
});
