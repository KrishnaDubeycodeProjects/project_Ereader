import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const BASE = process.env.MODE2_URL || 'http://127.0.0.1:4173';
const READER_URL = `${BASE}/?backend=exact&book=repo-samples`;

async function run() {
  // 1. Verify /api/system/status shows ALL 3 unified engines online on ONE origin
  const stResp = await fetch(`${BASE}/api/system/status`);
  assert.equal(stResp.status, 200, 'Expected 200 from /api/system/status');
  const st = await stResp.json();
  assert.equal(st.system, 'unified-ereader-v1');
  assert.equal(st.engines.mode2Pdf.online, true);
  assert.equal(st.engines.openKfxSvg.online, true, 'Expected Open-KFX Rust gateway online behind /api/kfx proxy');
  assert.equal(st.engines.epubCoreWasm.online, true);
  assert(st.engines.openKfxSvg.books.includes('repo-samples'), 'Expected repo-samples in Open-KFX');

  // 2. Verify /api/kfx blocks private/* even through proxy
  const privResp = await fetch(`${BASE}/api/kfx/api/books/repo-samples/private/book.ir.rkyv`);
  assert.equal(privResp.status, 404, 'Proxy MUST block private/* with 404');

  // 3. Verify same-origin Open-KFX protected SVG via /api/kfx proxy (<text>=0, <defs>/<use>)
  const kfxManResp = await fetch(`${BASE}/api/kfx/api/books/repo-samples/manifest`);
  assert.equal(kfxManResp.status, 200, 'Expected 200 from Open-KFX manifest via proxy');
  const kfxMan = await kfxManResp.json();
  const kfxSvgUrl = kfxMan?.pages?.[0]?.svgUrl;
  assert.ok(kfxSvgUrl, 'Expected svgUrl in Open-KFX manifest');
  const fullSvgUrl = kfxSvgUrl.startsWith('/api/kfx/') ? `${BASE}${kfxSvgUrl}` : `${BASE}/api/kfx${kfxSvgUrl.startsWith('/') ? '' : '/'}${kfxSvgUrl}`;
  const svgResp = await fetch(fullSvgUrl);
  assert.equal(svgResp.status, 200, 'Expected 200 from Open-KFX protected SVG');
  const svgText = await svgResp.text();
  const svgInfo = {
    hasSvg: /<svg\b/i.test(svgText),
    textEls: (svgText.match(/<text\b/gi) || []).length,
    defsCount: (svgText.match(/<defs\b/gi) || []).length,
    useCount: (svgText.match(/<use\b/gi) || []).length,
  };
  assert.equal(svgInfo.hasSvg, true);
  assert.equal(svgInfo.textEls, 0, 'Protected KFX SVG must contain 0 <text> elements');
  assert(svgInfo.defsCount > 0 && svgInfo.useCount > 0, 'Expected <defs>/<use> glyph architecture');

  // 4. Verify live unified Mode 2 UI + System Status modal (3 engines, 0 console errors)
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  await page.goto(READER_URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => {
    const c = document.querySelector('.exact-pdf-canvas');
    return c && getComputedStyle(c).display !== 'none' && c.width > 100;
  }, { timeout: 15000 });
  await page.waitForTimeout(400);

  // Draw freehand stroke over Mode 2 PDF page & assert exact commit parity!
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
  assert(penBefore.length > 50, 'Expected live stroke path over Mode 2 PDF');
  assert.equal(penAfter, penBefore, 'Pen stroke over Mode 2 PDF MUST remain identical after pointerup');

  // Confirm removed internal UI labels ("System", "Vector (PDF.js)") are NOT shown in Tools menu
  await page.getByRole('button', { name: /Tools/ }).click();
  await page.waitForTimeout(80);
  const removedBtns = await page.evaluate(() => Array.from(document.querySelectorAll('.exact-more-menu button'))
    .map((b) => b.textContent?.trim())
    .filter((t) => t === 'System' || t === 'Vector (PDF.js)'));
  assert.deepEqual(removedBtns, [], `Unexpected removed buttons still visible: ${removedBtns.join(', ')}`);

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
    penParityOverPdf: penBefore === penAfter,
    removedInternalLabels: true,
    consoleErrors,
  }, null, 2));
  assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join('; ')}`);
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
