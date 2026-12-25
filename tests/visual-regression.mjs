import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = path.join(__dirname, 'screenshots');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
};

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    const npxCache = path.join(process.env.LOCALAPPDATA || '', 'npm-cache', '_npx');
    if (fs.existsSync(npxCache)) {
      for (const entry of fs.readdirSync(npxCache)) {
        const candidate = path.join(npxCache, entry, 'node_modules', 'playwright', 'index.mjs');
        if (fs.existsSync(candidate)) {
          return await import(pathToFileURL(candidate).href);
        }
      }
    }
    throw new Error('Could not locate playwright module. Run `npm install -D playwright`.');
  }
}

function startStaticServer(rootDir) {
  const realRoot = fs.realpathSync(rootDir);
  const server = http.createServer((req, res) => {
    let reqPath = '/';
    try {
      reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
    } catch {
      res.writeHead(400);
      res.end('Bad request');
      return;
    }
    if (reqPath.includes('\0')) {
      res.writeHead(400);
      res.end('Bad request');
      return;
    }
    const relPath = reqPath === '/' ? 'host.html' : reqPath.replace(/^\/+/, '');
    const candidate = path.resolve(realRoot, relPath);
    const relCheck = path.relative(realRoot, candidate);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck) || !fs.existsSync(candidate)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    let fullPath;
    try {
      fullPath = fs.realpathSync(candidate);
    } catch {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const realRel = path.relative(realRoot, fullPath);
    if (realRel.startsWith('..') || path.isAbsolute(realRel) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(fullPath).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function hashRgba(bytes) {
  let hash = 2166136261;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function compareBuffers(a, b) {
  assert.equal(a.length, b.length, `Buffer length mismatch: ${a.length} vs ${b.length}`);
  let diffPixels = 0;
  let nonPaperPixels = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] !== 252 || a[i + 1] !== 250 || a[i + 2] !== 245) {
      nonPaperPixels++;
    }
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) {
      diffPixels++;
    }
  }
  return { diffPixels, totalPixels: a.length / 4, nonPaperPixels };
}

async function captureCanvasRgba(page) {
  return await page.evaluate(() => {
    const canvas = document.getElementById('epub-canvas');
    const ctx = canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return {
      width: canvas.width,
      height: canvas.height,
      rgba: Array.from(img.data),
    };
  });
}

async function runSuiteInBrowser(browserSpec, pw, baseUrl) {
  let browser;
  try {
    const launchOpts = { headless: true, timeout: 45000 };
    if (browserSpec.executablePath) {
      if (!fs.existsSync(browserSpec.executablePath)) {
        return { name: browserSpec.name, skipped: true, reason: `Executable not found at ${browserSpec.executablePath}` };
      }
      launchOpts.executablePath = browserSpec.executablePath;
      launchOpts.args = ['--disable-gpu', '--no-first-run'];
    } else if (browserSpec.channel) {
      launchOpts.channel = browserSpec.channel;
      launchOpts.args = ['--disable-gpu', '--no-first-run'];
    }
    browser = await pw[browserSpec.engine].launch(launchOpts);
  } catch (err) {
    return { name: browserSpec.name, skipped: true, reason: err.message.split('\n')[0] };
  }

  console.log(`[RUN ] ${browserSpec.name}: launching test suite...`);
  const results = { name: browserSpec.name, skipped: false, frames: {} };
  try {
    const viewport = browserSpec.viewport || { width: 1280, height: 900 };
    const contextOpts = {
      viewport,
      deviceScaleFactor: 1,
      hasTouch: Boolean(browserSpec.hasTouch),
    };
    if (browserSpec.isMobile && browserSpec.engine !== 'firefox') {
      contextOpts.isMobile = true;
    }
    const context = await browser.newContext(contextOpts);
    const page = await context.newPage();
    page.setDefaultTimeout(45000);

    const pageErrors = [];
    page.on('pageerror', (e) => {
      console.error(`[${browserSpec.name} pageerror]`, e.message);
      pageErrors.push(e.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        console.error(`[${browserSpec.name} console.error]`, msg.text());
      }
    });

    await page.goto(`${baseUrl}/host.html`, { waitUntil: 'domcontentloaded' });
    console.log(`[STEP] ${browserSpec.name}: page loaded, waiting for WASM render...`);
    try {
      await page.waitForFunction(() => {
        const el = document.getElementById('status-info');
        return el && el.textContent && el.textContent.includes('Blitz + Vello CPU');
      }, { timeout: 45000 });
    } catch (e) {
      const statusText = await page.evaluate(() => document.getElementById('status-info')?.textContent);
      throw new Error(`${browserSpec.name} timed out waiting for render. status-info="${statusText}". pageErrors=${JSON.stringify(pageErrors)}`);
    }
    console.log(`[STEP] ${browserSpec.name}: initial render done`);

    // 1. Capture Chapter 1 Page 1
    console.log(`[STEP] ${browserSpec.name}: capturing ch1 page 1...`);
    const ch1Page1 = await captureCanvasRgba(page);
    const ch1Stats = compareBuffers(ch1Page1.rgba, ch1Page1.rgba);
    assert.ok(ch1Stats.nonPaperPixels > 5000, `${browserSpec.name}: Chapter 1 Page 1 appears blank!`);
    results.frames['chapter1_page1'] = ch1Page1;
    if (browserSpec.name === 'Chromium') {
      console.log(`[STEP] ${browserSpec.name}: saving screenshot 1...`);
      await page.locator('#epub-canvas').screenshot({ path: path.join(SCREENSHOT_DIR, 'chapter1_page1.png'), animations: 'disabled' });
    }

    // Verify pagination metrics & zero page overlap
    const metrics1 = await page.evaluate(() => document.getElementById('page-indicator').textContent);
    assert.match(metrics1, /^Page 1 \/ [2-9]/, `${browserSpec.name}: Expected multi-page Chapter 1, got ${metrics1}`);

    // 2. Turn to Page 2 and capture
    console.log(`[STEP] ${browserSpec.name}: turning to page 2...`);
    await page.click('#next-btn');
    await page.waitForFunction(() => document.getElementById('page-indicator').textContent.startsWith('Page 2 /'));
    const ch1Page2 = await captureCanvasRgba(page);
    const p1VsP2 = compareBuffers(ch1Page1.rgba, ch1Page2.rgba);
    assert.ok(p1VsP2.diffPixels > 5000, `${browserSpec.name}: Page 2 did not render distinct content!`);
    results.frames['chapter1_page2'] = ch1Page2;
    if (browserSpec.name === 'Chromium') {
      await page.locator('#epub-canvas').screenshot({ path: path.join(SCREENSHOT_DIR, 'chapter1_page2.png'), animations: 'disabled' });
    }

    // 3. Test Optical Zoom (100% -> 125%) keeps page count identical (no unexpected reflow)
    console.log(`[STEP] ${browserSpec.name}: testing optical zoom...`);
    const beforeZoomPages = await page.evaluate(() => document.getElementById('page-indicator').textContent.split('/')[1].trim());
    await page.click('#zoom-in-btn');
    await page.waitForFunction(() => document.getElementById('zoom-indicator').textContent === '125%');
    const afterZoomPages = await page.evaluate(() => document.getElementById('page-indicator').textContent.split('/')[1].trim());
    assert.equal(afterZoomPages, beforeZoomPages, `${browserSpec.name}: Optical zoom altered pagination!`);
    const zoomedCanvas = await captureCanvasRgba(page);
    assert.equal(zoomedCanvas.width, 650);
    assert.equal(zoomedCanvas.height, 850);
    results.frames['chapter1_page2_zoom125'] = zoomedCanvas;

    // Reset zoom back to 100%
    await page.click('#zoom-out-btn');
    await page.waitForFunction(() => document.getElementById('zoom-indicator').textContent === '100%');

    // 4. Switch to Chapter 2 (CSS Grid + Table) and capture
    console.log(`[STEP] ${browserSpec.name}: switching to chapter 2...`);
    await page.selectOption('#chapter-select', './samples/chapter2.xhtml');
    await page.waitForFunction(() => document.getElementById('status-info').textContent.includes('Grids, Tables'));
    const ch2Page1 = await captureCanvasRgba(page);
    results.frames['chapter2_page1'] = ch2Page1;
    if (browserSpec.name === 'Chromium') {
      await page.locator('#epub-canvas').screenshot({ path: path.join(SCREENSHOT_DIR, 'chapter2_page1.png'), animations: 'disabled' });
    }

    // 5. Verify Interactive Text Selection + TOC click + Fragment link via SDK in page
    console.log(`[STEP] ${browserSpec.name}: running interactive SDK checks...`);
    const interactiveReport = await page.evaluate(async () => {
      const { createEpubReader } = await import('./sdk/epub-renderer.js');
      const scratch = document.createElement('canvas');
      scratch.width = 520;
      scratch.height = 680;
      document.body.appendChild(scratch);

      const reader = await createEpubReader({ canvas: scratch, width: 520, height: 680, hidpiScale: 1 });
      await reader.loadUrl('./samples/chapter1.xhtml');

      const pages = reader.getPages();
      // Verify strictly monotonic non-overlapping page bounds
      for (let i = 0; i < pages.length - 1; i++) {
        if (pages[i].end_y > pages[i + 1].start_y + 0.01) {
          throw new Error(`Overlapping pages at ${i}: ${pages[i].end_y} > ${pages[i + 1].start_y}`);
        }
      }

      // Verify hit-testing and fragment click on TOC link (scan vertically inside TOC box to hit first link)
      const toc = reader.getToc();
      let linkHit = null;
      let linkClick = null;
      for (let y = 160; y <= 340; y += 8) {
        const h = reader.hitTest(140, y);
        if (h && h.href && h.href.startsWith('#')) {
          linkHit = h;
          linkClick = await reader.clickAt(140, y);
          break;
        }
      }

      // Return to page 1 and drag-select text across the opening paragraph
      reader.goToPage(0);
      let selected = '';
      for (let startY = 85; startY <= 185 && !selected; startY += 10) {
        reader.engine.start_text_selection(60, startY);
        reader.engine.extend_text_selection(380, startY + 24);
        selected = reader.getSelectedText();
      }

      // Verify multi-column + table + blockquote custom page
      await reader.loadSource(`
        <html><head><style>
          body { padding: 28px; }
          .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
          table { width: 100%; border-collapse: collapse; }
          td, th { border: 1px solid #94a3b8; padding: 6px; }
        </style></head><body>
          <h1>Regression Fixture</h1>
          <div class="cols"><p>Column A deterministic text</p><p>Column B deterministic text</p></div>
          <blockquote>Blockquote consistency</blockquote>
          <table><tr><th>Key</th><th>Val</th></tr><tr><td>Engine</td><td>Blitz</td></tr></table>
        </body></html>
      `, { fetchPending: false });
      const fixtureRgba = Array.from(reader.engine.render_rgba());

      reader.destroy();
      scratch.remove();
      return {
        tocCount: toc.length,
        pageCount: pages.length,
        linkHit,
        linkClick,
        selectedLength: selected.length,
        selectedPreview: selected.slice(0, 60),
        fixtureRgba,
      };
    });

    assert.ok(interactiveReport.tocCount >= 3, `${browserSpec.name}: Expected >=3 TOC headings`);
    assert.ok(interactiveReport.linkHit?.href, `${browserSpec.name}: Expected hit-testing to detect TOC link`);
    assert.equal(interactiveReport.linkClick?.action, 'fragment', `${browserSpec.name}: Expected fragment jump on TOC click`);
    assert.ok(interactiveReport.selectedLength > 5, `${browserSpec.name}: Text selection returned "${interactiveReport.selectedPreview}"`);
    results.frames['custom_fixture'] = { width: 520, height: 680, rgba: interactiveReport.fixtureRgba };

    // 5b. Verify responsive Programiz layout (zero overflow, desktop split or mobile tab switch)
    const layoutMetrics = await page.evaluate(() => {
      const workspace = document.getElementById('workspace');
      const editor = document.getElementById('source-editor');
      const canvas = document.getElementById('epub-canvas');
      const edRect = editor ? editor.getBoundingClientRect() : null;
      const cvRect = canvas ? canvas.getBoundingClientRect() : null;
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        mobileTab: workspace ? workspace.getAttribute('data-mobile-tab') : null,
        edLeft: edRect ? edRect.left : 0,
        cvLeft: cvRect ? cvRect.left : 0,
      };
    });
    assert.ok(
      layoutMetrics.scrollW <= layoutMetrics.innerW,
      `${browserSpec.name}: Horizontal overflow detected (${layoutMetrics.scrollW} > ${layoutMetrics.innerW})`,
    );
    if (viewport.width <= 900) {
      await page.click('#tab-code-btn');
      const codeTab = await page.getAttribute('#workspace', 'data-mobile-tab');
      assert.equal(codeTab, 'code', `${browserSpec.name}: Expected #tab-code-btn to activate code tab`);
      await page.click('#apply-source-btn');
      await page.waitForFunction(() => {
        const ws = document.getElementById('workspace');
        return ws && ws.getAttribute('data-mobile-tab') === 'output';
      }, { timeout: 10000 });
    } else {
      assert.ok(
        layoutMetrics.edLeft < layoutMetrics.cvLeft,
        `${browserSpec.name}: Expected desktop left-editor (${layoutMetrics.edLeft}) before right-output (${layoutMetrics.cvLeft})`,
      );
    }

    // 6. Verify single-file portable HTML works directly via file:// (zero HTTP server)
    const portablePath = path.join(ROOT_DIR, 'dist', 'portable-epub-reader.html');
    if (fs.existsSync(portablePath)) {
      console.log(`[STEP] ${browserSpec.name}: testing zero-server file:// portable bundle...`);
      const fileUrl = pathToFileURL(portablePath).href;
      await page.goto(fileUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const el = document.getElementById('status-info');
        return el && el.textContent && el.textContent.includes('Blitz + Vello CPU');
      }, { timeout: 45000 });
      const portablePage1 = await captureCanvasRgba(page);
      results.frames['portable_file_url_page1'] = portablePage1;
      const diffVsHttp = compareBuffers(ch1Page1.rgba, portablePage1.rgba);
      assert.equal(diffVsHttp.diffPixels, 0, `${browserSpec.name}: file:// portable bundle differed from HTTP render!`);
    }

    assert.equal(pageErrors.length, 0, `${browserSpec.name}: Page errors: ${pageErrors.join('; ')}`);
    return results;
  } finally {
    console.log(`[STEP] ${browserSpec.name}: closing browser...`);
    await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]);
  }
}

async function main() {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const pw = await loadPlaywright();
  const { server, baseUrl } = await startStaticServer(ROOT_DIR);

  const operaPath = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Opera', 'opera.exe');
  const browserMatrix = [
    { name: 'Chromium', engine: 'chromium', viewport: { width: 1280, height: 900 } },
    { name: 'Chrome', engine: 'chromium', channel: 'chrome', viewport: { width: 1280, height: 900 } },
    { name: 'Edge', engine: 'chromium', channel: 'msedge', viewport: { width: 1280, height: 900 } },
    { name: 'Opera', engine: 'chromium', executablePath: operaPath, viewport: { width: 1280, height: 900 } },
    { name: 'Firefox', engine: 'firefox', viewport: { width: 1280, height: 900 } },
    { name: 'WebKit', engine: 'webkit', viewport: { width: 1280, height: 900 } },
    { name: 'Android Chrome', engine: 'chromium', channel: 'chrome', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
    { name: 'Mobile Safari (iOS)', engine: 'webkit', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
    { name: 'Mobile Firefox', engine: 'firefox', viewport: { width: 390, height: 844 }, hasTouch: true },
    { name: 'Tablet iPad (WebKit)', engine: 'webkit', viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true },
  ];

  try {
    const completed = [];
    for (const spec of browserMatrix) {
      const res = await runSuiteInBrowser(spec, pw, baseUrl);
      if (res.skipped) {
        console.log(`[SKIP] ${res.name}: ${res.reason}`);
      } else {
        console.log(`[PASS] ${res.name}: All interactive + layout checks passed`);
        completed.push(res);
      }
    }

    assert.ok(completed.length >= 1, 'At least one browser must run the visual regression suite.');

    // Save baseline PNGs (via raw PPM/BMP or Playwright? Let's write crisp PNGs using zlib/CRC in pure Node or JSON hashes, let's check!)
    const baseline = completed[0];
    const frameNames = Object.keys(baseline.frames);

    console.log('\n=== Cross-Browser Pixel-by-Pixel Verification ===');
    for (const frameName of frameNames) {
      const baseFrame = baseline.frames[frameName];
      const baseHash = hashRgba(baseFrame.rgba);
      console.log(`Frame "${frameName}" (${baseFrame.width}x${baseFrame.height}) [${baseline.name} hash=${baseHash}]`);

      for (let i = 1; i < completed.length; i++) {
        const other = completed[i];
        const otherFrame = other.frames[frameName];
        const diff = compareBuffers(baseFrame.rgba, otherFrame.rgba);
        const matchPct = (((diff.totalPixels - diff.diffPixels) / diff.totalPixels) * 100).toFixed(4);
        console.log(
          `  vs ${other.name}: ${diff.diffPixels} / ${diff.totalPixels} differing pixels (${matchPct}% identical)`,
        );
        assert.equal(
          diff.diffPixels,
          0,
          `Pixel mismatch between ${baseline.name} and ${other.name} on ${frameName}!`,
        );
      }
    }
    console.log('\nALL VISUAL REGRESSION & CROSS-BROWSER CHECKS PASSED!');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
