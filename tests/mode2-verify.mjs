import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createGatewayServer } from '../mode2-poc/gateway/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ARTIFACTS_DIR = path.join(ROOT_DIR, 'mode2-poc', 'artifacts');

async function loadPlaywright() {
  return await import('playwright');
}

function listAvailableBooks() {
  if (!fs.existsSync(ARTIFACTS_DIR)) return [];
  return fs
    .readdirSync(ARTIFACTS_DIR)
    .filter((name) => fs.existsSync(path.join(ARTIFACTS_DIR, name, 'book-manifest.json')))
    .sort();
}

async function runGatewayChecks(baseUrl, bookId) {
  const mResp = await fetch(`${baseUrl}/api/books/${bookId}/manifest`);
  assert.equal(mResp.status, 200, `Manifest failed for ${bookId}`);
  const cookie = mResp.headers.get('set-cookie')?.split(';')[0] || '';
  const manifest = await mResp.json();
  assert.ok(manifest.pageCount >= 1, `Expected >=1 page in ${bookId}`);

  // Valid signed tile -> 200 + watermark header
  const tileUrl = `${baseUrl}${manifest.pages[0].webp1xUrl}`;
  const okRes = await fetch(tileUrl, { headers: { Cookie: cookie } });
  assert.equal(okRes.status, 200, `Expected 200 for valid signed tile`);
  assert.ok(okRes.headers.get('x-content-watermark'), 'Missing X-Content-Watermark header');

  // Tampered sig -> 403
  const tamperedRes = await fetch(tileUrl.replace(/sig=[a-f0-9]+/, 'sig=deadbeefdeadbeefdeadbeefdeadbeef'));
  assert.equal(tamperedRes.status, 403, `Expected 403 for tampered sig`);

  // Expired TTL -> 403
  const expiredRes = await fetch(tileUrl.replace(/exp=\d+/, 'exp=1000'));
  assert.equal(expiredRes.status, 403, `Expected 403 for expired TTL`);

  // PDF Range 206 streaming
  if (manifest.pdfUrl) {
    const pdfRes = await fetch(`${baseUrl}${manifest.pdfUrl}`, {
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(pdfRes.status, 206, `Expected 206 Partial Content for PDF range request, got ${pdfRes.status}`);
    const pdfHead = Buffer.from(await pdfRes.arrayBuffer()).toString('ascii');
    assert.ok(pdfHead.startsWith('%PDF-'), 'PDF range did not start with %PDF-');
  }

  // Server-enforced 10% copy quota
  const limit = Math.max(50, Math.floor((manifest.totalChars || 500) * 0.1));
  const c1 = await fetch(`${baseUrl}/api/books/${bookId}/events/copy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ chars: Math.min(20, limit) }),
  });
  assert.equal(c1.status, 200, 'Expected small copy to be allowed');
  const c2 = await fetch(`${baseUrl}/api/books/${bookId}/events/copy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ chars: limit + 100 }),
  });
  assert.equal(c2.status, 403, 'Expected >10% copy quota request to be rejected with 403');

  return manifest;
}

async function runBookInBrowser(browser, spec, baseUrl, bookId, expectedManifest) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  try {
    const requestedUrls = [];
    page.on('request', (req) => requestedUrls.push(req.url()));
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    const t0 = performance.now();
    await page.goto(`${baseUrl}/host.html?backend=exact&book=${encodeURIComponent(bookId)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(() => {
      const img = document.querySelector('.exact-page-img');
      return img && img.complete && img.naturalWidth > 0 &&
        (document.getElementById('status-info')?.textContent || '').includes('Mode 2 Exact');
    }, { timeout: 30000 });
    const bootMs = +(performance.now() - t0).toFixed(1);

    // Ensure 9.8 MB Blitz WASM is NEVER fetched in Mode 2!
    const blitzFetched = requestedUrls.some((u) => u.includes('pro_bg.wasm'));
    assert.equal(blitzFetched, false, `${spec.name}: Mode 2 must NOT fetch 9.8 MB pro_bg.wasm`);

    // Artifact delivery parity check: verifies the fetched tile bytes match server manifest SHA-256.
    // (Note: client-side rendered pixel & overlay parity is verified separately in tests/mode2-visual-parity.mjs.)
    const imgSrc = await page.evaluate(() => document.querySelector('.exact-page-img')?.src || '');
    const imgBytes = await page.evaluate(async (url) => {
      const r = await fetch(url);
      return Array.from(new Uint8Array(await r.arrayBuffer()));
    }, imgSrc);
    const tileSha = crypto.createHash('sha256').update(Buffer.from(imgBytes)).digest('hex');
    assert.equal(tileSha, expectedManifest.pages[0].sha256_1x, `${spec.name}: Artifact tile SHA-256 mismatch!`);

    // Measure rendered image box & invisible text layer
    const audit = await page.evaluate(() => {
      const img = document.querySelector('.exact-page-img');
      const words = Array.from(document.querySelectorAll('.exact-word'));
      const wm = document.querySelector('.exact-watermark')?.textContent || '';
      return {
        natW: img.naturalWidth,
        natH: img.naturalHeight,
        renW: Math.round(img.getBoundingClientRect().width),
        renH: Math.round(img.getBoundingClientRect().height),
        wordCount: words.length,
        sampleText: words.slice(0, 8).map((w) => w.textContent).join(' '),
        wmPresent: wm.length > 0,
      };
    });

    // Draw a normalized [0..1] stylus ink stroke at zoom=100%, then zoom to 200% and verify exact [0..1] alignment!
    await page.click('.exact-topbar button:has-text("Ink")');
    const vpBox = await page.locator('.exact-viewport').boundingBox();
    const inkBox1 = await page.locator('.exact-ink-layer').boundingBox();
    const left = Math.max(vpBox.x, inkBox1.x) + 12;
    const top = Math.max(vpBox.y, inkBox1.y) + 12;
    const right = Math.min(vpBox.x + vpBox.width, inkBox1.x + inkBox1.width) - 12;
    const bottom = Math.min(vpBox.y + vpBox.height, inkBox1.y + inkBox1.height) - 12;
    const x0 = left + (right - left) * 0.2;
    const y0 = top + (bottom - top) * 0.3;
    const x1 = left + (right - left) * 0.7;
    const y1 = top + (bottom - top) * 0.4;
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    await page.mouse.move(x1, y1, { steps: 6 });
    await page.mouse.up();
    const path1 = await page.getAttribute('.exact-ink-layer path', 'd');
    assert.ok(path1 && path1.length > 10, `${spec.name}: Ink SVG stroke missing`);

    // Zoom to 200% (4 clicks of +25%)
    for (let i = 0; i < 4; i++) await page.click('#zoom-in-btn');
    await page.waitForFunction(() => document.getElementById('zoom-indicator')?.textContent === '200%');
    const path2 = await page.getAttribute('.exact-ink-layer path', 'd');
    assert.equal(path2, path1, `${spec.name}: Normalized [0..1] SVG ink path MUST stay identical across zoom!`);

    // Thumbnails toggle
    await page.click('.exact-topbar button:has-text("Thumbs")');
    await page.waitForFunction(() => {
      const t = document.querySelector('.exact-thumb img');
      return t && t.complete && t.naturalWidth > 0;
    }, { timeout: 15000 }).catch(() => {});
    const thumbCount = await page.locator('.exact-thumb').count();
    assert.equal(thumbCount, expectedManifest.pageCount, `${spec.name}: Thumbnail count mismatch`);

    assert.equal(pageErrors.length, 0, `${spec.name}: pageErrors=${pageErrors.join('; ')}`);

    return {
      name: spec.name,
      skipped: false,
      bootMs,
      tileSha: tileSha.slice(0, 12),
      dims: `${audit.natW}x${audit.natH}`,
      wordCount: audit.wordCount,
      wmPresent: audit.wmPresent,
      sampleText: audit.sampleText.slice(0, 48),
      inkInvariant: path1 === path2,
      thumbCount,
    };
  } finally {
    await context.close();
  }
}

async function main() {
  const books = listAvailableBooks();
  assert.ok(books.length > 0, 'No Mode 2 pre-paginated books found in mode2-poc/artifacts/. Run prepag-cli + render-book.mjs first.');

  const server = createGatewayServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const pw = await loadPlaywright();

  const allSpecs = [
    { name: 'Chromium', engine: 'chromium' },
    { name: 'Firefox', engine: 'firefox' },
    { name: 'WebKit', engine: 'webkit' },
  ];
  const only = (process.env.ONLY_ENGINE || '').toLowerCase();
  const specs = only ? allSpecs.filter((s) => s.engine === only) : allSpecs;

  console.log(`\n=== Mode 2 Multi-Layout Cross-Browser Proof (${books.length} books × ${specs.length} engines) ===`);
  const manifests = new Map();
  const resultsByBook = new Map();

  try {
    for (const bookId of books) {
      const manifest = await runGatewayChecks(baseUrl, bookId);
      manifests.set(bookId, manifest);
      resultsByBook.set(bookId, []);
    }

    // Launch each browser ONCE (low memory, fast execution!)
    for (const spec of specs) {
      let browser;
      try {
        browser = await pw[spec.engine].launch({ headless: true, timeout: 45000 });
      } catch (err) {
        console.log(`\n[SKIP] ${spec.name}: ${err.message.split('\n')[0]}`);
        continue;
      }
      console.log(`\n[ENGINE] ${spec.name}`);
      try {
        for (const bookId of books) {
          const manifest = manifests.get(bookId);
          const res = await runBookInBrowser(browser, spec, baseUrl, bookId, manifest);
          resultsByBook.get(bookId).push(res);
          console.log(`  [PASS] ${bookId}: boot=${res.bootMs}ms sha=${res.tileSha} dims=${res.dims} words=${res.wordCount} wm=${res.wmPresent} ink=${res.inkInvariant} thumbs=${res.thumbCount}`);
        }
      } finally {
        await browser.close();
      }
    }

    // Cross-browser identical SHA-256 + dims assertion
    const summary = [];
    for (const bookId of books) {
      const manifest = manifests.get(bookId);
      const bookResults = resultsByBook.get(bookId);
      if (bookResults.length >= 2) {
        const refSha = bookResults[0].tileSha;
        const refDims = bookResults[0].dims;
        for (const r of bookResults.slice(1)) {
          assert.equal(r.tileSha, refSha, `${bookId}: ${r.name} SHA diverged from ${bookResults[0].name}`);
          assert.equal(r.dims, refDims, `${bookId}: ${r.name} dims diverged from ${bookResults[0].name}`);
        }
      }
      summary.push({
        bookId,
        pages: manifest.pageCount,
        sha: manifest.pages[0].sha256_1x.slice(0, 12),
        dims: `${manifest.pages[0].widthPx}x${manifest.pages[0].heightPx}`,
        obfFonts: manifest.engine.obfuscatedFontsDecoded,
        blockedRemote: manifest.engine.blockedRemoteRequests,
        renderMs: manifest.engine.renderMs,
        browsersPassed: bookResults.length,
      });
    }

    console.log('\n=== SUMMARY TABLE (Artifact Delivery SHA-256 Parity — run mode2-visual-parity.mjs for rendered pixel parity) ===');
    for (const row of summary) {
      console.log(
        `- ${row.bookId}: ${row.pages}p | ${row.dims} | sha=${row.sha} | obfFonts=${row.obfFonts} | blockedRemote=${row.blockedRemote} | prepag=${row.renderMs}ms | browsers=${row.browsersPassed}/3 PASS`,
      );
    }
    console.log('\nALL MODE 2 MULTI-LAYOUT VERIFICATION CHECKS PASSED!');
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error('\n[MODE2 VERIFY FAILED]', err);
  process.exit(1);
});
