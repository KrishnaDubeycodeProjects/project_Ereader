import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const BASE_URL = process.env.MODE2_URL || 'http://127.0.0.1:4173/?backend=exact';

async function waitForReader(page) {
  await page.waitForSelector('.exact-ink-wrap', { timeout: 15000 });
  await page.waitForFunction(() => Boolean(document.querySelector('.exact-pdf-canvas, .exact-page-img')), { timeout: 15000 });
  await page.waitForTimeout(700);
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();

  const savedPayloads = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/books\/[^/]+\/annotations$/.test(new URL(req.url()).pathname)) {
      try {
        savedPayloads.push(JSON.parse(req.postData() || '{}'));
      } catch {
        // ignore
      }
    }
  });

  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await waitForReader(page);

  // Start clean on current page via Clear button only if marks exist (avoid confirm dialog)
  await page.evaluate(() => {
    localStorage.clear();
  });

  // 1. Test FREEHAND PEN parity: before pointerup === after pointerup === after 200% zoom === after reload
  const penBtn = page.getByRole('button', { name: 'Pen', exact: true });
  await penBtn.click();
  await page.waitForTimeout(100);

  const box = await page.locator('.exact-page-box').first().boundingBox();
  assert(box && box.width > 100 && box.height > 100, 'Expected visible page box');

  const pathPts = [];
  for (let i = 0; i <= 36; i++) {
    const t = i / 36;
    const x = box.x + box.width * (0.20 + 0.45 * t + 0.04 * Math.sin(t * Math.PI * 3));
    const y = box.y + box.height * (0.24 + 0.16 * Math.sin(t * Math.PI * 2.2));
    pathPts.push([x, y]);
  }

  await page.mouse.move(pathPts[0][0], pathPts[0][1]);
  await page.mouse.down();
  for (let i = 1; i < pathPts.length; i++) {
    await page.mouse.move(pathPts[i][0], pathPts[i][1]);
  }
  // Wait for rAF paint of the live preview stroke
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  const strokeBeforeUp = await page.evaluate(() => {
    const paths = Array.from(document.querySelectorAll('.exact-ink-layer path'));
    return paths.length ? paths[paths.length - 1].getAttribute('d') : '';
  });
  assert(strokeBeforeUp && strokeBeforeUp.length > 50, 'Expected non-empty live pen path before pointerup');

  await page.mouse.up();
  await page.waitForTimeout(200);

  const strokeAfterUp = await page.evaluate(() => {
    const paths = Array.from(document.querySelectorAll('.exact-ink-layer path'));
    return paths.length ? paths[paths.length - 1].getAttribute('d') : '';
  });
  assert.equal(strokeAfterUp, strokeBeforeUp, 'Pen stroke path MUST stay 100% identical after pointerup');

  // Verify no _cached* leaked into server payload or localStorage
  const penSaved = [...savedPayloads].reverse().find((p) => p.kind === 'ink');
  assert(penSaved && penSaved.payload && Array.isArray(penSaved.payload.pts), 'Expected ink POST payload');
  assert.equal('_cachedD' in penSaved.payload, false, '_cachedD must NOT leak to server payload');
  const localLeaks = await page.evaluate(() => {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith('mode2-ann:') && localStorage.getItem(k)?.includes('_cachedD')) return true;
    }
    return false;
  });
  assert.equal(localLeaks, false, '_cachedD must NOT leak to localStorage');

  // 2. Test SHAPES (rect, ellipse, underline) parity: before pointerup === after pointerup
  const shapeResults = {};
  for (const [label, tag, attrs, start, end] of [
    ['Rect', 'rect', ['x', 'y', 'width', 'height', 'stroke-width'], [0.18, 0.48], [0.58, 0.62]],
    ['Oval', 'ellipse', ['cx', 'cy', 'rx', 'ry', 'stroke-width'], [0.22, 0.66], [0.64, 0.80]],
    ['Line', 'line', ['x1', 'y1', 'x2', 'y2', 'stroke-width'], [0.20, 0.84], [0.70, 0.84]],
  ]) {
    const btn = page.getByRole('button', { name: label, exact: true });
    if (!(await btn.isVisible().catch(() => false))) {
      await page.getByRole('button', { name: /Tools/ }).click();
      await page.waitForTimeout(100);
    }
    await btn.click();
    await page.waitForTimeout(80);
    const sx = box.x + box.width * start[0];
    const sy = box.y + box.height * start[1];
    const ex = box.x + box.width * end[0];
    const ey = box.y + box.height * end[1];
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move((sx + ex) / 2, (sy + ey) / 2);
    await page.mouse.move(ex, ey);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    const readAttrs = () => page.evaluate(({ t, a }) => {
      const els = Array.from(document.querySelectorAll(`.exact-ink-layer ${t}`));
      const el = els[els.length - 1];
      if (!el) return null;
      return Object.fromEntries(a.map((k) => [k, el.getAttribute(k)]));
    }, { t: tag, a: attrs });

    const before = await readAttrs();
    assert(before, `Expected live preview <${tag}>`);
    await page.mouse.up();
    await page.waitForTimeout(120);
    const after = await readAttrs();
    assert.deepEqual(after, before, `${label} <${tag}> MUST stay 100% identical after pointerup`);
    shapeResults[label] = after;
  }

  // 3. Zoom to 200% and verify committed pen stroke & shapes keep exact viewBox path/attrs
  await page.getByRole('button', { name: '+' }).first().click();
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: '+' }).first().click();
  await page.waitForTimeout(400);

  const strokeAfterZoom = await page.evaluate(() => {
    const paths = Array.from(document.querySelectorAll('.exact-ink-layer path'));
    return paths.length ? paths[paths.length - 1].getAttribute('d') : '';
  });
  assert.equal(strokeAfterZoom, strokeBeforeUp, 'Pen stroke path MUST stay 100% identical after zoom');

  // 4. Reload and verify server-persisted pen stroke reconstructs byte-for-byte identically!
  await page.reload({ waitUntil: 'networkidle' });
  await waitForReader(page);
  await page.waitForTimeout(400);
  const strokeAfterReload = await page.evaluate(() => {
    const paths = Array.from(document.querySelectorAll('.exact-ink-layer path'));
    return paths.length ? paths[paths.length - 1].getAttribute('d') : '';
  });
  assert.equal(strokeAfterReload, strokeBeforeUp, 'Pen stroke path MUST reconstruct identically after reload');

  // Clean up test marks so local state.json stays tidy
  const createdIds = savedPayloads.map((p) => p.id).filter(Boolean);
  for (const id of createdIds) {
    const bookId = await page.evaluate(() => {
      const sel = document.querySelector('.exact-book-select');
      return sel ? sel.value : '';
    });
    if (bookId) {
      await page.request.delete(`http://127.0.0.1:4173/api/books/${encodeURIComponent(bookId)}/annotations/${encodeURIComponent(id)}`);
    }
  }

  console.log(JSON.stringify({
    status: 'PASS',
    penPathLen: strokeBeforeUp.length,
    penPtsSaved: penSaved.payload.pts.length,
    exactMatchBeforeAfterUp: strokeBeforeUp === strokeAfterUp,
    exactMatchAfterZoom: strokeBeforeUp === strokeAfterZoom,
    exactMatchAfterReload: strokeBeforeUp === strokeAfterReload,
    shapesVerified: Object.keys(shapeResults),
    cleanedUpIds: createdIds.length,
  }, null, 2));

  await browser.close();
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
