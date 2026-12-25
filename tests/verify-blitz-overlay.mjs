import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const BASE = process.env.MODE2_URL || 'http://127.0.0.1:4173';
const READER_URL = `${BASE}/?backend=exact&book=repo-samples`;

async function run() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  await page.goto(READER_URL, { waitUntil: 'networkidle' });
  await page.waitForSelector('.exact-engine-select', { timeout: 15000 });
  await page.waitForTimeout(500);

  // Switch straight into Blitz WASM + OverlayHost mode!
  await page.selectOption('.exact-engine-select', 'blitz');
  await page.waitForFunction(() => {
    const c = document.getElementById('blitz-overlay-canvas');
    const sr = document.querySelectorAll('.oh-sr-layer h1, .oh-sr-layer h2, .oh-sr-layer p');
    return c && c.width > 100 && sr.length >= 2;
  }, { timeout: 25000 });
  await page.waitForTimeout(400);

  const initStats = await page.evaluate(() => ({
    canvasW: document.getElementById('blitz-overlay-canvas')?.width || 0,
    canvasH: document.getElementById('blitz-overlay-canvas')?.height || 0,
    srHeadings: document.querySelectorAll('.oh-sr-layer h1, .oh-sr-layer h2').length,
    srParas: document.querySelectorAll('.oh-sr-layer p').length,
    linkHits: document.querySelectorAll('.oh-link-hit').length,
    formControls: document.querySelectorAll('.oh-form-control').length,
  }));
  assert(initStats.canvasW > 200, 'Expected rendered Blitz canvas');
  assert(initStats.srHeadings >= 1, 'Expected structured semantic heading in SR layer');
  assert(initStats.linkHits >= 1, 'Expected tight clickable hyperlink exported from Parley');

  // 1. Test flat text selection over Blitz canvas
  const box = await page.locator('.oh-page-box').boundingBox();
  assert(box && box.width > 100, 'Expected OverlayHost pageBox');
  await page.mouse.move(box.x + 60, box.y + 115);
  await page.mouse.down();
  await page.mouse.move(box.x + 280, box.y + 115);
  await page.mouse.up();
  await page.waitForTimeout(150);
  const selRects = await page.locator('.oh-sel-rect').count();
  assert(selRects >= 1, 'Expected flat selection rect over Blitz WASM');

  // 2. Test commit-parity pen drawing using the EXISTING main header Pen button!
  await page.locator('.exact-topbar button[data-tool="pen"]').click();
  await page.waitForTimeout(80);
  await page.mouse.move(box.x + 120, box.y + 240);
  await page.mouse.down();
  for (let i = 1; i <= 14; i++) {
    const t = i / 14;
    await page.mouse.move(box.x + 120 + t * 200, box.y + 240 + Math.sin(t * Math.PI * 2) * 30);
  }
  const dBefore = await page.evaluate(() => {
    const p = document.querySelectorAll('.oh-ink-svg path');
    return p.length ? p[p.length - 1].getAttribute('d') : '';
  });
  await page.mouse.up();
  await page.waitForTimeout(120);
  const dAfter = await page.evaluate(() => {
    const p = document.querySelectorAll('.oh-ink-svg path');
    return p.length ? p[p.length - 1].getAttribute('d') : '';
  });
  assert(dBefore.length > 40, 'Expected live pen path over Blitz');
  assert.equal(dAfter, dBefore, 'Pen stroke over Blitz MUST remain 100% identical after pointerup');

  // 3. Test Search highlight using the EXISTING main header Search button!
  await page.locator('.exact-topbar button', { hasText: /^Search$/ }).click();
  await page.locator('.exact-search-bar input[type="search"]').fill('Stylo');
  await page.waitForTimeout(350);
  const searchHits = await page.locator('.oh-search-rect').count();
  assert(searchHits >= 1, 'Expected search highlight rect for "Stylo"');

  // 4. Test Live Reflow (A+) + SourceAnchor recovery!
  const beforeFont = await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('.exact-blitz-overlay button')).find((b) => b.textContent === 'A+');
    const txt = document.querySelector('.exact-blitz-overlay')?.textContent || '';
    return { hasBtn: Boolean(btn), match: txt.match(/(\d+)\/(\d+)/)?.[0] || '' };
  });
  assert.equal(beforeFont.hasBtn, true);
  await page.locator('.exact-blitz-overlay button', { hasText: 'A+' }).click();
  await page.waitForTimeout(200);
  await page.locator('.exact-blitz-overlay button', { hasText: 'A+' }).click();
  await page.waitForTimeout(300);
  const afterReflow = await page.evaluate(() => {
    const divs = Array.from(document.querySelectorAll('.exact-blitz-overlay div')).map((d) => d.textContent || '');
    return divs.find((t) => t.includes('Anchor recovered')) || '';
  });
  assert(afterReflow.includes('Anchor recovered'), 'Expected SourceAnchor recovery after A+ reflow');

  // 5. Screenshot for visual verification
  await page.screenshot({ path: 'c:/Users/Krishana dubey/.gemini/antigravity/brain/e6dd4e9c-aaa5-40a9-9d22-03ef18d417e9/blitz-overlay-live.png' });

  await browser.close();
  console.log(JSON.stringify({
    status: 'PASS',
    initStats,
    selRects,
    penParityOverBlitz: dBefore === dAfter,
    searchHits,
    reflowStatus: afterReflow.trim(),
    consoleErrors,
  }, null, 2));
  assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join('; ')}`);
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
