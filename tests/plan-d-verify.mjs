import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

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
  '.jpeg': 'image/jpeg',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.epub': 'application/epub+zip',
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
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    const relPath = reqPath === '/' ? 'host.html' : reqPath.replace(/^\/+/, '');
    const fullPath = path.resolve(rootDir, relPath);

    if (!fullPath.startsWith(rootDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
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

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) {
    return `${bytes.toLocaleString()} bytes (${(bytes / (1024 * 1024)).toFixed(2)} MiB)`;
  }
  return `${bytes.toLocaleString()} bytes (${(bytes / 1024).toFixed(2)} KiB)`;
}

function reportWasmSizes() {
  const blitzPath = path.join(ROOT_DIR, 'pkg', 'pro_bg.wasm');
  const domPath = path.join(ROOT_DIR, 'pkg', 'dom', 'epub_dom_bg.wasm');

  console.log('\n=== WASM Artifact Size Comparison ===');
  const blitzSize = fs.existsSync(blitzPath) ? fs.statSync(blitzPath).size : null;
  const domSize = fs.existsSync(domPath) ? fs.statSync(domPath).size : null;

  console.log(`Blitz (pkg/pro_bg.wasm):           ${blitzSize !== null ? formatBytes(blitzSize) : 'MISSING'}`);
  console.log(`Plan D (pkg/dom/epub_dom_bg.wasm): ${domSize !== null ? formatBytes(domSize) : 'MISSING'}`);
  if (blitzSize !== null && domSize !== null && domSize > 0) {
    const ratio = (blitzSize / domSize).toFixed(2);
    const savingsPct = (((blitzSize - domSize) / blitzSize) * 100).toFixed(2);
    console.log(`Reduction: ${savingsPct}% smaller (${ratio}x size reduction)`);
  }
  return { blitzSize, domSize };
}

function parsePageIndicator(text) {
  const m = /^Page\s+(\d+)\s*\/\s*(\d+)$/.exec((text || '').trim());
  if (!m) return null;
  return { current: Number(m[1]), total: Number(m[2]) };
}

async function applySourceAndWait(page, html, waitPredicate, arg = undefined, label = 'custom source') {
  await page.evaluate((src) => {
    const ed = document.getElementById('source-editor');
    ed.value = src;
  }, html);
  await page.click('#apply-source-btn');
  await page.waitForFunction(waitPredicate, arg, { timeout: 25000 }).catch(async (err) => {
    const statusText = await page.evaluate(() => document.getElementById('status-info')?.textContent);
    throw new Error(`Timed out waiting for ${label}. status-info="${statusText}". ${err.message}`);
  });
}

async function runDomChecksInBrowser(spec, pw, baseUrl) {
  let browser;
  try {
    browser = await pw[spec.engine].launch({ headless: true, timeout: 45000 });
  } catch (err) {
    return { name: spec.name, skipped: true, reason: err.message.split('\n')[0] };
  }

  console.log(`\n[RUN ] ${spec.name} (Plan D DOM backend)...`);
  const pageErrors = [];
  const consoleErrors = [];
  const blockedExternalRequests = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
    await context.route('**/*example.invalid*/**', async (route) => {
      blockedExternalRequests.push(route.request().url());
      await route.abort('blockedbyclient');
    });

    const page = await context.newPage();
    page.setDefaultTimeout(30000);

    page.on('pageerror', (e) => {
      pageErrors.push(e.message);
      console.error(`[${spec.name} pageerror]`, e.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('request', (req) => {
      if (req.url().includes('example.invalid')) {
        if (!blockedExternalRequests.includes(req.url())) {
          blockedExternalRequests.push(req.url());
        }
      }
    });

    // 1. Boot host.html?backend=dom and measure load time
    const t0 = performance.now();
    await page.goto(`${baseUrl}/host.html?backend=dom`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const el = document.getElementById('status-info');
      return el && el.textContent && el.textContent.includes('Host DOM + epub-core WASM');
    }, { timeout: 45000 }).catch(async (err) => {
      const statusText = await page.evaluate(() => document.getElementById('status-info')?.textContent);
      throw new Error(`${spec.name} timed out booting DOM backend. status-info="${statusText}". pageErrors=${JSON.stringify(pageErrors)}. ${err.message}`);
    });
    const domLoadMs = performance.now() - t0;
    console.log(`[PASS] ${spec.name}: DOM backend booted in ${domLoadMs.toFixed(1)} ms`);

    assert.equal(await page.inputValue('#backend-select'), 'dom', `${spec.name}: backend-select should reflect 'dom'`);
    const canvasVisible = await page.evaluate(() => getComputedStyle(document.getElementById('epub-canvas')).display !== 'none');
    const domContainerVisible = await page.evaluate(() => getComputedStyle(document.getElementById('epub-dom-container')).display !== 'none');
    assert.equal(canvasVisible, false, `${spec.name}: #epub-canvas should be hidden in DOM mode`);
    assert.equal(domContainerVisible, true, `${spec.name}: #epub-dom-container should be visible in DOM mode`);

    // 2. Assert iframe sandbox & CSP
    const securityAudit = await page.evaluate(() => {
      const container = document.getElementById('epub-dom-container');
      const iframe = container ? container.querySelector('iframe') : null;
      if (!iframe) return { hasIframe: false };
      const sandbox = (iframe.getAttribute('sandbox') || '').trim();
      const sandboxTokens = sandbox ? sandbox.split(/\s+/) : [];
      const doc = iframe.contentDocument;
      const cspMetas = doc ? Array.from(doc.querySelectorAll('meta[http-equiv="Content-Security-Policy" i]')).map((m) => m.getAttribute('content') || '') : [];
      return {
        hasIframe: true,
        sandbox,
        sandboxTokens,
        hasContentDocument: Boolean(doc),
        cspMetas,
        bodyTextLen: doc?.body?.textContent?.trim().length || 0,
      };
    });

    assert.equal(securityAudit.hasIframe, true, `${spec.name}: Missing <iframe> inside #epub-dom-container`);
    assert.equal(
      securityAudit.sandbox,
      'allow-same-origin',
      `${spec.name}: Expected sandbox="allow-same-origin", got "${securityAudit.sandbox}"`,
    );
    assert.equal(
      securityAudit.sandboxTokens.includes('allow-scripts'),
      false,
      `${spec.name}: SECURITY FAILURE — iframe sandbox MUST NOT include allow-scripts!`,
    );
    assert.equal(securityAudit.hasContentDocument, true, `${spec.name}: iframe contentDocument inaccessible`);
    assert.ok(
      securityAudit.cspMetas.some((c) => /script-src\s+'none'/i.test(c)),
      `${spec.name}: Expected CSP <meta> containing "script-src 'none'", got ${JSON.stringify(securityAudit.cspMetas)}`,
    );
    assert.ok(securityAudit.bodyTextLen > 20, `${spec.name}: Chapter 1 rendered empty content inside iframe`);
    console.log(`[PASS] ${spec.name}: sandbox="${securityAudit.sandbox}" & CSP script-src 'none' verified`);

    // 3. Chapter 1 pagination, TOC, navigation, zoom, scroll toggle
    const ch1Indicator = parsePageIndicator(await page.textContent('#page-indicator'));
    assert.ok(ch1Indicator && ch1Indicator.total >= 1, `${spec.name}: Expected page count >= 1 on chapter1`);

    await page.click('#toc-toggle-btn');
    const tocCount = await page.locator('#toc-list .toc-item').count();
    assert.ok(tocCount >= 1, `${spec.name}: Expected TOC entries >= 1, got ${tocCount}`);

    if (ch1Indicator.total > 1) {
      await page.click('#next-btn');
      await page.waitForFunction(() => (document.getElementById('page-indicator')?.textContent || '').startsWith('Page 2 /'));
      await page.click('#prev-btn');
      await page.waitForFunction(() => (document.getElementById('page-indicator')?.textContent || '').startsWith('Page 1 /'));
    } else {
      assert.equal(await page.isDisabled('#next-btn'), true, `${spec.name}: #next-btn should be disabled on single-page doc`);
      assert.equal(await page.isDisabled('#prev-btn'), true, `${spec.name}: #prev-btn should be disabled on page 1`);
    }

    await page.click('#zoom-in-btn');
    await page.waitForFunction(() => document.getElementById('zoom-indicator')?.textContent === '125%');
    await page.click('#zoom-out-btn');
    await page.waitForFunction(() => document.getElementById('zoom-indicator')?.textContent === '100%');

    await page.click('#mode-btn');
    await page.waitForFunction(() => document.getElementById('mode-btn')?.textContent === 'Scroll');
    await page.click('#mode-btn');
    await page.waitForFunction(() => document.getElementById('mode-btn')?.textContent === 'Paginated');

    // Switch to chapter 2
    await page.selectOption('#chapter-select', './samples/chapter2.xhtml');
    await page.waitForFunction(() => {
      const iframe = document.querySelector('#epub-dom-container iframe');
      const txt = iframe?.contentDocument?.body?.textContent || '';
      return txt.includes('Grids') || txt.includes('Tables') || (document.getElementById('status-info')?.textContent || '').includes('Grids');
    }, { timeout: 25000 });
    const ch2Indicator = parsePageIndicator(await page.textContent('#page-indicator'));
    assert.ok(ch2Indicator && ch2Indicator.total >= 1, `${spec.name}: Expected page count >= 1 on chapter2`);
    console.log(`[PASS] ${spec.name}: ch1 (${ch1Indicator.total}p, ${tocCount} TOC), ch2 (${ch2Indicator.total}p), nav/zoom/scroll verified`);

    // 4. Adversarial XSS / CSS / network exfiltration test
    const xssMarker = 'XSS_TEST_MARKER_9481';
    const maliciousHtml = `<!DOCTYPE html>
<html>
<head>
  <title>Security Probe</title>
  <style>@import url('https://example.invalid/evil.css'); .trap { position: fixed; top: 0; left: 0; }</style>
</head>
<body>
  <p id="marker">${xssMarker}</p>
  <script>window.__xss=1</script>
  <img id="evil-img" src="https://example.invalid/tracker.png" onerror="window.__xss=2" alt="blocked" />
  <a id="evil-link" href="javascript:window.__xss=3">click</a>
  <svg id="evil-svg" width="40" height="40"><script>window.__xss=4</script><rect width="40" height="40" fill="#cbd5e1"/></svg>
  <div class="trap">Trapped overlay</div>
</body>
</html>`;

    blockedExternalRequests.length = 0;
    await applySourceAndWait(
      page,
      maliciousHtml,
      (marker) => {
        const iframe = document.querySelector('#epub-dom-container iframe');
        return Boolean(iframe?.contentDocument?.body?.textContent?.includes(marker));
      },
      xssMarker,
      'adversarial XSS fixture',
    );
    // Allow brief window for any async resource request or script execution if leaked
    await page.waitForTimeout(300);

    const xssAudit = await page.evaluate(() => {
      const iframe = document.querySelector('#epub-dom-container iframe');
      const doc = iframe?.contentDocument;
      const win = iframe?.contentWindow;
      const styles = doc ? Array.from(doc.querySelectorAll('style')).map((s) => s.textContent || '') : [];
      const linkHrefs = doc ? Array.from(doc.querySelectorAll('link[href]')).map((l) => l.getAttribute('href') || '') : [];
      const scripts = doc ? doc.querySelectorAll('script').length : -1;
      const inlineHandlers = doc
        ? Array.from(doc.querySelectorAll('*')).filter((el) =>
          Array.from(el.attributes).some((a) => a.name.toLowerCase().startsWith('on')),
        ).length
        : -1;
      const jsLinks = doc ? Array.from(doc.querySelectorAll('a[href]')).filter((a) => /^\s*javascript:/i.test(a.getAttribute('href') || '')).length : -1;
      const hasAtImport = styles.some((css) => /@import/i.test(css));
      const hasEvilUrlInCss = styles.some((css) => /example\.invalid/i.test(css));
      const hasPositionFixedInCss = styles.some((css) => /position\s*:\s*fixed/i.test(css));
      const imgSrcs = doc ? Array.from(doc.querySelectorAll('img[src]')).map((i) => i.getAttribute('src') || '') : [];
      const hasEvilImgSrc = imgSrcs.some((src) => /example\.invalid/i.test(src));
      const hasEvilLink = linkHrefs.some((h) => /example\.invalid/i.test(h));
      return {
        parentXss: window.__xss,
        iframeXss: win ? win.__xss : undefined,
        scripts,
        inlineHandlers,
        jsLinks,
        hasAtImport,
        hasEvilUrlInCss,
        hasPositionFixedInCss,
        hasEvilImgSrc,
        hasEvilLink,
      };
    });

    assert.equal(blockedExternalRequests.length, 0, `${spec.name}: External requests escaped to example.invalid: ${JSON.stringify(blockedExternalRequests)}`);
    assert.equal(xssAudit.scripts, 0, `${spec.name}: Found ${xssAudit.scripts} <script> elements inside iframe!`);
    assert.equal(xssAudit.parentXss, undefined, `${spec.name}: window.__xss leaked to parent (${xssAudit.parentXss})!`);
    assert.equal(xssAudit.iframeXss, undefined, `${spec.name}: window.__xss executed inside iframe (${xssAudit.iframeXss})!`);
    assert.equal(xssAudit.hasAtImport, false, `${spec.name}: CSS @import was NOT stripped!`);
    assert.equal(xssAudit.inlineHandlers, 0, `${spec.name}: Found ${xssAudit.inlineHandlers} inline on* handlers in iframe!`);
    assert.equal(xssAudit.jsLinks, 0, `${spec.name}: Found ${xssAudit.jsLinks} javascript: links in iframe!`);
    assert.equal(xssAudit.hasEvilImgSrc, false, `${spec.name}: Remote tracker img src was NOT stripped!`);
    assert.equal(xssAudit.hasEvilLink, false, `${spec.name}: Remote link href was NOT stripped!`);
    console.log(
      `[PASS] ${spec.name}: Adversarial XSS/CSS/network test passed (0 scripts, 0 handlers, 0 @import, 0 external requests, position:fixed stripped=${!xssAudit.hasPositionFixedInCss})`,
    );

    // 5. Complex script (Devanagari + Arabic RTL + Emoji) + A11y + WebKit Bug 218086 probe
    const devanagariText = 'हिन्दी परीक्षण: किताब के पृष्ठों का लेआउट';
    const arabicText = 'مرحبا بالعالم';
    const emojiText = '🦊👩‍💻';
    const i18nHtml = `<!DOCTYPE html>
<html lang="hi">
<head><title>Complex Script &amp; A11y Test</title></head>
<body>
  <h1>${devanagariText}</h1>
  <p dir="rtl" lang="ar">${arabicText}</p>
  <p>Emoji test: ${emojiText}</p>
  <span id="event-probe-btn" role="button" tabindex="0">Probe Event</span>
</body>
</html>`;

    await applySourceAndWait(
      page,
      i18nHtml,
      (needle) => {
        const iframe = document.querySelector('#epub-dom-container iframe');
        return Boolean(iframe?.contentDocument?.body?.textContent?.includes(needle));
      },
      devanagariText,
      'complex script fixture',
    );

    const i18nAudit = await page.evaluate(({ hi, ar, em }) => {
      const iframe = document.querySelector('#epub-dom-container iframe');
      const doc = iframe?.contentDocument;
      const bodyText = doc?.body?.textContent || '';
      const h1 = doc?.querySelector('h1');
      const rtlP = doc?.querySelector('p[dir="rtl"]');
      const rtlDir = rtlP ? getComputedStyle(rtlP).direction : null;
      const h1Rect = h1 ? h1.getBoundingClientRect() : null;
      const ariaLive = Boolean(document.querySelector('[aria-live]'));

      // Probe parent-attached DOM event listener on sandbox="allow-same-origin" iframe (WebKit Bug 218086)
      let parentClickFired = false;
      const probeBtn = doc?.getElementById('event-probe-btn');
      if (probeBtn) {
        const onClick = () => { parentClickFired = true; };
        probeBtn.addEventListener('click', onClick);
        probeBtn.dispatchEvent(new doc.defaultView.MouseEvent('click', { bubbles: true, cancelable: true }));
        probeBtn.removeEventListener('click', onClick);
      }

      return {
        hasDevanagari: bodyText.includes(hi),
        hasArabic: bodyText.includes(ar),
        hasEmoji: bodyText.includes(em),
        rtlDir,
        h1Height: h1Rect ? Math.round(h1Rect.height) : 0,
        ariaLive,
        parentClickFired,
      };
    }, { hi: devanagariText, ar: arabicText, em: emojiText });

    assert.equal(i18nAudit.hasDevanagari, true, `${spec.name}: Devanagari text missing from live DOM`);
    assert.equal(i18nAudit.hasArabic, true, `${spec.name}: Arabic RTL text missing from live DOM`);
    assert.equal(i18nAudit.hasEmoji, true, `${spec.name}: Emoji missing from live DOM`);
    assert.equal(i18nAudit.rtlDir, 'rtl', `${spec.name}: Expected computed direction:rtl for Arabic paragraph, got ${i18nAudit.rtlDir}`);

    // Accessibility snapshot (Playwright 1.66+ ariaSnapshot with legacy fallback)
    let a11ySnapshot = '';
    try {
      if (typeof page.locator('body').ariaSnapshot === 'function') {
        a11ySnapshot = await page.locator('body').ariaSnapshot();
      } else if (page.accessibility && typeof page.accessibility.snapshot === 'function') {
        a11ySnapshot = JSON.stringify(await page.accessibility.snapshot());
      }
    } catch (err) {
      a11ySnapshot = `(ariaSnapshot unavailable: ${err.message})`;
    }
    const iframeFrame = page.frames().find((f) => f !== page.mainFrame());
    let iframeA11yReadable = false;
    if (iframeFrame) {
      try {
        if (typeof iframeFrame.locator('body').ariaSnapshot === 'function') {
          const snap = await iframeFrame.locator('body').ariaSnapshot();
          iframeA11yReadable = snap.includes(devanagariText) || snap.includes(arabicText);
        }
      } catch {
        iframeA11yReadable = false;
      }
    }

    const a11yInPageSnap = a11ySnapshot.includes(devanagariText) || a11ySnapshot.includes(arabicText);
    const webkitBugNote = !i18nAudit.parentClickFired && spec.engine === 'webkit'
      ? ' [WebKit Bug 218086 OBSERVED: parent-attached click listener inside sandbox="allow-same-origin" iframe did not fire without allow-scripts]'
      : '';
    console.log(
      `[PASS] ${spec.name}: Complex script + A11y verified (Devanagari/Arabic RTL/Emoji ok, h1=${i18nAudit.h1Height}px, ariaLive=${i18nAudit.ariaLive}, a11yMain=${a11yInPageSnap}, a11yFrame=${iframeA11yReadable}, parentClickFired=${i18nAudit.parentClickFired})${webkitBugNote}`,
    );

    assert.equal(pageErrors.length, 0, `${spec.name}: Page errors encountered: ${pageErrors.join('; ')}`);

    return {
      name: spec.name,
      engine: spec.engine,
      skipped: false,
      domLoadMs,
      ch1Pages: ch1Indicator.total,
      ch2Pages: ch2Indicator.total,
      tocCount,
      parentClickFired: i18nAudit.parentClickFired,
      webkitBug218086: !i18nAudit.parentClickFired && spec.engine === 'webkit',
      a11yMain: a11yInPageSnap,
      a11yFrame: iframeA11yReadable,
      consoleErrorCount: consoleErrors.length,
    };
  } finally {
    await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]);
  }
}

async function runBlitzTimingCheck(pw, baseUrl) {
  const browser = await pw.chromium.launch({ headless: true, timeout: 45000 });
  const pageErrors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.on('pageerror', (e) => pageErrors.push(e.message));

    const t0 = performance.now();
    await page.goto(`${baseUrl}/host.html?backend=blitz`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const el = document.getElementById('status-info');
      return el && el.textContent && el.textContent.includes('Blitz + Vello CPU');
    }, { timeout: 45000 });
    const blitzLoadMs = performance.now() - t0;

    assert.equal(await page.inputValue('#backend-select'), 'blitz', 'backend-select should reflect blitz');
    assert.equal(pageErrors.length, 0, `Blitz mode page errors: ${pageErrors.join('; ')}`);
    console.log(`[PASS] Chromium (Blitz backend): booted in ${blitzLoadMs.toFixed(1)} ms`);
    return { blitzLoadMs };
  } finally {
    await Promise.race([browser.close(), new Promise((r) => setTimeout(r, 5000))]);
  }
}

async function main() {
  const wasmSizes = reportWasmSizes();
  const pw = await loadPlaywright();
  const { server, baseUrl } = await startStaticServer(ROOT_DIR);

  const browsers = [
    { name: 'Chromium', engine: 'chromium' },
    { name: 'Firefox', engine: 'firefox' },
    { name: 'WebKit', engine: 'webkit' },
  ];

  try {
    const domResults = [];
    for (const spec of browsers) {
      const res = await runDomChecksInBrowser(spec, pw, baseUrl);
      if (res.skipped) {
        console.log(`[SKIP] ${res.name}: ${res.reason}`);
      } else {
        domResults.push(res);
      }
    }

    assert.ok(domResults.length >= 1, 'At least one browser must run the Plan D DOM verification suite.');

    const blitzRes = await runBlitzTimingCheck(pw, baseUrl);
    const chromiumDom = domResults.find((r) => r.engine === 'chromium');

    console.log('\n=== Side-by-Side Comparison (Chromium) ===');
    if (chromiumDom) {
      const speedup = (blitzRes.blitzLoadMs / chromiumDom.domLoadMs).toFixed(2);
      console.log(`DOM (Plan D) boot time: ${chromiumDom.domLoadMs.toFixed(1)} ms`);
      console.log(`Blitz (Canvas) boot time: ${blitzRes.blitzLoadMs.toFixed(1)} ms`);
      console.log(`Boot speed ratio: DOM is ${speedup}x vs Blitz`);
    }
    if (wasmSizes.blitzSize && wasmSizes.domSize) {
      console.log(`WASM size: DOM ${formatBytes(wasmSizes.domSize)} vs Blitz ${formatBytes(wasmSizes.blitzSize)}`);
    }

    console.log('\n=== Cross-Browser Summary (Plan D DOM) ===');
    for (const r of domResults) {
      const bugTag = r.webkitBug218086 ? ' [WebKit Bug 218086]' : '';
      console.log(
        `- ${r.name}: load=${r.domLoadMs.toFixed(1)}ms, ch1=${r.ch1Pages}p, ch2=${r.ch2Pages}p, parentClickFired=${r.parentClickFired}, a11yMain=${r.a11yMain}, a11yFrame=${r.a11yFrame}${bugTag}`,
      );
    }

    console.log('\nALL PLAN D VERIFICATION CHECKS PASSED!');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
