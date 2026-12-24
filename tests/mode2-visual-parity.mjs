import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGatewayServer } from '../mode2-poc/gateway/server.mjs';

/**
 * Real Client-Side Visual & Overlay Parity Suite (ISS-02 + ISS-01).
 *
 * Unlike tests/mode2-verify.mjs (which verifies identical SERVER ARTIFACT BYTES),
 * this suite captures ACTUAL displayed page screenshots and measures live DOM
 * bounding boxes across Chromium, Firefox, and WebKit at locked viewport & DPR.
 * It also verifies that Safari 26's alpha highlight fallback (`data-blend-fallback="alpha"`)
 * keeps text beneath highlights legible (never opaque).
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ARTIFACTS_DIR = path.join(ROOT_DIR, 'mode2-poc', 'artifacts');

function pickTestBook() {
  if (process.env.BOOK_ID) return process.env.BOOK_ID;
  const preferred = ['repo-samples', 'complex-workbook', 'idpf-moby-dick'];
  for (const id of preferred) {
    if (fs.existsSync(path.join(ARTIFACTS_DIR, id, 'book-manifest.json'))) return id;
  }
  const any = fs.readdirSync(ARTIFACTS_DIR).find((n) => fs.existsSync(path.join(ARTIFACTS_DIR, n, 'book-manifest.json')));
  assert.ok(any, 'No rendered Mode 2 book found in mode2-poc/artifacts/');
  return any;
}

async function decodePngBuffer(page, pngBuf) {
  const b64 = pngBuf.toString('base64');
  return page.evaluate(async (src) => {
    const img = new Image();
    img.src = `data:image/png;base64,${src}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, img.width, img.height).data;
    // Sample stats without transferring megabytes back to Node
    let darkPixels = 0;
    let totalLum = 0;
    const count = img.width * img.height;
    for (let i = 0; i < data.length; i += 4) {
      const lum = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      totalLum += lum;
      if (lum < 120) darkPixels++;
    }
    return {
      width: img.width,
      height: img.height,
      meanLum: +(totalLum / Math.max(1, count)).toFixed(2),
      darkRatio: +(darkPixels / Math.max(1, count)).toFixed(5),
    };
  }, b64);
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
    const total = a.w * a.h;
    for (let i = 0; i < a.data.length; i += 4) {
      const d = Math.max(
        Math.abs(a.data[i] - b.data[i]),
        Math.abs(a.data[i + 1] - b.data[i + 1]),
        Math.abs(a.data[i + 2] - b.data[i + 2]),
      );
      if (d > maxDelta) maxDelta = d;
      if (d > tol) diffPx++;
    }
    return {
      dimMatch: true,
      aDims: `${a.w}x${a.h}`,
      bDims: `${b.w}x${b.h}`,
      diffPct: +((diffPx / Math.max(1, total)) * 100).toFixed(3),
      maxDelta,
    };
  }, { aB64, bB64, tol });
}

async function captureEngine(pw, spec, baseUrl, bookId) {
  const browser = await pw[spec.engine].launch({ headless: true, timeout: 45000 });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(`${baseUrl}/host.html?backend=exact&book=${encodeURIComponent(bookId)}&view=pdf`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(() => {
      const c = document.querySelector('.exact-pdf-canvas');
      if (c && c.style.display !== 'none' && c.width > 0 && c.height > 0) {
        try {
          const ctx = c.getContext('2d');
          const d = ctx.getImageData(0, 0, c.width, c.height).data;
          let dark = 0;
          for (let i = 0; i < d.length; i += 16) {
            if (d[i] < 150 && d[i + 1] < 150 && d[i + 2] < 150) dark++;
          }
          if (dark > 200) return true;
        } catch {}
      }
      return false;
    }, { timeout: 30000 });
    await page.waitForTimeout(900);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    // Measure live box geometry (relative to .exact-page-box)
    const boxGeom = await page.evaluate(() => {
      const pb = document.querySelector('.exact-page-box');
      const r = pb.getBoundingClientRect();
      const rel = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { x: +(b.x - r.x).toFixed(1), y: +(b.y - r.y).toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) };
      };
      return {
        pageW: +r.width.toFixed(1),
        pageH: +r.height.toFixed(1),
        hlLayer: rel('.exact-hl-layer'),
        selLayer: rel('.exact-sel-layer'),
        inkLayer: rel('.exact-ink-layer'),
        formLayer: rel('.exact-form-layer'),
        wm: rel('.exact-watermark'),
        pdfVisible: document.querySelector('.exact-pdf-canvas')?.style.display !== 'none',
        hlBlend: getComputedStyle(document.querySelector('.exact-hl-layer')).mixBlendMode,
      };
    });

    let pagePng = await page.locator('.exact-page-box').screenshot();
    let baseStats = await decodePngBuffer(page, pagePng);
    // Guard against compositor lag where canvas.getImageData() is populated before the first GPU swap
    for (let attempt = 0; attempt < 4 && baseStats.darkRatio < 0.002; attempt++) {
      await page.waitForTimeout(400);
      pagePng = await page.locator('.exact-page-box').screenshot();
      baseStats = await decodePngBuffer(page, pagePng);
    }
    assert.ok(baseStats.darkRatio >= 0.002, `${spec.name}: baseline screenshot has no text pixels (darkRatio=${baseStats.darkRatio})`);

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
    assert.equal(fallbackBlend, 'normal', `${spec.name}: data-blend-fallback="alpha" must disable mix-blend-mode`);
    const alphaShot = await page.locator('.exact-page-box').screenshot();
    const alphaStats = await decodePngBuffer(page, alphaShot);
    console.log(`    [${spec.name} stats] base={lum:${baseStats.meanLum}, dark:${baseStats.darkRatio}} alpha={lum:${alphaStats.meanLum}, dark:${alphaStats.darkRatio}}`);
    assert.ok(alphaStats.darkRatio >= baseStats.darkRatio * 0.4 && alphaStats.darkRatio > 0.0005, `${spec.name}: text pixels washed out under alpha highlight (base=${baseStats.darkRatio}, alpha=${alphaStats.darkRatio})`);

    // Clean synthetic highlight
    await page.evaluate(() => {
      document.querySelector('.exact-hl-layer').innerHTML = '';
      delete document.querySelector('.exact-shell').dataset.blendFallback;
    });

    assert.equal(errors.length, 0, `${spec.name}: pageErrors=${errors.join('; ')}`);
    return { name: spec.name, boxGeom, pagePng, alphaStats };
  } finally {
    await browser.close();
  }
}

async function main() {
  const bookId = pickTestBook();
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

  console.log(`\n=== Mode 2 REAL Visual & Overlay Parity (${bookId}) ===`);
  const results = [];
  try {
    for (const spec of activeSpecs) {
      const r = await captureEngine(pw, spec, baseUrl, bookId);
      results.push(r);
      console.log(`  [${spec.name}] page=${r.boxGeom.pageW}x${r.boxGeom.pageH} pdf=${r.boxGeom.pdfVisible} alphaDarkRatio=${r.alphaStats.darkRatio}`);
    }

    if (results.length >= 2) {
      const cmpBrowser = await pw.chromium.launch({ headless: true });
      let failed = false;
      try {
        const cmpPage = await cmpBrowser.newPage();
        const ref = results[0];
        const maxAllowedDiffPct = Number(process.env.MAX_DIFF_PCT || 5.5);
        for (const r of results.slice(1)) {
          assert.ok(Math.abs(r.boxGeom.pageW - ref.boxGeom.pageW) <= 1, `${r.name} pageW drift: ${r.boxGeom.pageW} vs ${ref.boxGeom.pageW}`);
          assert.ok(Math.abs(r.boxGeom.pageH - ref.boxGeom.pageH) <= 1, `${r.name} pageH drift: ${r.boxGeom.pageH} vs ${ref.boxGeom.pageH}`);
          const diff = await comparePngsInBrowser(cmpPage, ref.pagePng, r.pagePng, 12);
          console.log(`  [DIFF ${ref.name} vs ${r.name}] dims=${diff.aDims}/${diff.bDims} diffPx(>12/ch)=${diff.diffPct}% maxDelta=${diff.maxDelta}`);
          assert.equal(diff.dimMatch, true, `Rendered screenshot dimension mismatch: ${diff.aDims} vs ${diff.bDims}`);
          // Real PDF.js 2D canvas screenshots differ slightly across Skia / Cairo / CoreGraphics AA;
          // enforce strict geometry parity (<=1 px) plus bounded rasterization tolerance.
          if (diff.diffPct > maxAllowedDiffPct) {
            console.error(`  [FAIL] ${r.name} exceeded MAX_DIFF_PCT=${maxAllowedDiffPct}%`);
            failed = true;
          }
        }
      } finally {
        await cmpBrowser.close();
      }
      assert.equal(failed, false, 'One or more browsers exceeded real visual diff tolerance');
    }
    console.log('\nALL REAL VISUAL & OVERLAY PARITY CHECKS PASSED!');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

main().catch((err) => {
  console.error('\n[VISUAL PARITY FAILED]', err);
  process.exit(1);
});
