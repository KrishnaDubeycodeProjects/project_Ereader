import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const BASE = process.env.MODE2_URL || 'http://127.0.0.1:4173';
const READER_URL = `${BASE}/?backend=exact&book=repo-samples`;

async function run() {
  // 1. Verify /api/system/status shows ALL engines online on ONE origin
  const stResp = await fetch(`${BASE}/api/system/status`);
  assert.equal(stResp.status, 200, 'Expected 200 from /api/system/status');
  const st = await stResp.json();
  assert.equal(st.system, 'unified-ereader-v1');
  assert.equal(st.engines.mode2Pdf.online, true);
  assert.equal(st.engines.openKfxSvg.online, true, 'Expected Open-KFX Rust gateway online behind /api/kfx proxy');
  assert.equal(st.engines.parleyReflow.online, true);
  assert.equal(st.engines.planDDom.online, true);
  assert.equal(st.engines.epubCoreWasm.online, true);
  assert(st.engines.openKfxSvg.books.includes('repo-samples'), 'Expected repo-samples in Open-KFX');

  // 2. Verify /api/kfx blocks private/* even through proxy
  const privResp = await fetch(`${BASE}/api/kfx/api/books/repo-samples/private/book.ir.rkyv`);
  assert.equal(privResp.status, 404, 'Proxy MUST block private/* with 404');

  // 3. Verify same-origin UI seamlessly switches PDF -> KFX SVG -> Parley Reflow -> Drawing parity on KFX SVG
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  await page.goto(READER_URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('.exact-engine-select', { timeout: 15000 });
  await page.waitForTimeout(800);

  // Switch to KFX Protected SVG
  await page.selectOption('.exact-engine-select', 'kfx-svg');
  await page.waitForFunction(() => {
    const layer = document.querySelector('.exact-kfx-svg-layer');
    return layer && getComputedStyle(layer).display === 'block' && Boolean(layer.querySelector('svg defs, svg path, svg use'));
  }, { timeout: 15000 });

  const svgInfo = await page.evaluate(() => {
    const svg = document.querySelector('.exact-kfx-svg-layer svg');
    return {
      hasSvg: Boolean(svg),
      textEls: svg ? svg.querySelectorAll('text').length : -1,
      defsCount: svg ? svg.querySelectorAll('defs > *').length : 0,
      useCount: svg ? svg.querySelectorAll('use').length : 0,
      pdfHidden: getComputedStyle(document.querySelector('.exact-pdf-canvas')).display === 'none',
    };
  });
  assert.equal(svgInfo.hasSvg, true);
  assert.equal(svgInfo.textEls, 0, 'Protected KFX SVG must contain 0 <text> elements');
  assert(svgInfo.defsCount > 0 && svgInfo.useCount > 0, 'Expected <defs>/<use> glyph architecture');
  assert.equal(svgInfo.pdfHidden, true);

  // Draw freehand stroke DIRECTLY on top of Open-KFX Protected SVG & assert exact commit parity!
  await page.getByRole('button', { name: 'Pen', exact: true }).click();
  await page.waitForTimeout(80);
  const box = await page.locator('.exact-page-box').first().boundingBox();
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.35);
  await page.mouse.down();
  for (let i = 1; i <= 18; i++) {
    const t = i / 18;
    await page.mouse.move(box.x + box.width * (0.25 + 0.4 * t), box.y + box.height * (0.35 + 0.1 * Math.sin(t * Math.PI * 2)));
  }
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const penBefore = await page.evaluate(() => {
    const ps = document.querySelectorAll('.exact-ink-layer path');
    return ps.length ? ps[ps.length - 1].getAttribute('d') : '';
  });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const penAfter = await page.evaluate(() => {
    const ps = document.querySelectorAll('.exact-ink-layer path');
    return ps.length ? ps[ps.length - 1].getAttribute('d') : '';
  });
  assert(penBefore.length > 50, 'Expected live stroke path over KFX SVG');
  assert.equal(penAfter, penBefore, 'Pen stroke over KFX SVG MUST remain identical after pointerup');

  // Switch to Parley + HarfRust Reflow mode and verify live A+ re-break!
  await page.selectOption('.exact-engine-select', 'reflow');
  await page.waitForFunction(() => {
    const rf = document.querySelector('.exact-reflow-overlay');
    return rf && rf.classList.contains('open') && rf.querySelectorAll('.exact-reflow-line').length > 0;
  }, { timeout: 15000 });
  const lines18 = await page.locator('.exact-reflow-line').count();
  for (let i = 0; i < 4; i++) {
    await page.getByRole('button', { name: 'A+', exact: true }).click();
    await page.waitForTimeout(120);
  }
  await page.waitForFunction((prev) => document.querySelectorAll('.exact-reflow-line').length > prev, lines18, { timeout: 10000 });
  const lines26 = await page.locator('.exact-reflow-line').count();

  // Open unified System Status modal via Tools -> System
  await page.getByRole('button', { name: /Tools/ }).click();
  await page.waitForTimeout(80);
  await page.getByRole('button', { name: 'System', exact: true }).click();
  await page.waitForSelector('.exact-sys-grid', { timeout: 5000 });
  const statusRows = await page.locator('.exact-sys-row').count();
  assert.equal(statusRows, 6, 'Expected all 6 unified engine rows in System Status');

  // Return cleanly to Exact PDF
  await page.selectOption('.exact-engine-select', 'pdf');
  await page.waitForTimeout(500);

  // Clean up test stroke from server
  await page.evaluate(async () => {
    const r = await fetch('/api/books/repo-samples/annotations');
    const j = await r.json();
    const list = Array.isArray(j) ? j : (j.annotations || []);
    for (const a of list) {
      if (a.kind === 'ink' && !a.deleted) {
        await fetch(`/api/books/repo-samples/annotations/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
      }
    }
  });

  await browser.close();
  console.log(JSON.stringify({
    status: 'PASS',
    systemStatusEngines: Object.keys(st.engines),
    kfxBooks: st.engines.openKfxSvg.books.length,
    svgInfo,
    penParityOverKfxSvg: penBefore === penAfter,
    reflowLinesAt18px: lines18,
    reflowLinesAt26px: lines26,
    statusModalRows: statusRows,
    consoleErrors,
  }, null, 2));
  assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join('; ')}`);
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
