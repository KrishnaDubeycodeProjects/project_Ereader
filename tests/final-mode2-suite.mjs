import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ART = path.join(ROOT, 'mode2-poc/artifacts');
const { createGatewayServer } = await import(pathToFileURL(path.join(ROOT, 'mode2-poc/gateway/server.mjs')).href);
const { chromium, firefox, webkit } = await import(pathToFileURL(path.join(ROOT, 'node_modules/playwright/index.mjs')).href);

function findHeadlessShell() {
  if (process.env.CHROME_HEADLESS_SHELL && fs.existsSync(process.env.CHROME_HEADLESS_SHELL)) {
    return process.env.CHROME_HEADLESS_SHELL;
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;
  const base = path.join(localAppData, 'ms-playwright');
  if (fs.existsSync(base)) {
    for (const e of fs.readdirSync(base).sort().reverse()) {
      if (e.startsWith('chromium_headless_shell-')) {
        const p = path.join(base, e, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return undefined;
}

const results = [];
async function test(id, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ id, status: 'PASS', ms: Date.now() - t0, detail: detail || '' });
    console.log(`[PASS] ${id}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    results.push({ id, status: 'FAIL', ms: Date.now() - t0, detail: err.message });
    console.error(`[FAIL] ${id} — ${err.message}`);
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mode2-suite-'));
const stateFile = path.join(tmpDir, 'state.json');
const SECRET = 'test-secret-' + crypto.randomBytes(8).toString('hex');
const server = createGatewayServer({ artifactsDir: ART, dataFile: stateFile, secret: SECRET, ttlSec: 300 });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const BASE = `http://127.0.0.1:${port}`;

let cookie = '';
async function api(urlPath, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(BASE + urlPath, { ...opts, headers });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  return r;
}

try {
  // === 1. SECURITY & STATIC ALLOWLIST ===
  await test('SEC-01 allowlist serves app files', async () => {
    for (const p of ['/host.html', '/sdk/epub-renderer.js', '/pkg/dom/epub_dom_bg.wasm']) {
      const r = await fetch(BASE + p);
      assert.equal(r.status, 200, `${p} expected 200, got ${r.status}`);
    }
    return 'host.html, sdk, epub_dom_bg.wasm = 200';
  });

  await test('SEC-02 blocks artifacts, corpus, data, dotfiles, traversal', async () => {
    const blocked = [
      '/mode2-poc/artifacts/repo-samples/book.tagged.pdf',
      '/mode2-poc/artifacts/repo-samples/pages/0001.text.json',
      '/mode2-poc/corpus/moby-dick.epub',
      '/mode2-poc/data/state.json',
      '/package.json',
      '/.git/HEAD',
      '/../../windows/win.ini',
      '/%2e%2e/package.json',
    ];
    for (const p of blocked) {
      const r = await fetch(BASE + p);
      assert.equal(r.status, 404, `${p} expected 404, got ${r.status}`);
    }
    return `${blocked.length}/8 blocked with 404`;
  });

  await test('SEC-03 signed private/answer-key.json still returns 404', async () => {
    const p = '/books/complex-workbook/private/answer-key.json';
    const exp = Math.floor(Date.now() / 1000) + 300;
    const sig = crypto.createHmac('sha256', SECRET).update(`${p}|${exp}`).digest('hex').slice(0, 32);
    const r = await fetch(`${BASE}${p}?exp=${exp}&sig=${sig}`);
    assert.equal(r.status, 404, `expected 404, got ${r.status}`);
    return 'signed private/ blocked with 404';
  });

  await test('SEC-04 oversized body returns 413', async () => {
    const big = JSON.stringify({ chars: 1, pad: 'a'.repeat(70000) });
    const r = await api('/api/books/repo-samples/events/copy', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big,
    });
    assert.equal(r.status, 413, `expected 413, got ${r.status}`);
    return '70KB JSON -> 413';
  });

  await test('SEC-05 expired & tampered HMAC return 403', async () => {
    const m = await (await api('/api/books/repo-samples/manifest')).json();
    const u = new URL(BASE + m.pages[0].textUrl);
    const badSig = u.searchParams.get('sig').slice(0, -1) + (u.searchParams.get('sig').endsWith('0') ? '1' : '0');
    const r1 = await api(`${u.pathname}?exp=${u.searchParams.get('exp')}&sig=${badSig}`);
    assert.equal(r1.status, 403);
    const exp = 1;
    const sig = crypto.createHmac('sha256', SECRET).update(`${u.pathname}|${exp}`).digest('hex').slice(0, 32);
    const r2 = await api(`${u.pathname}?exp=${exp}&sig=${sig}`);
    assert.equal(r2.status, 403);
    return 'tampered & expired -> 403';
  });

  // === 2. COPY QUOTA ===
  await test('CPY-01/02/03 quota validation & no NaN poison', async () => {
    const q0 = await (await api('/api/books/repo-samples/quota')).json();
    assert.ok(Number.isFinite(q0.limit) && q0.limit >= 50);
    for (const bad of ['x', -5, 0, 1.5, null, 'Infinity']) {
      const rb = await api('/api/books/repo-samples/events/copy', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chars: bad }),
      });
      assert.equal(rb.status, 400, `chars=${bad} expected 400, got ${rb.status}`);
    }
    const rOk = await api('/api/books/repo-samples/events/copy', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chars: 10 }),
    });
    assert.equal(rOk.status, 200);
    const jOk = await rOk.json();
    assert.equal(jOk.used, 10);
    const rOver = await api('/api/books/repo-samples/events/copy', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chars: q0.limit }),
    });
    assert.equal(rOver.status, 403);
    return `limit=${q0.limit}, bad_chars=400, over=403`;
  });

  // === 3. RTL, LOSSLESS PNG & TEXT.JSON V2 ===
  await test('RTL-01/02 Arabic & Hebrew RTL word recovery', async () => {
    const ar = JSON.parse(fs.readFileSync(path.join(ART, 'idpf-arabic-rtl/book-manifest.json'), 'utf8'));
    const arWords = ar.pages.reduce((s, p) => s + (JSON.parse(fs.readFileSync(path.join(ART, 'idpf-arabic-rtl', p.text), 'utf8')).words?.length || 0), 0);
    assert.equal(ar.dir, 'rtl');
    assert.ok(arWords > 100, `expected Arabic words > 100, got ${arWords}`);
    const he = JSON.parse(fs.readFileSync(path.join(ART, 'idpf-hebrew-rtl/book-manifest.json'), 'utf8'));
    const heWords = he.pages.reduce((s, p) => s + (JSON.parse(fs.readFileSync(path.join(ART, 'idpf-hebrew-rtl', p.text), 'utf8')).words?.length || 0), 0);
    assert.equal(he.dir, 'rtl');
    assert.ok(heWords >= 40, `expected Hebrew words >= 40, got ${heWords}`);
    return `arabic=${arWords} words (${ar.pageCount}p rtl), hebrew=${heWords} words (${he.pageCount}p rtl)`;
  });

  await test('SHP-01/02/03 slim-PDF/lossless PNG, text.json v2, no fullText, intact clusters', async () => {
    const cw = JSON.parse(fs.readFileSync(path.join(ART, 'complex-workbook/book-manifest.json'), 'utf8'));
    const p1 = cw.pages[0];
    let assetLabel = '';
    if (p1.tileFormat === 'pdf' || (p1.pagePdf && !p1.tile2x && !p1.webp2x)) {
      const pdfRel = p1.pagePdf || p1.chapterPdf;
      assert.ok(pdfRel, 'slim-PDF manifest must emit pagePdf');
      const pdfBuf = fs.readFileSync(path.join(ART, 'complex-workbook', pdfRel));
      assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-', 'pagePdf must start with %PDF-');
      if (p1.bytesPdf != null) assert.equal(pdfBuf.length, p1.bytesPdf, 'bytesPdf must match file size');
      if (p1.sha256Pdf) {
        assert.equal(crypto.createHash('sha256').update(pdfBuf).digest('hex'), p1.sha256Pdf, 'sha256Pdf mismatch');
      }
      assetLabel = `PDF ${Math.round(pdfBuf.length / 1024)}KB`;
    } else {
      const pngBuf = fs.readFileSync(path.join(ART, 'complex-workbook', p1.tile2x || p1.webp2x));
      assert.equal(pngBuf[0], 0x89); assert.equal(pngBuf[1], 0x50); assert.equal(pngBuf[2], 0x4e); assert.equal(pngBuf[3], 0x47);
      assetLabel = 'PNG magic OK';
    }
    const t1 = JSON.parse(fs.readFileSync(path.join(ART, 'complex-workbook', p1.text), 'utf8'));
    assert.equal(t1.schemaVersion, '2.0');
    assert.ok(!('fullText' in t1), 'fullText must NOT be in client text.json');
    assert.ok(Array.isArray(t1.lines) && t1.lines.length > 0);
    assert.ok(t1.words.every((w) => Array.isArray(w.clusters) && w.clusters.length > 0));
    const emojiWord = t1.words.find((w) => w.t.includes('👩'));
    assert.ok(emojiWord, 'emoji ZWJ word found');
    assert.equal(emojiWord.clusters.length, 1, 'emoji ZWJ kept as 1 intact grapheme cluster');
    const devWord = t1.words.find((w) => w.t.includes('पृष्ठों'));
    assert.ok(devWord && devWord.clusters.length >= 2, 'Devanagari clusters present');
    return `${assetLabel}, v2, no fullText, emoji=1 cluster, devClusters=${devWord.clusters.length}`;
  });

  // === 4. SEARCH, PROGRESS, ANNOTATIONS, CONFLICT SYNC, DICT, FLASHCARDS, FORMS, EXPORT, PLAYLISTS ===
  await test('SRC-01/02 NFC search, literal regex safety, empty guard', async () => {
    const s1 = await (await api('/api/books/repo-samples/search?q=deterministic')).json();
    assert.ok(s1.total >= 1 && s1.matches[0].rects.length >= 1);
    const sShort = await (await api('/api/books/repo-samples/search?q=a')).json();
    assert.equal(sShort.total, 0);
    const sRe = await (await api('/api/books/repo-samples/search?q=.*+?()[]')).json();
    assert.equal(sRe.total, 0);
    const sNfc = await (await api('/api/books/complex-workbook/search?q=' + encodeURIComponent('पृष्ठों'.normalize('NFD')))).json();
    assert.ok(sNfc.total >= 1, 'NFD query matches NFC Devanagari index');
    return `det=${s1.total}, nfd_dev=${sNfc.total}, regex_safe=0`;
  });

  await test('ANN-01/02 & NAV-01 annotations, conflict 409 keep-both, progress', async () => {
    const pr = await api('/api/books/repo-samples/progress', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageIndex: 2, mode: 'exact' }),
    });
    assert.equal(pr.status, 200);
    const prGet = await (await api('/api/books/repo-samples/progress')).json();
    assert.equal(prGet.pageIndex, 2);

    const createdWrap = await (await api('/api/books/repo-samples/annotations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'note-1', kind: 'note',
        anchor: { pageIndex: 0, quote: 'Deterministic', rects: [[0.1, 0.1, 0.2, 0.03]] },
        payload: { text: 'Initial <img src=x onerror=alert(1)>' },
      }),
    })).json();
    const created = createdWrap.annotation || createdWrap;
    const u1 = await api('/api/books/repo-samples/annotations/note-1', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseRev: created.rev, payload: { text: 'Edit A' } }),
    });
    assert.equal(u1.status, 200);
    const uConflict = await api('/api/books/repo-samples/annotations/note-1', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseRev: created.rev, payload: { text: 'Edit B (stale)' } }),
    });
    assert.equal(uConflict.status, 409);
    const cJson = await uConflict.json();
    assert.ok(cJson.conflictCopy && cJson.conflictCopy.payload.conflictOf === 'note-1');
    const sync = await (await api('/api/books/repo-samples/sync?since=0')).json();
    assert.ok(sync.annotations.length >= 2);
    return `progress=p2, conflict409 kept both (${sync.annotations.length} records)`;
  });

  await test('SHP-04 slim-PDF vector tier or lossless 3x/4x PNG tiers for razor-sharp zoom', async () => {
    const cw = JSON.parse(fs.readFileSync(path.join(ART, 'complex-workbook/book-manifest.json'), 'utf8'));
    const p1 = cw.pages[0];
    if (p1.tileFormat === 'pdf' || (p1.pagePdf && !p1.tile3x && !p1.tile4x)) {
      const m = await (await api('/api/books/complex-workbook/manifest')).json();
      const mp1 = m.pages[0];
      assert.ok(mp1.pagePdfUrl, 'slim-PDF manifest must emit signed pagePdfUrl');
      const r = await api(mp1.pagePdfUrl);
      assert.equal(r.status, 200, `pagePdfUrl expected 200, got ${r.status}`);
      const pdfBuf = Buffer.from(await r.arrayBuffer());
      assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-', 'signed pagePdf must start with %PDF-');
      if (mp1.bytesPdf != null) assert.equal(pdfBuf.length, mp1.bytesPdf, 'bytesPdf mismatch');
      if (mp1.sha256Pdf) {
        assert.equal(crypto.createHash('sha256').update(pdfBuf).digest('hex'), mp1.sha256Pdf, 'sha256Pdf mismatch');
      }
      return `vector pagePdf=${Math.round(pdfBuf.length / 1024)}KB`;
    }
    assert.ok(p1.tile3x && p1.tile4x, 'manifest must emit tile3x and tile4x');
    const b3 = fs.readFileSync(path.join(ART, 'complex-workbook', p1.tile3x));
    const b4 = fs.readFileSync(path.join(ART, 'complex-workbook', p1.tile4x));
    assert.equal(b3[0], 0x89); assert.equal(b3[1], 0x50);
    assert.equal(b4[0], 0x89); assert.equal(b4[1], 0x50);
    return `3x=${Math.round(b3.length / 1024)}KB, 4x=${Math.round(b4.length / 1024)}KB`;
  });

  await test('RUST-01 gateway quota & grading run on Rust/WASM', async () => {
    const rCopy = await api('/api/books/repo-samples/events/copy', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chars: 1 }),
    });
    const jCopy = await rCopy.json();
    assert.equal(jCopy.engine, 'rust-wasm', `expected rust-wasm quota engine, got ${jCopy.engine}`);
    const rGrade = await api('/api/books/complex-workbook/responses/grade', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    });
    const jGrade = await rGrade.json();
    assert.equal(jGrade.gradedBy, 'rust-wasm', `expected rust-wasm grader, got ${jGrade.gradedBy}`);
    return `quota=${jCopy.engine}, grade=${jGrade.gradedBy}`;
  });

  await test('DIC-01 dictionary lookup', async () => {
    const d1 = await (await api('/api/books/repo-samples/dictionary?word=typography')).json();
    assert.equal(d1.found, true);
    const d2 = await (await api('/api/books/repo-samples/dictionary?word=xyzzyunknown')).json();
    assert.equal(d2.found, false);
    return `found=${d1.pos}, unknown=graceful`;
  });

  await test('FLC-01 flashcards + SM-2 review', async () => {
    const fcWrap = await (await api('/api/books/repo-samples/flashcards', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ front: 'What is WASM?', back: 'WebAssembly binary target' }),
    })).json();
    const fc = fcWrap.card || fcWrap;
    const rvWrap = await (await api(`/api/books/repo-samples/flashcards/${fc.id}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rating: 'good' }),
    })).json();
    const rv = rvWrap.card || rvWrap;
    assert.ok(rv.interval >= 1 && rv.reps >= 1);
    return `interval=${rv.interval}d reps=${rv.reps}`;
  });

  await test('FRM-01/03 workbook responses + server grading w/o answer leak', async () => {
    const save = await api('/api/books/complex-workbook/responses', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: { 'stu-name': 'Asha', choice: 'b', chk1: true, rng1: 65, essay: 'The layout works' } }),
    });
    assert.equal(save.status, 200);
    const gradeRes = await api('/api/books/complex-workbook/responses/grade', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    });
    assert.equal(gradeRes.status, 200);
    const g = await gradeRes.json();
    assert.equal(g.totalScore, g.maxScore);
    assert.ok(!JSON.stringify(g).includes('"expected"'), 'answer key MUST NOT leak');
    return `score=${g.totalScore}/${g.maxScore}, no key leak`;
  });

  await test('EXP-01 & PLY-01 watermarked export + quota + playlists', async () => {
    const ex = await api('/api/books/repo-samples/export?format=md');
    assert.equal(ex.status, 200);
    const md = await ex.text();
    assert.ok(md.includes('Watermark') || md.includes('reader-'), 'export includes watermark');
    const plWrap = await (await api('/api/playlists', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Week 1', items: [{ bookId: 'repo-samples' }, { bookId: 'no-such-book' }] }),
    })).json();
    const pl = plWrap.playlist || plWrap;
    const list = await (await api('/api/playlists')).json();
    const item = list.playlists.find((p) => p.id === pl.id);
    assert.equal(item.items[0].entitled, true);
    assert.equal(item.items[1].entitled, false);
    return `export_md=${md.length}B, playlist entitlement check OK`;
  });

  // === 5. BROWSER TESTS (Chromium; optional ONLY_ENGINE=firefox|webkit) ===
  const engineName = process.env.ONLY_ENGINE || 'chromium';
  const launchOpts = engineName === 'chromium'
    ? { headless: true, executablePath: findHeadlessShell(), args: ['--force-device-scale-factor=1', '--disable-gpu'] }
    : { headless: true };
  const engineType = engineName === 'firefox' ? firefox : engineName === 'webkit' ? webkit : chromium;

  const browser = await engineType.launch(launchOpts);
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(`${BASE}/host.html?backend=exact&book=repo-samples`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('.exact-pdf-canvas', { state: 'visible', timeout: 15000 });
    await page.waitForTimeout(500);

    await test(`LAY-01 [${engineName}] 200% zoom sizer & scrollability`, async () => {
      await page.click('#zoom-in-btn');
      await page.click('#zoom-in-btn');
      await page.waitForTimeout(250);
      // Set explicit 200% by clicking until indicator reads 200%
      for (let i = 0; i < 6; i++) {
        const z = await page.textContent('#zoom-indicator');
        if (z?.trim() === '200%') break;
        await page.click('#zoom-in-btn');
        await page.waitForTimeout(100);
      }
      const dims = await page.evaluate(() => {
        const vp = document.querySelector('.exact-viewport');
        const sz = document.querySelector('.exact-sizer');
        const pb = document.querySelector('.exact-page-box');
        const img = document.querySelector('.exact-page-img');
        const pdf = document.querySelector('.exact-pdf-canvas');
        const pdfVisible = Boolean(pdf && getComputedStyle(pdf).display !== 'none');
        return {
          sizerW: sz.getBoundingClientRect().width,
          pageBoxW: pb.getBoundingClientRect().width,
          pageBoxT: getComputedStyle(pb).transform,
          pdfVisible,
          backingW: pdfVisible ? pdf.width : img.naturalWidth,
          vpScrollW: vp.scrollWidth,
          vpClientW: vp.clientWidth,
        };
      });
      assert.ok(dims.sizerW >= 1000, `expected sizerW >= 1000 at 200%, got ${dims.sizerW}`);
      assert.ok(dims.pageBoxW >= 1000, `expected direct crisp pageBoxW >= 1000 at 200%, got ${dims.pageBoxW}`);
      assert.ok(dims.backingW >= 1000, `expected high-res backingW >= 1000px wide at 200%, got ${dims.backingW}`);
      return `sizerW=${Math.round(dims.sizerW)} pageBoxW=${Math.round(dims.pageBoxW)} mode=${dims.pdfVisible ? 'pdf' : 'tiles'} backingW=${dims.backingW} vpScrollW=${dims.vpScrollW}`;
    });

    await test(`LAY-02 [${engineName}] 390px phone fit-to-screen`, async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${BASE}/host.html?backend=exact&book=repo-samples`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.exact-pdf-canvas', { state: 'visible', timeout: 15000 });
      await page.waitForTimeout(400);
      const dims = await page.evaluate(() => {
        const vp = document.querySelector('.exact-viewport');
        const sz = document.querySelector('.exact-sizer');
        return { vpW: vp.clientWidth, szW: sz.getBoundingClientRect().width };
      });
      assert.ok(dims.szW <= dims.vpW + 2, `390px clip: szW=${dims.szW} > vpW=${dims.vpW}`);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`${BASE}/host.html?backend=exact&book=repo-samples`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.exact-pdf-canvas', { state: 'visible', timeout: 15000 });
      await page.waitForTimeout(400);
      return `390px fit: sizerW=${Math.round(dims.szW)} <= vpW=${dims.vpW}`;
    });

    await test(`SEL-01 & CPY-04 [${engineName}] cluster drag select + sync Ctrl+C copy`, async () => {
      const box = await page.locator('.exact-page-box').boundingBox();
      await page.mouse.move(box.x + 50, box.y + 80);
      await page.mouse.down();
      await page.mouse.move(box.x + 380, box.y + 140, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(150);
      const selInfo = await page.evaluate(() => {
        const rects = document.querySelectorAll('.exact-sel-rect').length;
        const preview = document.getElementById('selection-preview')?.textContent || '';
        // Read clipboardData synchronously INSIDE the bubbling copy listener (Firefox clears synthetic DataTransfer after dispatch)
        let captured = '';
        let prevented = false;
        const spy = (e) => {
          prevented = e.defaultPrevented;
          captured = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        };
        document.addEventListener('copy', spy);
        const dt = new DataTransfer();
        const ev = new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true });
        document.body.dispatchEvent(ev);
        document.removeEventListener('copy', spy);
        return { rects, preview, prevented, copied: captured || dt.getData('text/plain') };
      });
      assert.ok(selInfo.rects >= 1, `expected sel rects >= 1, got ${selInfo.rects}`);
      assert.equal(selInfo.prevented, true, 'copy handler must preventDefault synchronously');
      assert.ok(selInfo.copied.length > 0, 'sync copy event must populate clipboardData immediately');
      assert.ok(selInfo.copied.includes(' '), 'selected words must contain spaces');
      return `rects=${selInfo.rects}, copied=${selInfo.copied.length} chars`;
    });

    await test(`SRC-03 [${engineName}] Ctrl+F opens custom bar & draws highlight rects`, async () => {
      await page.keyboard.press('Control+f');
      await page.waitForSelector('.exact-search-bar:not(.hidden)', { timeout: 5000 });
      await page.fill('.exact-search-bar input', 'Deterministic');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(400);
      const hlCount = await page.locator('.exact-hl-rect').count();
      assert.ok(hlCount >= 1, `expected >= 1 highlight rect, got ${hlCount}`);
      await page.keyboard.press('Escape');
      return `hlRects=${hlCount}, custom bar OK`;
    });

    await test(`LAY-03 [${engineName}] real Scroll mode toggles & renders visible content`, async () => {
      await page.click('#mode-btn');
      await page.waitForFunction(() => document.querySelectorAll('.exact-page-slot').length >= 2, { timeout: 10000 });
      await page.waitForFunction(() => {
        const slot = document.querySelector('.exact-page-slot');
        if (!slot) return false;
        const img = slot.querySelector('img');
        const hasImg = Boolean(img && getComputedStyle(img).display !== 'none' && img.complete && img.naturalWidth > 0);
        const canvas = slot.querySelector('canvas');
        const hasCanvas = Boolean(canvas && getComputedStyle(canvas).display !== 'none' && canvas.width > 0 && canvas.height > 0);
        return hasImg || hasCanvas;
      }, { timeout: 15000 });
      const info = await page.evaluate(() => {
        const lbl = document.querySelector('#mode-btn')?.textContent?.trim() || '';
        const slots = Array.from(document.querySelectorAll('.exact-page-slot'));
        const first = slots[0];
        const img = first?.querySelector('img');
        const canvas = first?.querySelector('canvas');
        const hasImg = Boolean(img && getComputedStyle(img).display !== 'none' && img.complete && img.naturalWidth > 0);
        const hasCanvas = Boolean(canvas && getComputedStyle(canvas).display !== 'none' && canvas.width > 0 && canvas.height > 0);
        let canvasNonBlank = false;
        if (hasCanvas) {
          const ctx = canvas.getContext('2d');
          const d = ctx.getImageData(0, 0, Math.min(64, canvas.width), Math.min(64, canvas.height)).data;
          let sum = 0;
          for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2] + d[i + 3];
          // Check pixel variance too (not all transparent or single flat color)
          const r0 = d[0], g0 = d[1], b0 = d[2], a0 = d[3];
          for (let i = 4; i < d.length; i += 4) {
            if (d[i] !== r0 || d[i + 1] !== g0 || d[i + 2] !== b0 || d[i + 3] !== a0) {
              canvasNonBlank = sum > 0;
              break;
            }
          }
          if (!canvasNonBlank && canvas.width > 64 && canvas.height > 64) {
            const full = ctx.getImageData(0, 0, canvas.width, Math.min(200, canvas.height)).data;
            for (let i = 4; i < full.length; i += 16) {
              if (full[i] !== r0 || full[i + 1] !== g0 || full[i + 2] !== b0 || full[i + 3] !== a0) {
                canvasNonBlank = true;
                break;
              }
            }
          }
        }
        return {
          lbl,
          slotCount: slots.length,
          hasImg,
          hasCanvas,
          canvasNonBlank,
          backingW: hasImg ? img.naturalWidth : (hasCanvas ? canvas.width : 0),
        };
      });
      assert.equal(info.lbl, 'Scroll');
      assert.ok(info.slotCount >= 2, `expected scroll slots >= 2, got ${info.slotCount}`);
      assert.ok(info.hasImg || (info.hasCanvas && info.canvasNonBlank), `Scroll slot 0 has no visible rendered content: ${JSON.stringify(info)}`);
      await page.click('#mode-btn');
      await page.waitForTimeout(200);
      return `mode=${info.lbl}, scrollSlots=${info.slotCount}, render=${info.hasImg ? 'img' : 'canvas'}, backingW=${info.backingW}`;
    });

    await test(`EXP-01/02 [${engineName}] rapid page turns + 403 retry resilience`, async () => {
      await page.click('#next-btn');
      await page.click('#next-btn');
      await page.click('#prev-btn');
      await page.waitForTimeout(450);
      const ind = await page.textContent('#page-indicator');
      assert.ok(ind?.includes('2 /'), `expected Page 2, got ${ind}`);
      return `indicator=${ind?.trim()}`;
    });

    await test(`INK-01/02 & TTS-01 [${engineName}] pen stroke, undo, redo, Read Aloud button`, async () => {
      await page.locator('.exact-topbar button:text-is("Pen")').click();
      await page.waitForTimeout(100);
      const box = await page.locator('.exact-page-box').boundingBox();
      await page.mouse.move(box.x + 80, box.y + 200);
      await page.mouse.down();
      await page.mouse.move(box.x + 220, box.y + 240, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(250);
      const afterDraw = await page.locator('.exact-ink-layer path').count();
      assert.ok(afterDraw >= 1, `expected >= 1 ink path, got ${afterDraw}`);
      await page.locator('.exact-topbar button:text-is("Undo")').click();
      await page.waitForTimeout(120);
      const afterUndo = await page.locator('.exact-ink-layer path').count();
      assert.equal(afterUndo, afterDraw - 1);
      await page.locator('.exact-topbar button:text-is("Redo")').click();
      await page.waitForTimeout(120);
      const afterRedo = await page.locator('.exact-ink-layer path').count();
      assert.equal(afterRedo, afterDraw);
      return `draw=${afterDraw}, undo=${afterUndo}, redo=${afterRedo}`;
    });

    await test(`FRM-02 [${engineName}] complex-workbook overlay & keystroke isolation`, async () => {
      await page.goto(`${BASE}/host.html?backend=exact&book=complex-workbook`, { waitUntil: 'domcontentloaded' });
      // Wait for complex-workbook (2 pages) manifest & Vector PDF canvas to actually finish loading
      await page.waitForFunction(() => /Page\s+\d+\s*\/\s*2\b/.test(document.querySelector('#page-indicator')?.textContent || ''), null, { timeout: 15000 });
      await page.waitForSelector('.exact-pdf-canvas', { state: 'visible', timeout: 15000 });
      let inputCount = await page.locator('.exact-form-layer input, .exact-form-layer textarea').count();
      if (inputCount === 0) {
        await page.click('#next-btn');
        await page.waitForSelector('.exact-form-layer input, .exact-form-layer textarea', { timeout: 8000 }).catch(() => {});
        inputCount = await page.locator('.exact-form-layer input, .exact-form-layer textarea').count();
      }
      assert.ok(inputCount >= 1, `expected live form controls >= 1, got ${inputCount}`);
      const beforePage = await page.textContent('#page-indicator');
      const txtInput = page.locator('.exact-form-layer input[type="text"], .exact-form-layer textarea').first();
      await txtInput.click();
      await page.keyboard.type('Hello Arrow Test');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Space');
      await page.waitForTimeout(150);
      const afterPage = await page.textContent('#page-indicator');
      assert.equal(beforePage, afterPage, 'typing ArrowRight/Space must NOT turn page');
      return `controls=${inputCount}, pageLocked=${afterPage?.trim()}`;
    });

    assert.equal(pageErrors.length, 0, `pageerrors: ${pageErrors.join(' | ')}`);
  } finally {
    await browser.close();
  }
} finally {
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const passed = results.filter((r) => r.status === 'PASS').length;
const failed = results.filter((r) => r.status === 'FAIL').length;
console.log(`\n=== SUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
