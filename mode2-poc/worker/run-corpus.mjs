import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initDomWasm, { EpubDomCore } from '../../pkg/dom/epub_dom.js';

/**
 * Stages real official W3C/IDPF EPUB 3 sample books + synthetic fixtures using
 * our ALREADY-COMPILED Rust/WASM `epub-core` (`pkg/dom/epub_dom_bg.wasm` — 181 KB!),
 * adds IDPF/Adobe font de-obfuscation (W3C EPUB 3.3 §Font Obfuscation),
 * and drives `mode2-poc/worker/render-book.mjs` (pinned chrome-headless-shell).
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const CORPUS_DIR = path.join(ROOT_DIR, 'mode2-poc', 'corpus');
const ARTIFACTS_DIR = path.join(ROOT_DIR, 'mode2-poc', 'artifacts');
const FIXTURES_DIR = path.join(ROOT_DIR, 'mode2-poc', 'worker', 'fixtures');
const SAMPLES_DIR = path.join(ROOT_DIR, 'samples');

const IDPF_ALG = 'http://www.idpf.org/2008/embedding';
const ADOBE_ALG = 'http://ns.adobe.com/pdf/enc#RC';

function extractUniqueId(opfXml) {
  const m = /unique-identifier\s*=\s*["']([^"']+)["']/i.exec(opfXml);
  if (m) {
    const idName = m[1].trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<[^>]*identifier[^>]*\\bid\\s*=\\s*["']${idName}["'][^>]*>([^<]+)<`, 'i');
    const dm = re.exec(opfXml);
    if (dm) return dm[1].trim();
  }
  const any = /<[^>]*identifier[^>]*>([^<]+)</i.exec(opfXml);
  return any ? any[1].trim() : '';
}

function parseEncryptionXml(xml) {
  const map = new Map();
  const blocks = xml.match(/<[^>]*EncryptedData[\s\S]*?<\/[^>]*EncryptedData>/gi) || [];
  for (const b of blocks) {
    const alg = /Algorithm\s*=\s*["']([^"']+)["']/i.exec(b)?.[1] || '';
    const uri = /URI\s*=\s*["']([^"']+)["']/i.exec(b)?.[1]?.replace(/^\/+/, '') || '';
    if (alg && uri) map.set(uri, alg);
  }
  return map;
}

function deobfuscateIdpf(bytes, uniqueId) {
  const stripped = uniqueId.replace(/[ \t\r\n]+/g, '');
  const digest = crypto.createHash('sha1').update(stripped, 'utf8').digest();
  const out = Buffer.from(bytes);
  const limit = Math.min(out.length, 1040);
  for (let i = 0; i < limit; i++) out[i] ^= digest[i % 20];
  return out;
}

function deobfuscateAdobe(bytes, uuidStr) {
  const hex = uuidStr.replace(/^urn:uuid:/i, '').replace(/[-\s]+/g, '');
  if (hex.length !== 32) return Buffer.from(bytes);
  const key = Buffer.from(hex, 'hex');
  const out = Buffer.from(bytes);
  const limit = Math.min(out.length, 1024);
  for (let i = 0; i < limit; i++) out[i] ^= key[i % 16];
  return out;
}

function parseFxlViewport(html) {
  const metas = html.match(/<meta[^>]*viewport[^>]*>/gi) || [];
  for (const tag of metas) {
    const w = /width\s*=\s*["']?(\d+)/i.exec(tag)?.[1];
    const h = /height\s*=\s*["']?(\d+)/i.exec(tag)?.[1];
    if (w && h && Number(w) > 0 && Number(h) > 0) {
      return { width: Number(w), height: Number(h) };
    }
  }
  return null;
}

function stripScripts(html) {
  return html.replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<script\b[^>]*\/?>/gi, '');
}

function sanitizeInlineStyles(html, core) {
  return html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, open, css, close) => {
    return `${open}${core.sanitize_css(css)}${close}`;
  });
}

function assembleHtml(rawHtml, core, { width, height, isFxl, dir }) {
  let clean = sanitizeInlineStyles(stripScripts(rawHtml), core);
  const css = isFxl
    ? `@page{size:${width}px ${height}px;margin:0}html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:hidden;box-sizing:border-box}*{animation:none!important;transition:none!important}`
    : `@page{size:${width}px ${height}px;margin:0}html,body{margin:0;background:#fcfaf5;color:#18181b;box-sizing:border-box}h1,h2,h3,h4,h5,h6{break-after:avoid}p,li{widows:2;orphans:2}figure,img,svg,pre,blockquote,tr{break-inside:avoid}thead{display:table-header-group}img,svg{max-width:100%;height:auto}*{animation:none!important;transition:none!important}`;
  const styleTag = `<style id="prepag-page-css">${css}</style>`;
  if (/<\/head>/i.test(clean)) return clean.replace(/<\/head>/i, `${styleTag}</head>`);
  return `<!DOCTYPE html><html dir="${dir}"><head><meta charset="utf-8"/>${styleTag}</head><body>${clean}</body></html>`;
}

function stageEpubWithCore(core, epubPath, outDir, maxChapters) {
  const stagedDir = path.join(outDir, 'staged');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(stagedDir, { recursive: true });

  const zipBytes = fs.readFileSync(epubPath);
  const meta = core.open_epub(new Uint8Array(zipBytes));
  const opfXml = new TextDecoder().decode(core.get_entry_bytes(meta.opfPath));
  const uniqueId = extractUniqueId(opfXml) || meta.title || '';
  const opfIsFxl = /pre-paginated/i.test(opfXml);

  let encMap = new Map();
  try {
    const encXml = new TextDecoder().decode(core.get_entry_bytes('META-INF/encryption.xml'));
    encMap = parseEncryptionXml(encXml);
  } catch {
    // no encryption.xml
  }

  let obfCount = 0;
  const warnings = [...(meta.warnings || [])];

  // Extract non-HTML resources preserving relative paths (CSS sanitized, IDPF/Adobe fonts de-obfuscated!)
  for (const item of meta.manifest || []) {
    const mt = (item.mediaType || '').toLowerCase();
    if (mt.includes('xhtml') || mt.includes('html')) continue;
    let raw;
    try {
      raw = core.get_entry_bytes(item.href);
    } catch {
      warnings.push(`Missing resource: ${item.href}`);
      continue;
    }
    const alg = encMap.get(item.href);
    let outBytes = Buffer.from(raw);
    if (alg === IDPF_ALG) {
      outBytes = deobfuscateIdpf(outBytes, uniqueId);
      obfCount++;
    } else if (alg === ADOBE_ALG) {
      outBytes = deobfuscateAdobe(outBytes, uniqueId);
      obfCount++;
    } else if (alg) {
      warnings.push(`Rejected DRM resource ${item.href}: ${alg}`);
      continue;
    }
    if (mt.includes('css') || item.href.toLowerCase().endsWith('.css')) {
      outBytes = Buffer.from(core.sanitize_css(outBytes.toString('utf8')), 'utf8');
    }
    const dest = path.join(stagedDir, item.href);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, outBytes);
  }

  // Pick representative readable chapters (skip tiny cover/toc if needed? Keep real spine order!)
  const spine = (meta.spine || []).slice(0, maxChapters);
  const chapters = [];
  for (let i = 0; i < spine.length; i++) {
    const sp = spine[i];
    if (encMap.has(sp.href)) {
      warnings.push(`Skipped encrypted spine: ${sp.href}`);
      continue;
    }
    let rawText;
    try {
      rawText = new TextDecoder().decode(core.get_entry_bytes(sp.href));
    } catch {
      continue;
    }
    const fxlDims = parseFxlViewport(rawText);
    const isFxl = opfIsFxl || Boolean(fxlDims);
    const width = fxlDims?.width || 520;
    const height = fxlDims?.height || 680;
    const lowerHref = sp.href.toLowerCase();

    let finalDoc;
    let outRel;
    if (lowerHref.endsWith('.svg')) {
      outRel = sp.href.slice(0, -4) + '.html';
      finalDoc = `<!DOCTYPE html><html dir="${meta.dir}"><head><meta charset="utf-8"/><style>@page{size:${width}px ${height}px;margin:0}html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:hidden;background:#fff}svg{width:100%;height:100%}</style></head><body>${stripScripts(rawText)}</body></html>`;
    } else {
      outRel = lowerHref.endsWith('.xhtml') ? sp.href.slice(0, -6) + '.html' : sp.href;
      finalDoc = assembleHtml(rawText, core, { width, height, isFxl, dir: meta.dir || 'ltr' });
    }
    const dest = path.join(stagedDir, outRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, finalDoc, 'utf8');
    const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(rawText);
    chapters.push({
      id: sp.idref,
      sourceHref: sp.href,
      stagedFile: `staged/${outRel.replace(/\\/g, '/')}`,
      layout: isFxl ? 'pre-paginated' : 'reflowable',
      dir: meta.dir || 'ltr',
      widthPx: width,
      heightPx: height,
      title: titleMatch ? titleMatch[1].trim() : `Section ${i + 1}`,
    });
  }

  core.close_epub();
  fs.writeFileSync(
    path.join(outDir, 'staged-manifest.json'),
    JSON.stringify({
      title: meta.title || path.basename(epubPath, '.epub'),
      language: meta.language || '',
      dir: meta.dir || 'ltr',
      isEpub: true,
      chapters,
      obfuscatedFontsDecoded: obfCount,
      warnings,
    }, null, 2),
  );
  return { chapters: chapters.length, obfCount, layout: opfIsFxl ? 'pre-paginated' : 'reflowable', dir: meta.dir || 'ltr', warnings: warnings.length };
}

function stageDir(core, srcDir, outDir, title) {
  const stagedDir = path.join(outDir, 'staged');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(stagedDir, { recursive: true });
  const files = fs.readdirSync(srcDir).sort();
  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    if (['.css', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.woff', '.woff2', '.ttf'].includes(ext)) {
      if (ext === '.css') {
        const css = fs.readFileSync(path.join(srcDir, f), 'utf8');
        fs.writeFileSync(path.join(stagedDir, f), core.sanitize_css(css), 'utf8');
      } else {
        fs.copyFileSync(path.join(srcDir, f), path.join(stagedDir, f));
      }
    }
  }
  const chapters = [];
  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    if (!['.xhtml', '.html', '.htm'].includes(ext)) continue;
    const raw = fs.readFileSync(path.join(srcDir, f), 'utf8');
    const fxl = parseFxlViewport(raw);
    const isFxl = Boolean(fxl);
    const width = fxl?.width || 520;
    const height = fxl?.height || 680;
    const dir = /dir\s*=\s*["']rtl["']/i.test(raw) ? 'rtl' : 'ltr';
    const outName = `${path.basename(f, ext)}.html`;
    fs.writeFileSync(
      path.join(stagedDir, outName),
      assembleHtml(raw, core, { width, height, isFxl, dir }),
      'utf8',
    );
    const tm = /<title[^>]*>([^<]+)<\/title>/i.exec(raw);
    chapters.push({
      id: path.basename(f, ext),
      sourceHref: f,
      stagedFile: `staged/${outName}`,
      layout: isFxl ? 'pre-paginated' : 'reflowable',
      dir,
      widthPx: width,
      heightPx: height,
      title: tm ? tm[1].trim() : f,
    });
  }
  fs.writeFileSync(
    path.join(outDir, 'staged-manifest.json'),
    JSON.stringify({ title, language: 'en', dir: 'ltr', isEpub: false, chapters, obfuscatedFontsDecoded: 0, warnings: [] }, null, 2),
  );
  return { chapters: chapters.length, obfCount: 0, layout: 'mixed', dir: 'ltr', warnings: 0 };
}

function runRender(outDir, bookId, maxChapters = 2, maxPagesPerChapter = 3) {
  const res = spawnSync(
    process.execPath,
    [
      path.join(__dirname, 'render-book.mjs'),
      '--staged', outDir,
      '--out', outDir,
      '--bookId', bookId,
      '--maxChapters', String(maxChapters),
      '--maxPagesPerChapter', String(maxPagesPerChapter),
    ],
    { stdio: 'inherit' },
  );
  if (res.status !== 0) throw new Error(`render-book.mjs failed for ${bookId} (exit ${res.status})`);
}

async function main() {
  const wasmBytes = fs.readFileSync(path.join(ROOT_DIR, 'pkg', 'dom', 'epub_dom_bg.wasm'));
  await initDomWasm(wasmBytes);
  const core = new EpubDomCore();
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

  // Curated cross-layout matrix: ALL major real-world EPUB layouts + our Plan D divergence fixtures!
  const jobs = [
    { id: 'repo-samples', kind: 'dir', path: SAMPLES_DIR, title: 'Repo Samples (ch1 + ch2)', maxCh: 2, maxPg: 4 },
    { id: 'fx-devanagari-fxl', kind: 'dir', path: FIXTURES_DIR, title: 'Devanagari h1 + Arabic + Emoji + FXL Mock', maxCh: 2, maxPg: 2 },
    { id: 'idpf-moby-dick', kind: 'epub', file: 'moby-dick.epub', maxCh: 2, maxPg: 2 },
    { id: 'idpf-accessible-epub3', kind: 'epub', file: 'accessible_epub_3.epub', maxCh: 2, maxPg: 2 },
    { id: 'idpf-linear-algebra-mathml', kind: 'epub', file: 'linear-algebra.epub', maxCh: 2, maxPg: 2 },
    { id: 'idpf-hefty-water-switch', kind: 'epub', file: 'hefty-water.epub', maxCh: 2, maxPg: 2 },
    { id: 'idpf-arabic-rtl', kind: 'epub', file: 'regime-anticancer-arabic.epub', maxCh: 2, maxPg: 2 },
    { id: 'idpf-hebrew-rtl', kind: 'epub', file: 'israelsailing.epub', maxCh: 2, maxPg: 2 },
    { id: 'idpf-mahabharata-devanagari', kind: 'epub', file: 'mahabharata.epub', maxCh: 2, maxPg: 2 },
    { id: 'idpf-wasteland-obf-font', kind: 'epub', file: 'wasteland-woff-obf.epub', maxCh: 2, maxPg: 2 },
    { id: 'idpf-page-blanche-fxl', kind: 'epub', file: 'page-blanche.epub', maxCh: 2, maxPg: 1 },
    { id: 'idpf-svg-in-spine', kind: 'epub', file: 'svg-in-spine.epub', maxCh: 2, maxPg: 1 },
    { id: 'idpf-kids-media-query', kind: 'epub', file: 'childrens-media-query.epub', maxCh: 2, maxPg: 2 },
    { id: 'idpf-haruko-fxl-manga', kind: 'epub', file: 'haruko-html-jpeg.epub', maxCh: 2, maxPg: 1 },
  ];

  const report = [];
  for (const job of jobs) {
    const outDir = path.join(ARTIFACTS_DIR, job.id);
    try {
      let st;
      if (job.kind === 'dir') {
        st = stageDir(core, job.path, outDir, job.title);
      } else {
        const epubPath = path.join(CORPUS_DIR, job.file);
        if (!fs.existsSync(epubPath)) {
          console.log(`[SKIP] ${job.id}: ${job.file} not found`);
          continue;
        }
        st = stageEpubWithCore(core, epubPath, outDir, job.maxCh);
      }
      runRender(outDir, job.id, job.maxCh, job.maxPg);
      const bm = JSON.parse(fs.readFileSync(path.join(outDir, 'book-manifest.json'), 'utf8'));
      report.push({
        id: job.id,
        layout: st.layout,
        dir: st.dir,
        pages: bm.pageCount,
        obfFonts: st.obfCount,
        blockedRemote: bm.engine.blockedRemoteRequests,
        pdfKB: Math.round((bm.artifacts.pdfBytes || 0) / 1024),
        ms: bm.engine.renderMs,
        status: 'PASS',
      });
    } catch (err) {
      console.error(`[FAIL] ${job.id}:`, err.message);
      report.push({ id: job.id, status: 'FAIL', error: err.message });
    }
  }

  console.log('\n=== MODE 2 CORPUS PRE-PAGINATION REPORT ===');
  for (const r of report) console.log(JSON.stringify(r));
  fs.writeFileSync(path.join(ARTIFACTS_DIR, 'corpus-report.json'), JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
