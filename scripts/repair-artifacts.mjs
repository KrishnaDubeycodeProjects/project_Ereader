#!/usr/bin/env node
/**
 * Repairs and normalizes all pre-paginated book artifacts in mode2-poc/artifacts/:
 *  1. Merges every pages/NNNN.pdf in manifest order into book.tagged.pdf with fixed SOURCE_DATE_EPOCH.
 *  2. Verifies merged PDF page count === manifest.pageCount.
 *  3. Computes & persists sha256Pdf + bytesPdf on every page entry, plus pdfPageCount on root & artifacts.
 *  4. Atomically rewrites book.tagged.pdf and book-manifest.json (tmp + rename with Windows retry).
 *  5. Removes ONLY unreferenced legacy non-.thumb.webp .webp files in pages/.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_ARTIFACTS_DIR = path.join(ROOT_DIR, 'mode2-poc', 'artifacts');

const requireFromMode2 = createRequire(new URL('../mode2-poc/package.json', import.meta.url));
const { PDFDocument } = requireFromMode2('pdf-lib');

const REFERENCED_PAGE_KEYS = [
  'thumb',
  'webp1x',
  'webp2x',
  'tile1x',
  'tile2x',
  'tile3x',
  'tile4x',
  'pagePdf',
  'chapterPdf',
  'text',
  'forms',
];

function isInsideDir(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseSourceDateEpoch() {
  const raw = process.env.SOURCE_DATE_EPOCH;
  const epochStr = raw !== undefined && raw !== '' && /^\d+$/.test(String(raw).trim())
    ? String(raw).trim()
    : '1700000000';
  return new Date(Number(epochStr) * 1000);
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  const arr = new Int32Array(buf);
  Atomics.wait(arr, 0, 0, ms);
}

function writeFileAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  const tmpName = `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  fs.writeFileSync(tmpPath, data);
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
        sleepSync(25 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup failure */ }
  throw lastErr;
}

async function repairArtifacts(artifactsDir = DEFAULT_ARTIFACTS_DIR) {
  const realArtifacts = fs.realpathSync(path.resolve(artifactsDir));
  const epochDate = parseSourceDateEpoch();

  const summary = {
    booksScanned: 0,
    rebuiltBookPdfs: 0,
    pdfCountMismatches: 0,
    pagesHashed: 0,
    orphanWebpsRemoved: 0,
  };

  const entries = fs.readdirSync(realArtifacts, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.staging-') || entry.name.startsWith('.bak-')) continue;

    const bookDir = path.join(realArtifacts, entry.name);
    let realBookDir;
    try {
      realBookDir = fs.realpathSync(bookDir);
    } catch {
      continue;
    }
    if (!isInsideDir(realArtifacts, realBookDir)) continue;

    const manifestPath = path.join(realBookDir, 'book-manifest.json');
    if (!fs.existsSync(manifestPath)) continue;

    summary.booksScanned++;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const pages = Array.isArray(manifest.pages) ? manifest.pages : [];
    const referencedRel = new Set();

    const mergedDoc = await PDFDocument.create();
    mergedDoc.setCreationDate(epochDate);
    mergedDoc.setModificationDate(epochDate);

    let missingPagePdf = false;
    for (let i = 0; i < pages.length; i++) {
      const pg = pages[i];
      for (const k of REFERENCED_PAGE_KEYS) {
        if (typeof pg[k] === 'string' && pg[k]) {
          referencedRel.add(pg[k].replace(/\\/g, '/'));
        }
      }

      const relPdf = typeof pg.pagePdf === 'string' && pg.pagePdf
        ? pg.pagePdf.replace(/\\/g, '/')
        : `pages/${pg.id || String(i + 1).padStart(4, '0')}.pdf`;
      const absPdf = path.resolve(realBookDir, relPdf);
      if (!isInsideDir(realBookDir, absPdf) || !fs.existsSync(absPdf)) {
        missingPagePdf = true;
        console.error(`[REPAIR ERROR] ${entry.name}: missing page PDF ${relPdf}`);
        continue;
      }

      const pageBuf = fs.readFileSync(absPdf);
      pg.sha256Pdf = sha256Hex(pageBuf);
      pg.bytesPdf = pageBuf.byteLength;
      summary.pagesHashed++;

      const srcDoc = await PDFDocument.load(pageBuf);
      const srcPageIdx = Math.max(0, (Number(pg.chapterPdfPage) || 1) - 1);
      const [copied] = await mergedDoc.copyPages(srcDoc, [Math.min(srcPageIdx, srcDoc.getPageCount() - 1)]);
      mergedDoc.addPage(copied);
    }

    const mergedCount = mergedDoc.getPageCount();
    const expectedCount = Number.isInteger(manifest.pageCount) ? manifest.pageCount : pages.length;
    if (missingPagePdf || mergedCount !== expectedCount) {
      summary.pdfCountMismatches++;
      console.error(`[REPAIR MISMATCH] ${entry.name}: merged=${mergedCount} expected=${expectedCount}`);
    }

    if (mergedCount > 0) {
      const outPdfBytes = await mergedDoc.save();
      const taggedPdfPath = path.join(realBookDir, 'book.tagged.pdf');
      writeFileAtomic(taggedPdfPath, Buffer.from(outPdfBytes));
      summary.rebuiltBookPdfs++;

      manifest.artifacts = {
        ...(manifest.artifacts || {}),
        pdf: manifest.artifacts?.pdf || 'book.tagged.pdf',
        pdfBytes: outPdfBytes.byteLength,
        pdfPageCount: mergedCount,
      };
      manifest.pdfPageCount = mergedCount;
    }

    writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2));

    // Delete ONLY unreferenced legacy non-.thumb.webp .webp files in pages/
    const pagesDir = path.join(realBookDir, 'pages');
    if (fs.existsSync(pagesDir) && fs.statSync(pagesDir).isDirectory()) {
      const realPagesDir = fs.realpathSync(pagesDir);
      if (isInsideDir(realBookDir, realPagesDir)) {
        for (const fname of fs.readdirSync(realPagesDir)) {
          const lower = fname.toLowerCase();
          if (!lower.endsWith('.webp')) continue;
          if (lower.endsWith('.thumb.webp')) continue;
          if (referencedRel.has(`pages/${fname}`)) continue;
          const target = path.join(realPagesDir, fname);
          if (!isInsideDir(realPagesDir, target)) continue;
          const st = fs.lstatSync(target);
          if (st.isFile() && !st.isSymbolicLink()) {
            fs.unlinkSync(target);
            summary.orphanWebpsRemoved++;
          }
        }
      }
    }
  }

  console.log(JSON.stringify(summary));
  if (summary.pdfCountMismatches > 0) {
    process.exitCode = 1;
  }
}

repairArtifacts().catch((err) => {
  console.error('[REPAIR FAILED]', err);
  process.exit(1);
});
