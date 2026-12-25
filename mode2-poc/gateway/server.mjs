import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import initDomWasm, {
  EpubDomCore,
  mode2_grade_responses as wasmGradeResponses,
  mode2_merge_contiguous_rects as wasmMergeRects,
  mode2_sm2_review as wasmSm2Review,
  mode2_validate_copy_quota as wasmValidateCopyQuota,
} from '../../pkg/dom/epub_dom.js';

let gatewayWasmReady = false;
try {
  const wasmPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'pkg', 'dom', 'epub_dom_bg.wasm');
  if (fs.existsSync(wasmPath)) {
    await initDomWasm({ module_or_path: fs.readFileSync(wasmPath) });
    gatewayWasmReady = true;
  }
} catch (err) {
  console.warn('[GATEWAY] Rust/WASM init fallback to JS:', err?.message || err);
}

/**
 * Mode 2 Local Authenticated Streaming Gateway (Hardened):
 * - Strict static file allowlist (blocks dotfiles, traversal, artifacts/, corpus/, data/)
 * - Rejects any /books/:id/... path containing private/ even if HMAC-signed
 * - Body size cap (64 KiB -> 413), Origin vs Host CSRF check on mutating /api/* routes (403)
 * - Persistent atomic JSON state store (sessions, progress, annotations, responses, flashcards, playlists)
 * - HMAC-SHA256 short-lived signed URLs (?exp=...&sig=...) with HTTP 206 Range streaming
 * - Server-tracked copy quota (safe integer validation, GET /quota, enforced on /events/copy & /export)
 * - Unicode NFC literal substring search over server-only search-index.json
 * - Conflict-safe annotation sync (rev + seq + tombstones)
 * - Workbook form response storage & server-side grading against private/answer-key.json
 * - Built-in offline dictionary, SM-2 flashcards, watermarked export, entitlement-checked playlists
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const DEFAULT_ARTIFACTS_DIR = path.join(ROOT_DIR, 'mode2-poc', 'artifacts');
const DEFAULT_DATA_FILE = path.join(ROOT_DIR, 'mode2-poc', 'data', 'state.json');
const PORT = Number(process.env.PORT || 4173);
const OPEN_KFX_URL = String(process.env.OPEN_KFX_URL || 'http://127.0.0.1:4192').replace(/\/+$/, '');
const DEFAULT_TTL_SEC = Number(process.env.GATEWAY_TTL_SEC || 300);
const MAX_BODY_BYTES = 64 * 1024;
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 64 * 1024 * 1024);
const MAX_SEARCH_MATCHES = 100;
const MAX_GRADE_ATTEMPTS = 20;
const MAX_RESPONSE_FIELDS = 500;
const MAX_RESPONSE_STR_LEN = 10 * 1024;
const DEFAULT_RATE_UPLOAD_PER_MIN = Number(process.env.RATE_UPLOAD_PER_MIN || 10);
const DEFAULT_RATE_SEARCH_PER_MIN = Number(process.env.RATE_SEARCH_PER_MIN || 120);
const DEFAULT_RATE_COPY_PER_MIN = Number(process.env.RATE_COPY_PER_MIN || 120);
let warnedEphemeralSecret = false;

const PUBLIC = [
  /^host\.html$/,
  /^index\.html$/,
  /^sdk\//,
  /^pkg\//,
  /^samples\//,
  /^mode2-poc\/node_modules\/(perfect-freehand|pdfjs-dist|dompurify)\//,
];

const BOOK_ID_RE = /^[a-zA-Z0-9._-]+$/;
const ANN_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;
const FIELD_ID_RE = /^[a-zA-Z0-9:_.-]{1,80}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogg': 'audio/ogg',
  '.ogv': 'video/ogg',
  '.opus': 'audio/ogg; codecs=opus',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.vtt': 'text/vtt; charset=utf-8',
  '.smil': 'application/smil+xml; charset=utf-8',
};

const MEDIA_EXT_RE = /\.(mp3|m4a|ogg|opus|wav|flac|mp4|m4v|webm|ogv|vtt)$/i;

const DICTIONARY = Object.freeze({
  typography: { pos: 'noun', def: 'The art and technique of arranging type to make written language legible, readable, and visually appealing.' },
  pagination: { pos: 'noun', def: 'The process of dividing digital or printed content into discrete, numbered pages.' },
  deterministic: { pos: 'adj', def: 'Producing the exact same output for a given input and environment on every execution.' },
  rasterization: { pos: 'noun', def: 'Converting vector graphics, fonts, or layout descriptions into a grid of pixels (bitmap).' },
  canvas: { pos: 'noun', def: 'A drawable 2D or 3D rectangular surface used by browsers and rendering engines to paint graphics.' },
  layout: { pos: 'noun', def: 'The geometric computation that assigns exact sizes and positions to boxes, lines, and glyphs.' },
  algorithm: { pos: 'noun', def: 'A finite, step-by-step procedure for solving a problem or performing a computation.' },
  unicode: { pos: 'noun', def: 'The universal character encoding standard representing text across writing systems worldwide.' },
  devanagari: { pos: 'noun', def: 'An abugida script used to write Sanskrit, Hindi, Marathi, Nepali, and related Indic languages.' },
  rendering: { pos: 'noun', def: 'The pipeline that turns document markup and styles into visible pixels on screen or paper.' },
  entropy: { pos: 'noun', def: 'A measure of unpredictability, disorder, or information content in a system or data stream.' },
  glyph: { pos: 'noun', def: 'A specific visual shape or outline representing a character or part of a character in a font.' },
  browser: { pos: 'noun', def: 'Software that fetches, parses, lays out, and displays web documents such as HTML, CSS, and SVG.' },
  wasm: { pos: 'noun', def: 'WebAssembly: a compact, sandboxed binary instruction format that runs near-native code in browsers.' },
  accessibility: { pos: 'noun', def: 'Designing digital content so people using assistive technologies (screen readers, keyboards) can use it fully.' },
  arabic: { pos: 'noun', def: 'A right-to-left cursive script in which glyph shapes change depending on their position within a word.' },
  matrix: { pos: 'noun', def: 'A rectangular array of numbers used in geometry and graphics for transforms such as scaling and rotation.' },
  vector: { pos: 'noun', def: 'Graphics defined by mathematical paths, curves, and points that scale sharply at any resolution.' },
  subset: { pos: 'noun', def: 'A reduced font file containing only the glyphs actually used by a document, lowering transfer size.' },
  font: { pos: 'noun', def: 'A packaged collection of glyphs, metrics, and shaping tables for a particular typeface and weight.' },
  epub: { pos: 'noun', def: 'An open digital book standard packaging XHTML, CSS, SVG, fonts, and metadata in a ZIP container.' },
  reflowable: { pos: 'adj', def: 'Text layout that adapts line breaks and page count dynamically to viewport size and font scale.' },
  rtl: { pos: 'noun', def: 'Right-to-left writing direction used by scripts such as Arabic, Hebrew, Persian, and Urdu.' },
  bidi: { pos: 'noun', def: 'Bidirectional text algorithm handling mixed right-to-left and left-to-right runs on the same line.' },
  annotation: { pos: 'noun', def: 'A reader-created highlight, note, bookmark, shape, or ink stroke anchored to document content.' },
  flashcard: { pos: 'noun', def: 'A prompt-and-answer study card scheduled with spaced repetition to strengthen long-term recall.' },
  workbook: { pos: 'noun', def: 'An interactive publication combining explanatory text with fillable prompts, inputs, and exercises.' },
  html: { pos: 'noun', def: 'HyperText Markup Language, the structural language for web and EPUB document content.' },
  svg: { pos: 'noun', def: 'Scalable Vector Graphics, an XML-based format for resolution-independent two-dimensional drawings.' },
  mathml: { pos: 'noun', def: 'Mathematical Markup Language, an XML standard for encoding mathematical notation semantically.' },
  css: { pos: 'noun', def: 'Cascading Style Sheets, the language describing visual styling, pagination, and layout rules.' },
  pdf: { pos: 'noun', def: 'Portable Document Format, a fixed-layout document format preserving exact page appearance.' },
});

function isSafeBookId(bookId) {
  return (
    typeof bookId === 'string' &&
    BOOK_ID_RE.test(bookId) &&
    !bookId.startsWith('.') &&
    bookId !== '.' &&
    bookId !== '..' &&
    !bookId.includes('..')
  );
}

function isHttpsRequest(req) {
  if (process.env.FORCE_SECURE_COOKIE === '1') return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (isHttpsRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

function timingSafeEqualString(aStr, bStr) {
  if (typeof aStr !== 'string' || typeof bStr !== 'string') return false;
  const a = Buffer.from(aStr, 'utf8');
  const b = Buffer.from(bStr, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractUploadKey(req) {
  const auth = String(req.headers.authorization || '');
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  const hdr = req.headers['x-upload-key'];
  if (typeof hdr === 'string') return hdr.trim();
  return '';
}

function getClientIp(req) {
  if (process.env.TRUST_PROXY === '1') {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff;
  }
  return req.socket?.remoteAddress || 'unknown';
}

function createSlidingRateLimiter(windowMs = 60_000) {
  const buckets = new Map(); // key -> number[] (timestamps in ms)
  return function check(bucketName, ip, maxPerWindow) {
    const limit = Number.isFinite(maxPerWindow) && maxPerWindow > 0 ? Math.floor(maxPerWindow) : 120;
    const now = Date.now();
    const cutoff = now - windowMs;
    const key = `${bucketName}:${ip}`;
    if (buckets.size > 2000) {
      for (const [k, arr] of buckets.entries()) {
        const fresh = arr.filter((t) => t > cutoff);
        if (fresh.length) buckets.set(k, fresh);
        else buckets.delete(k);
      }
    }
    const existing = (buckets.get(key) || []).filter((t) => t > cutoff);
    if (existing.length >= limit) {
      buckets.set(key, existing);
      const oldest = existing[0] || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    existing.push(now);
    buckets.set(key, existing);
    return { allowed: true, retryAfterSec: 0 };
  };
}

function isSafeId(id, re) {
  return typeof id === 'string' && re.test(id) && !UNSAFE_KEYS.has(id);
}

function isInsideDir(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveContainedPath(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, ...segments);
  if (!isInsideDir(resolvedBase, candidate) || !fs.existsSync(candidate)) return null;
  try {
    const realBase = fs.realpathSync(resolvedBase);
    const realCandidate = fs.realpathSync(candidate);
    if (!isInsideDir(realBase, realCandidate)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function safeRmDirInside(baseDir, targetDir) {
  if (!fs.existsSync(targetDir)) return false;
  try {
    const realBase = fs.realpathSync(path.resolve(baseDir));
    const realTarget = fs.realpathSync(path.resolve(targetDir));
    if (!isInsideDir(realBase, realTarget)) return false;
    fs.rmSync(realTarget, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function iterativeDecodePath(rawPath, maxPasses = 3) {
  let cur = String(rawPath || '');
  for (let i = 0; i < maxPasses; i++) {
    let next;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return null;
    }
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function hasDotDotSegment(p) {
  return String(p || '').replace(/\\/g, '/').split('/').some((seg) => seg === '..');
}

function validateCopyQuotaDecision(used, limit, reqChars) {
  if (gatewayWasmReady) {
    return wasmValidateCopyQuota(used, limit, Number(reqChars));
  }
  const n = Number(reqChars);
  const remaining = Math.max(0, limit - used);
  if (!Number.isSafeInteger(n) || n <= 0) {
    return { valid: false, allowed: false, used, limit, remaining, error: 'bad_chars' };
  }
  if (used + n > limit) {
    return { valid: true, allowed: false, used, limit, remaining, error: 'copy_quota_exceeded' };
  }
  const nextUsed = used + n;
  return { valid: true, allowed: true, used: nextUsed, limit, remaining: limit - nextUsed, error: null };
}

function hasForbiddenSegment(relPath) {
  const parts = relPath.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.startsWith('.')) return true;
  }
  return false;
}

function containsPrivateSegment(relPath) {
  return relPath
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => seg.toLowerCase() === 'private');
}

function normalizePosixRel(raw) {
  if (typeof raw !== 'string' || raw.includes('\0') || raw.includes('\\')) return null;
  const trimmed = raw.replace(/^\/+/, '');
  if (!trimmed) return '';
  if (trimmed.split('/').some((seg) => seg === '..' || seg === '.' || seg.startsWith('.'))) {
    return null;
  }
  const normalized = path.posix.normalize(trimmed);
  if (normalized.startsWith('/') || normalized.startsWith('..') || normalized.includes('/../')) {
    return null;
  }
  return normalized;
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

function sendTextError(res, status, errorCode) {
  sendJson(res, status, { error: errorCode });
}

function readBinaryBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        chunks.length = 0;
        const err = new Error('payload_too_large');
        err.status = 413;
        err.code = 'payload_too_large';
        req.resume();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (aborted) return;
      aborted = true;
      reject(err);
    });
  });
}

function slugifyBookId(rawName) {
  const base = String(rawName || 'uploaded-book')
    .replace(/\.epub$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return base || `upload-${crypto.randomBytes(4).toString('hex')}`;
}

function safeDecodeHref(href) {
  const s = String(href || '');
  try { return decodeURIComponent(s); } catch { return s; }
}

function getZipEntryBytesSafe(core, href) {
  try { return core.get_entry_bytes(href); } catch { /* try decoded */ }
  const dec = safeDecodeHref(href);
  if (dec !== href) {
    try { return core.get_entry_bytes(dec); } catch { /* try encoded */ }
  }
  const enc = dec.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  if (enc !== href) {
    try { return core.get_entry_bytes(enc); } catch { /* fall through */ }
  }
  throw new Error(`entry_not_found:${href}`);
}

const IDPF_FONT_ALG = 'http://www.idpf.org/2008/embedding';
const ADOBE_FONT_ALG = 'http://ns.adobe.com/pdf/enc#RC';
const COMPRESSIBLE_RE = /\b(json|javascript|css|html|xml|svg|markdown|wasm)\b/i;

function canGzip(req, contentType, size) {
  return size >= 512
    && COMPRESSIBLE_RE.test(String(contentType || ''))
    && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
}

function extractUniqueId(opfXml) {
  const m = /unique-identifier\s*=\s*["']([^"']+)["']/i.exec(opfXml);
  if (m) {
    const idName = m[1].trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const dm = new RegExp(`<[^>]*identifier[^>]*\\bid\\s*=\\s*["']${idName}["'][^>]*>([^<]+)<`, 'i').exec(opfXml);
    if (dm) return dm[1].trim();
  }
  return /<[^>]*identifier[^>]*>([^<]+)</i.exec(opfXml)?.[1]?.trim() || '';
}

function deobfuscateIdpf(bytes, uniqueId) {
  const digest = crypto.createHash('sha1').update(uniqueId.replace(/[ \t\r\n]+/g, ''), 'utf8').digest();
  const out = Buffer.from(bytes);
  for (let i = 0; i < Math.min(out.length, 1040); i++) out[i] ^= digest[i % 20];
  return out;
}

function deobfuscateAdobe(bytes, uuidStr) {
  const hex = uuidStr.replace(/^urn:uuid:/i, '').replace(/[-\s]+/g, '');
  if (hex.length !== 32) return Buffer.from(bytes);
  const key = Buffer.from(hex, 'hex');
  const out = Buffer.from(bytes);
  for (let i = 0; i < Math.min(out.length, 1024); i++) out[i] ^= key[i % 16];
  return out;
}

function stageUploadedEpub(zipBytes, outDir, maxChapters = 8, opts = {}) {
  if (!gatewayWasmReady) {
    throw new Error('epub_core_wasm_unavailable');
  }
  const core = new EpubDomCore();
  const stagedDir = path.join(outDir, 'staged');
  if (opts.overwrite && opts.artifactsDir && fs.existsSync(outDir)) {
    if (!safeRmDirInside(opts.artifactsDir, outDir)) {
      throw new Error('unsafe_overwrite_target');
    }
  }
  fs.mkdirSync(stagedDir, { recursive: true });
  try {
    const meta = core.open_epub(new Uint8Array(zipBytes));
    const opfXml = new TextDecoder().decode(core.get_entry_bytes(meta.opfPath));
    const uniqueId = extractUniqueId(opfXml) || meta.title || '';
    const opfIsFxl = /pre-paginated/i.test(opfXml);
    const warnings = [...(meta.warnings || [])];
    let obfuscatedFontsDecoded = 0;

    // Check encryption.xml: de-obfuscate IDPF/Adobe fonts, skip DRM-encrypted non-font resources safely
    const encMap = new Map();
    try {
      const encXml = new TextDecoder().decode(core.get_entry_bytes('META-INF/encryption.xml'));
      for (const blk of encXml.match(/<[^>]*EncryptedData[\s\S]*?<\/[^>]*EncryptedData>/gi) || []) {
        const alg = /Algorithm\s*=\s*["']([^"']+)["']/i.exec(blk)?.[1] || '';
        const uri = /URI\s*=\s*["']([^"']+)["']/i.exec(blk)?.[1]?.replace(/^\/+/, '') || '';
        if (alg && uri) {
          encMap.set(uri, alg);
          encMap.set(safeDecodeHref(uri), alg);
        }
      }
    } catch {
      // no encryption.xml
    }

    let totalMediaBytes = 0;
    const mediaRoot = path.join(outDir, 'media');
    for (const item of meta.manifest || []) {
      const mt = (item.mediaType || '').toLowerCase();
      if (mt.includes('xhtml') || mt.includes('html')) continue;
      const decodedHref = safeDecodeHref(item.href);
      const alg = encMap.get(item.href) || encMap.get(decodedHref) || '';
      const normHref = normalizePosixRel(decodedHref);
      if (!normHref || containsPrivateSegment(normHref)) continue;
      let raw;
      try { raw = getZipEntryBytesSafe(core, item.href); } catch { continue; }
      let outBytes = Buffer.from(raw);
      if (alg === IDPF_FONT_ALG) {
        outBytes = deobfuscateIdpf(outBytes, uniqueId);
        obfuscatedFontsDecoded++;
      } else if (alg === ADOBE_FONT_ALG) {
        outBytes = deobfuscateAdobe(outBytes, uniqueId);
        obfuscatedFontsDecoded++;
      } else if (alg) {
        warnings.push(`Skipped encrypted resource: ${item.href}`);
        continue;
      }
      if (mt.includes('css') || normHref.toLowerCase().endsWith('.css')) {
        outBytes = Buffer.from(core.sanitize_css(outBytes.toString('utf8')), 'utf8');
      }
      const dest = path.resolve(stagedDir, normHref);
      if (!isInsideDir(stagedDir, dest)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, outBytes);

      // Preserve safe audio/video/subtitle assets into outDir/media/ for signed HTTP 206 streaming
      if (MEDIA_EXT_RE.test(normHref)) {
        if (totalMediaBytes + outBytes.length <= MAX_UPLOAD_BYTES) {
          const mediaDest = path.resolve(mediaRoot, normHref);
          if (isInsideDir(mediaRoot, mediaDest) && !containsPrivateSegment(normHref)) {
            fs.mkdirSync(path.dirname(mediaDest), { recursive: true });
            fs.writeFileSync(mediaDest, outBytes);
            totalMediaBytes += outBytes.length;
          }
        } else {
          warnings.push(`Skipped oversized media asset: ${normHref}`);
        }
      }
    }

    const manifestById = new Map((meta.manifest || []).map((it) => [it.id, it]));
    const spine = (meta.spine || []).slice(0, maxChapters);
    const chapters = [];
    for (let i = 0; i < spine.length; i++) {
      const sp = spine[i];
      const decodedHref = safeDecodeHref(sp.href);
      if (encMap.has(sp.href) || encMap.has(decodedHref)) {
        warnings.push(`Skipped encrypted spine: ${sp.href}`);
        continue;
      }
      const normHref = normalizePosixRel(decodedHref);
      if (!normHref) continue;
      const lowerNorm = normHref.toLowerCase();
      const spItem = manifestById.get(sp.idref);
      const spMt = (spItem?.mediaType || '').toLowerCase();
      const isSvgSpine = lowerNorm.endsWith('.svg') || spMt === 'image/svg+xml';
      const isBitmapSpine = !isSvgSpine && (/\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(lowerNorm) || spMt.startsWith('image/'));

      let rawBytes;
      try { rawBytes = getZipEntryBytesSafe(core, sp.href); } catch { continue; }

      let finalDoc;
      let outRel;
      let width = 520;
      let height = 680;
      let isFxl = opfIsFxl;
      let hasExplicitViewport = false;
      let title = `Section ${i + 1}`;

      if (isBitmapSpine) {
        // Generalized bitmap-in-spine support (JPEG/PNG/WebP/GIF/AVIF/BMP)
        const imgDest = path.resolve(stagedDir, normHref);
        if (isInsideDir(stagedDir, imgDest)) {
          fs.mkdirSync(path.dirname(imgDest), { recursive: true });
          fs.writeFileSync(imgDest, Buffer.from(rawBytes));
        }
        isFxl = true;
        const imgName = path.posix.basename(normHref).replace(/"/g, '&quot;');
        outRel = normHref.replace(/\.[^.]+$/, '') + '.spine.html';
        finalDoc = `<!DOCTYPE html><html dir="${meta.dir || 'ltr'}"><head><meta charset="utf-8"/><style id="prepag-page-css">@page{size:${width}px ${height}px;margin:0}html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#fff;display:flex;align-items:center;justify-content:center}img{max-width:100%;max-height:100%;width:100%;height:100%;object-fit:contain;display:block}</style></head><body><img src="${imgName}" alt="Page ${i + 1}"/></body></html>`;
      } else if (isSvgSpine) {
        // Generalized SVG-in-spine support: strip XML PI & DOCTYPE, respect viewBox dimensions
        const rawText = new TextDecoder().decode(rawBytes);
        const blockEpubJs = process.env.BLOCK_EPUB_JS === '1';
        let svgClean = rawText
          .replace(/^\s*<\?xml[\s\S]*?\?>\s*/i, '')
          .replace(/<!DOCTYPE[\s\S]*?>\s*/i, '');
        if (blockEpubJs) {
          svgClean = svgClean
            .replace(/<script\b[\s\S]*?<\/script>/gi, '')
            .replace(/<script\b[^>]*\/?>/gi, '')
            .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
        }
        const vb = /viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)/i.exec(svgClean);
        const sw = /<svg[^>]*\bwidth\s*=\s*["']?(\d+)/i.exec(svgClean);
        const sh = /<svg[^>]*\bheight\s*=\s*["']?(\d+)/i.exec(svgClean);
        if (vb && Number(vb[1]) > 0 && Number(vb[2]) > 0) {
          width = Math.round(Number(vb[1]));
          height = Math.round(Number(vb[2]));
          hasExplicitViewport = true;
        } else if (sw && sh && Number(sw[1]) > 0 && Number(sh[1]) > 0) {
          width = Number(sw[1]);
          height = Number(sh[1]);
          hasExplicitViewport = true;
        }
        isFxl = true;
        outRel = normHref.replace(/\.[^.]+$/, '') + '.spine.html';
        finalDoc = `<!DOCTYPE html><html dir="${meta.dir || 'ltr'}"><head><meta charset="utf-8"/><style id="prepag-page-css">@page{size:${width}px ${height}px;margin:0}html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:hidden;background:#fff}svg{width:100%;height:100%;display:block}</style></head><body>${svgClean}</body></html>`;
      } else {
        const rawText = new TextDecoder().decode(rawBytes);
        const vpMeta = rawText.match(/<meta[^>]*viewport[^>]*>/i)?.[0] || '';
        const fw = /width\s*=\s*["']?(\d+)/i.exec(vpMeta)?.[1];
        const fh = /height\s*=\s*["']?(\d+)/i.exec(vpMeta)?.[1];
        const validExplicitVp = Boolean(fw && fh && Number(fw) >= 200 && Number(fh) >= 200);
        hasExplicitViewport = validExplicitVp;
        isFxl = opfIsFxl || validExplicitVp;
        width = validExplicitVp ? Number(fw) : 520;
        height = validExplicitVp ? Number(fh) : 680;
        const blockEpubJs = process.env.BLOCK_EPUB_JS === '1';
        const rawClean = blockEpubJs
          ? rawText
            .replace(/<script\b[\s\S]*?<\/script>/gi, '')
            .replace(/<script\b[^>]*\/?>/gi, '')
          : rawText;
        const clean = rawClean
          .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, o, css, c) => `${o}${core.sanitize_css(css)}${c}`);
        const pageCss = isFxl
          ? `@page{size:${width}px ${height}px;margin:0}html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:hidden;box-sizing:border-box}*{animation:none!important;transition:none!important}`
          : `@page{size:${width}px ${height}px;margin:0}html,body{margin:0;background:#fcfaf5;color:#18181b;box-sizing:border-box}h1,h2,h3,h4,h5,h6{break-after:avoid}p,li{widows:2;orphans:2}figure,img,svg,pre,blockquote,tr{break-inside:avoid}thead{display:table-header-group}img,svg{max-width:100%;height:auto}*{animation:none!important;transition:none!important}`;
        const styleTag = `<style id="prepag-page-css">${pageCss}</style>`;
        // Normalize ALL spine extensions (.xhtml, .xml, .htm, .html) to .html so Chrome always parses HTMLElement + .style!
        outRel = /\.(xhtml|xml|htm)$/i.test(lowerNorm)
          ? normHref.replace(/\.(xhtml|xml|htm)$/i, '.html')
          : normHref;
        // Strip <?xml ...?> processing instruction so Chrome uses HTML5 parsing cleanly
        const htmlClean = clean.replace(/^\s*<\?xml[\s\S]*?\?>\s*/i, '');
        finalDoc = /<\/head>/i.test(htmlClean)
          ? htmlClean.replace(/<\/head>/i, `${styleTag}</head>`)
          : `<!DOCTYPE html><html dir="${meta.dir || 'ltr'}"><head><meta charset="utf-8"/>${styleTag}</head><body>${htmlClean}</body></html>`;
        const tm = /<title[^>]*>([^<]+)<\/title>/i.exec(rawText);
        if (tm) title = tm[1].trim();
      }
      const dest = path.resolve(stagedDir, outRel);
      if (!isInsideDir(stagedDir, dest)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, finalDoc, 'utf8');
      chapters.push({
        id: sp.idref,
        sourceHref: sp.href,
        stagedFile: `staged/${outRel.replace(/\\/g, '/')}`,
        layout: isFxl ? 'pre-paginated' : 'reflowable',
        dir: meta.dir || 'ltr',
        widthPx: width,
        heightPx: height,
        title,
        hasExplicitViewport,
        isBitmapSpine,
      });
    }

    // FXL Viewport Inheritance: if >= 50% of spine chapters are pre-paginated with explicit viewports,
    // inherit the dominant FXL (widthPx, heightPx) onto cover/title chapters that omitted viewport metadata.
    const explicitFxlChapters = chapters.filter(
      (c) => c.layout === 'pre-paginated' && c.hasExplicitViewport && c.widthPx >= 200 && c.heightPx >= 200,
    );
    if (chapters.length > 0 && explicitFxlChapters.length * 2 >= chapters.length) {
      const vpCounts = new Map();
      for (const c of explicitFxlChapters) {
        const key = `${c.widthPx}x${c.heightPx}`;
        vpCounts.set(key, (vpCounts.get(key) || 0) + 1);
      }
      let bestKey = '';
      let bestCount = -1;
      for (const [key, count] of vpCounts.entries()) {
        if (count > bestCount) {
          bestCount = count;
          bestKey = key;
        }
      }
      const [domW, domH] = bestKey.split('x').map(Number);
      if (domW >= 200 && domH >= 200) {
        for (const c of chapters) {
          if (c.hasExplicitViewport) continue;
          c.widthPx = domW;
          c.heightPx = domH;
          c.layout = 'pre-paginated';
          const destRel = c.stagedFile.replace(/^staged\//, '');
          const destAbs = path.resolve(stagedDir, destRel);
          if (!isInsideDir(stagedDir, destAbs) || !fs.existsSync(destAbs)) continue;
          try {
            const docHtml = fs.readFileSync(destAbs, 'utf8');
            const newPageCss = c.isBitmapSpine
              ? `@page{size:${domW}px ${domH}px;margin:0}html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#fff;display:flex;align-items:center;justify-content:center}img{max-width:100%;max-height:100%;width:100%;height:100%;object-fit:contain;display:block}`
              : `@page{size:${domW}px ${domH}px;margin:0}html,body{margin:0;padding:0;width:${domW}px;height:${domH}px;overflow:hidden;box-sizing:border-box}*{animation:none!important;transition:none!important}`;
            const updatedHtml = docHtml.replace(
              /<style id="prepag-page-css">[\s\S]*?<\/style>/i,
              `<style id="prepag-page-css">${newPageCss}</style>`,
            );
            fs.writeFileSync(destAbs, updatedHtml, 'utf8');
          } catch {
            // leave original staged file intact on read/write error
          }
        }
      }
    }

    const publicChapters = chapters.map(({ hasExplicitViewport: _h, isBitmapSpine: _b, ...rest }) => rest);
    const stagedManifest = {
      title: meta.title || 'Uploaded EPUB',
      language: meta.language || '',
      dir: meta.dir || 'ltr',
      isEpub: true,
      chapters: publicChapters,
      obfuscatedFontsDecoded,
      warnings,
    };
    fs.writeFileSync(path.join(outDir, 'staged-manifest.json'), JSON.stringify(stagedManifest, null, 2));
    return stagedManifest;
  } finally {
    try { core.close_epub(); } catch { /* ignore */ }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        aborted = true;
        chunks.length = 0;
        const err = new Error('payload_too_large');
        err.status = 413;
        err.code = 'payload_too_large';
        req.resume();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed);
        } else {
          const err = new Error('invalid_json');
          err.status = 400;
          err.code = 'invalid_json';
          reject(err);
        }
      } catch {
        const err = new Error('invalid_json');
        err.status = 400;
        err.code = 'invalid_json';
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (aborted) return;
      aborted = true;
      reject(err);
    });
  });
}

function checkOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host === host;
  } catch {
    return false;
  }
}

function serveRangedFile(req, res, filePath, contentType, extraHeaders = {}) {
  const stat = fs.statSync(filePath);
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
      if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < stat.size) {
        res.writeHead(206, {
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          ...extraHeaders,
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
  }
  if (canGzip(req, contentType, stat.size)) {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    });
    fs.createReadStream(filePath).pipe(zlib.createGzip({ level: 6 })).pipe(res);
    return;
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Content-Length': stat.size,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  fs.createReadStream(filePath).pipe(res);
}

function emptyState() {
  return {
    version: 1,
    seq: 0,
    sessions: {},
    progress: {},
    annotations: {},
    responses: {},
    flashcards: {},
    playlists: {},
  };
}

function loadState(dataFile) {
  try {
    if (!fs.existsSync(dataFile)) return emptyState();
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return emptyState();
    return {
      version: 1,
      seq: Number.isSafeInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0,
      sessions: raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {},
      progress: raw.progress && typeof raw.progress === 'object' ? raw.progress : {},
      annotations: raw.annotations && typeof raw.annotations === 'object' ? raw.annotations : {},
      responses: raw.responses && typeof raw.responses === 'object' ? raw.responses : {},
      flashcards: raw.flashcards && typeof raw.flashcards === 'object' ? raw.flashcards : {},
      playlists: raw.playlists && typeof raw.playlists === 'object' ? raw.playlists : {},
    };
  } catch {
    return emptyState();
  }
}

function saveStateAtomic(dataFile, state) {
  const dir = path.dirname(dataFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${dataFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(state, null, 2);
  const pauseBuf = new Int32Array(new SharedArrayBuffer(4));
  try {
    fs.writeFileSync(tmpFile, payload, 'utf8');
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        fs.renameSync(tmpFile, dataFile);
        return;
      } catch (err) {
        lastErr = err;
        const code = err?.code;
        if ((code === 'EPERM' || code === 'EBUSY') && attempt < 3) {
          Atomics.wait(pauseBuf, 0, 0, 20 * attempt);
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function round5(n) {
  return Math.round(n * 100000) / 100000;
}

function mergeContiguousRects(wordRects) {
  if (!wordRects.length) return [];
  if (gatewayWasmReady) {
    try {
      const payload = wordRects.map((wr) => ({ l: wr.l !== undefined ? String(wr.l) : null, r: wr.r }));
      return JSON.parse(wasmMergeRects(JSON.stringify(payload)));
    } catch {
      // fall through to JS fallback
    }
  }
  const merged = [];
  for (const cur of wordRects) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const sameLineId = prev.l !== undefined && cur.l !== undefined && prev.l === cur.l;
      const prevCy = prev.r[1] + prev.r[3] / 2;
      const curCy = cur.r[1] + cur.r[3] / 2;
      const tolY = Math.max(prev.r[3], cur.r[3], 0.004) * 0.55;
      const closeY = Math.abs(prevCy - curCy) <= tolY;
      const gapX = cur.r[0] - (prev.r[0] + prev.r[2]);
      const overlapX = prev.r[0] - (cur.r[0] + cur.r[2]);
      const contiguousX = gapX >= -0.01 && gapX <= 0.045;
      const contiguousRtl = overlapX >= -0.01 && overlapX <= 0.045;
      if ((sameLineId || closeY) && (contiguousX || contiguousRtl)) {
        const minX = Math.min(prev.r[0], cur.r[0]);
        const minY = Math.min(prev.r[1], cur.r[1]);
        const maxX = Math.max(prev.r[0] + prev.r[2], cur.r[0] + cur.r[2]);
        const maxY = Math.max(prev.r[1] + prev.r[3], cur.r[1] + cur.r[3]);
        prev.r = [round5(minX), round5(minY), round5(maxX - minX), round5(maxY - minY)];
        continue;
      }
    }
    merged.push({ l: cur.l, r: [round5(cur.r[0]), round5(cur.r[1]), round5(cur.r[2]), round5(cur.r[3])] });
  }
  return merged.map((m) => m.r);
}

function normalizeWordEntry(w, pageSize) {
  if (w && typeof w === 'object' && !Array.isArray(w)) {
    const t = typeof w.t === 'string' ? w.t : '';
    const r = Array.isArray(w.r) && w.r.length === 4 ? w.r.map(Number) : [0, 0, 0, 0];
    return { t, r, l: w.l, sp: w.sp === undefined ? 1 : Number(w.sp) ? 1 : 0 };
  }
  if (Array.isArray(w) && w.length >= 5) {
    const r = [Number(w[0]) || 0, Number(w[1]) || 0, Number(w[2]) || 0, Number(w[3]) || 0];
    const t = String(w[4] ?? '');
    const l = w.length >= 8 ? w[7] : undefined;
    // Normalize if coordinates look like page pixels rather than 0..1
    if (pageSize && pageSize[0] > 0 && pageSize[1] > 0 && (r[0] > 1.5 || r[1] > 1.5)) {
      r[0] /= pageSize[0];
      r[1] /= pageSize[1];
      r[2] /= pageSize[0];
      r[3] /= pageSize[1];
    }
    return { t, r, l, sp: 1 };
  }
  return null;
}

function searchIndexPages(indexData, rawQuery, caseSensitive) {
  const normalizedQuery = rawQuery.trim().normalize('NFC');
  const needle = caseSensitive ? normalizedQuery : normalizedQuery.toLowerCase();
  const matches = [];
  let total = 0;

  const pages = Array.isArray(indexData?.pages) ? indexData.pages : [];
  for (const page of pages) {
    const pageIndex = Number(page?.pageIndex ?? 0);
    const pageSize = Array.isArray(page?.size) && page.size.length === 2 ? page.size.map(Number) : null;
    const rawWords = Array.isArray(page?.words) ? page.words : [];
    const tokens = [];

    let displayText = '';
    let cmpText = '';

    for (let i = 0; i < rawWords.length; i++) {
      const entry = normalizeWordEntry(rawWords[i], pageSize);
      if (!entry || !entry.t) continue;
      const wordNfc = entry.t.normalize('NFC');
      const wordCmp = caseSensitive ? wordNfc : wordNfc.toLowerCase();
      const dispStart = displayText.length;
      const cmpStart = cmpText.length;
      displayText += wordNfc;
      cmpText += wordCmp;
      const dispEnd = displayText.length;
      const cmpEnd = cmpText.length;
      tokens.push({ ...entry, dispStart, dispEnd, cmpStart, cmpEnd });
      if (i < rawWords.length - 1 && entry.sp === 1) {
        displayText += ' ';
        cmpText += ' ';
      }
    }

    if (!cmpText || !needle) continue;

    let searchFrom = 0;
    while (searchFrom <= cmpText.length - needle.length) {
      const idx = cmpText.indexOf(needle, searchFrom);
      if (idx === -1) break;
      const end = idx + needle.length;
      total += 1;

      if (matches.length < MAX_SEARCH_MATCHES) {
        const hitTokens = tokens.filter((tk) => tk.cmpEnd > idx && tk.cmpStart < end);
        const rects = mergeContiguousRects(hitTokens.map((tk) => ({ l: tk.l, r: tk.r })));
        const firstDisp = hitTokens.length ? hitTokens[0].dispStart : idx;
        const lastDisp = hitTokens.length ? hitTokens[hitTokens.length - 1].dispEnd : end;
        const sStart = Math.max(0, firstDisp - 40);
        const sEnd = Math.min(displayText.length, lastDisp + 40);
        const prefix = sStart > 0 ? '…' : '';
        const suffix = sEnd < displayText.length ? '…' : '';
        const snippet = `${prefix}${displayText.slice(sStart, sEnd).trim()}${suffix}`;
        matches.push({
          pageIndex,
          snippet,
          matchStart: Math.max(0, firstDisp - sStart + prefix.length),
          matchEnd: Math.max(0, lastDisp - sStart + prefix.length),
          pageSize,
          rects,
        });
      }

      searchFrom = idx + Math.max(1, needle.length);
    }
  }

  return {
    query: normalizedQuery,
    caseSensitive,
    total,
    truncated: total > MAX_SEARCH_MATCHES,
    matches,
  };
}

function toBooleanValue(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'on' || s === 'yes') return true;
    if (s === 'false' || s === '0' || s === 'off' || s === 'no' || s === '') return false;
  }
  return Boolean(val);
}

function evaluateRule(userVal, rule) {
  const type = String(rule?.type || rule?.op || 'exact').toLowerCase();
  const maxScore = Number.isFinite(Number(rule?.points ?? rule?.weight))
    ? Math.max(0, Number(rule.points ?? rule.weight))
    : 1;
  let correct = false;

  if (type === 'exact') {
    const expected = rule.expected ?? rule.value ?? '';
    correct = String(userVal ?? '') === String(expected);
  } else if (type === 'exact_ci') {
    const expected = rule.expected ?? rule.value ?? '';
    correct = String(userVal ?? '').trim().toLowerCase() === String(expected).trim().toLowerCase();
  } else if (type === 'non_empty') {
    const minLength = Math.max(1, Number(rule.minLength) || 1);
    correct = String(userVal ?? '').trim().length >= minLength;
  } else if (type === 'boolean') {
    const expected = toBooleanValue(rule.expected ?? rule.value);
    correct = toBooleanValue(userVal) === expected;
  } else if (type === 'range') {
    const num = typeof userVal === 'string' && userVal.trim() === '' ? NaN : Number(userVal);
    if (Number.isFinite(num)) {
      if (rule.min !== undefined || rule.max !== undefined) {
        const minOk = rule.min === undefined || num >= Number(rule.min);
        const maxOk = rule.max === undefined || num <= Number(rule.max);
        correct = minOk && maxOk;
      } else if (rule.expected !== undefined || rule.value !== undefined) {
        const target = Number(rule.expected ?? rule.value);
        const tol = Number(rule.tolerance ?? 0);
        correct = Number.isFinite(target) && Math.abs(num - target) <= tol;
      }
    }
  } else if (type === 'includes_ci') {
    const hay = String(userVal ?? '').toLowerCase();
    const rawExpected = rule.expected ?? rule.value ?? rule.terms ?? rule.substring;
    if (Array.isArray(rawExpected)) {
      const terms = rawExpected.map((t) => String(t).toLowerCase()).filter(Boolean);
      correct = terms.length > 0 && (rule.any ? terms.some((t) => hay.includes(t)) : terms.every((t) => hay.includes(t)));
    } else if (rawExpected !== undefined && rawExpected !== null) {
      const needle = String(rawExpected).toLowerCase();
      correct = needle.length > 0 && hay.includes(needle);
    }
  }

  return {
    correct,
    score: correct ? maxScore : 0,
    maxScore,
  };
}

function normalizeAnswerKeyEntries(answerKey) {
  const entries = [];
  if (!answerKey || typeof answerKey !== 'object') return entries;
  if (Array.isArray(answerKey.fields)) {
    for (const item of answerKey.fields) {
      const fieldId = item?.fieldId || item?.id;
      if (isSafeId(fieldId, FIELD_ID_RE)) entries.push([fieldId, item]);
    }
    return entries;
  }
  if (Array.isArray(answerKey.rules)) {
    for (const item of answerKey.rules) {
      const fieldId = item?.fieldId || item?.id;
      if (isSafeId(fieldId, FIELD_ID_RE)) entries.push([fieldId, item]);
    }
    return entries;
  }
  const mapObj =
    answerKey.fields && typeof answerKey.fields === 'object'
      ? answerKey.fields
      : answerKey.rules && typeof answerKey.rules === 'object'
        ? answerKey.rules
        : answerKey.answers && typeof answerKey.answers === 'object'
          ? answerKey.answers
          : null;
  if (mapObj) {
    for (const [fieldId, rule] of Object.entries(mapObj)) {
      if (isSafeId(fieldId, FIELD_ID_RE) && rule && typeof rule === 'object') {
        entries.push([fieldId, rule]);
      }
    }
  }
  return entries;
}

function sanitizeResponseValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'boolean' || typeof val === 'number') {
    return typeof val === 'number' && !Number.isFinite(val) ? '' : val;
  }
  if (typeof val === 'string') {
    return val.length > MAX_RESPONSE_STR_LEN ? val.slice(0, MAX_RESPONSE_STR_LEN) : val;
  }
  if (Array.isArray(val)) {
    return val.slice(0, 100).map((item) => sanitizeResponseValue(item));
  }
  if (typeof val === 'object') {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(val)) {
      if (UNSAFE_KEYS.has(k) || count >= 50) continue;
      out[k] = sanitizeResponseValue(v);
      count += 1;
    }
    return out;
  }
  return String(val).slice(0, MAX_RESPONSE_STR_LEN);
}

function applySm2Review(card, rating) {
  const now = Date.now();
  let reps = Number.isFinite(Number(card.reps)) ? Math.max(0, Math.floor(Number(card.reps))) : 0;
  let interval = Number.isFinite(Number(card.interval)) ? Math.max(0, Number(card.interval)) : 0;
  let ease = Number.isFinite(Number(card.ease)) ? Math.max(1.3, Number(card.ease)) : 2.5;
  if (gatewayWasmReady) {
    try {
      const out = wasmSm2Review(reps, interval, ease, rating);
      card.reps = out.reps;
      card.interval = out.interval;
      card.ease = out.ease;
      const dueMs = rating === 'again' ? now + 10 * 60 * 1000 : now + out.interval * 24 * 60 * 60 * 1000;
      card.dueAt = new Date(dueMs).toISOString();
      card.updatedAt = new Date(now).toISOString();
      return card;
    } catch {
      // fall through to JS fallback
    }
  }
  const qualityMap = { again: 1, hard: 3, good: 4, easy: 5 };
  const q = qualityMap[rating];
  let e = Number.isFinite(ease) ? Math.min(4.0, Math.max(1.3, ease)) : 2.5;
  let nextReps;
  let nextInterval;
  let dueMs;

  if (q < 3) {
    nextReps = 0;
    nextInterval = 1;
    dueMs = now + 10 * 60 * 1000;
  } else {
    nextReps = reps + 1;
    if (nextReps === 1) {
      nextInterval = 1;
    } else if (nextReps === 2) {
      nextInterval = 6;
    } else {
      const base = Math.max(1, interval);
      const mult = q === 3 ? 1.2 : q === 5 ? e * 1.3 : e;
      nextInterval = Math.min(3650, Math.max(1, Math.round(base * mult)));
    }
    dueMs = now + nextInterval * 24 * 60 * 60 * 1000;
  }

  const diff = 5 - q;
  // Match Rust epub-core::mode2::sm2_review exactly: clamp input ease [1.3, 4.0], floor post-update at 1.3
  e = Math.max(1.3, e + (0.1 - diff * (0.08 + diff * 0.02)));
  card.reps = nextReps;
  card.interval = nextInterval;
  card.ease = Math.round(e * 100) / 100;
  card.dueAt = new Date(dueMs).toISOString();
  card.updatedAt = new Date(now).toISOString();
  return card;
}

function escapeMd(text) {
  return String(text ?? '').replace(/\r?\n/g, '\n');
}

function buildMarkdownExport(bookId, title, watermark, exportedAt, annotations) {
  const lines = [
    `# Notes & Highlights: ${title || bookId}`,
    '',
    `> Watermark: ${watermark}`,
    `> Exported: ${exportedAt}`,
    `> Book ID: ${bookId}`,
    '',
  ];

  if (!annotations.length) {
    lines.push('_No annotations yet._', '');
    return lines.join('\n');
  }

  for (const ann of annotations) {
    const kind = String(ann.kind || 'note').toUpperCase();
    const pageNum =
      ann.anchor && Number.isFinite(Number(ann.anchor.pageIndex))
        ? `Page ${Number(ann.anchor.pageIndex) + 1}`
        : 'Book';
    const quote = ann.anchor && typeof ann.anchor.quote === 'string' ? ann.anchor.quote : '';
    const noteText =
      ann.payload && typeof ann.payload.text === 'string'
        ? ann.payload.text
        : ann.payload && typeof ann.payload.note === 'string'
          ? ann.payload.note
          : '';
    lines.push(`## [${kind}] ${pageNum}`);
    if (quote) {
      lines.push(`> ${escapeMd(quote).replace(/\n/g, '\n> ')}`, '');
    }
    if (noteText) {
      lines.push(escapeMd(noteText), '');
    }
    if (!quote && !noteText) {
      lines.push(`_(${ann.kind || 'annotation'} · id: ${ann.id})_`, '');
    }
  }
  return lines.join('\n');
}

export function createGatewayServer(options = {}) {
  const env = options.env || process.env;
  const isProd = env.NODE_ENV === 'production';
  const artifactsDir = path.resolve(options.artifactsDir || DEFAULT_ARTIFACTS_DIR);
  const dataFile = path.resolve(options.dataFile || DEFAULT_DATA_FILE);

  const rawSecret = options.secret !== undefined ? options.secret : (env.GATEWAY_SECRET || '');
  let secret = typeof rawSecret === 'string' ? rawSecret : '';
  if (isProd) {
    if (secret.length < 16) {
      throw new Error('GATEWAY_SECRET (>= 16 chars) is required when NODE_ENV=production');
    }
  } else if (!secret) {
    if (!warnedEphemeralSecret) {
      warnedEphemeralSecret = true;
      console.warn('[GATEWAY WARN] GATEWAY_SECRET not set; using ephemeral random secret for development.');
    }
    secret = crypto.randomBytes(32).toString('hex');
  }

  const uploadApiKey = String(options.uploadApiKey !== undefined ? options.uploadApiKey : (env.UPLOAD_API_KEY || ''));
  if (isProd && !uploadApiKey) {
    throw new Error('UPLOAD_API_KEY is required when NODE_ENV=production');
  }

  const ttlSec = Number.isFinite(Number(options.ttlSec)) ? Number(options.ttlSec) : DEFAULT_TTL_SEC;
  const rateUploadPerMin = Number(options.rateUploadPerMin ?? env.RATE_UPLOAD_PER_MIN ?? DEFAULT_RATE_UPLOAD_PER_MIN);
  const rateSearchPerMin = Number(options.rateSearchPerMin ?? env.RATE_SEARCH_PER_MIN ?? DEFAULT_RATE_SEARCH_PER_MIN);
  const rateCopyPerMin = Number(options.rateCopyPerMin ?? env.RATE_COPY_PER_MIN ?? DEFAULT_RATE_COPY_PER_MIN);
  const rateLimiter = createSlidingRateLimiter(60_000);

  const state = loadState(dataFile);
  const searchIndexCache = new Map(); // bookId -> { mtimeMs, data }

  function persist() {
    saveStateAtomic(dataFile, state);
  }

  function signPath(urlPath, exp) {
    return crypto.createHmac('sha256', secret).update(`${urlPath}|${exp}`).digest('hex').slice(0, 32);
  }

  function verifySig(urlPath, expStr, sig) {
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || !sig || Date.now() / 1000 > exp) return false;
    const expected = signPath(urlPath, exp);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function getOrCreateSession(req, res) {
    const cookie = req.headers.cookie || '';
    const m = /(?:^|;\s*)mode2_sid=([a-f0-9]+)/.exec(cookie);
    if (m && Object.hasOwn(state.sessions, m[1])) {
      const existing = state.sessions[m[1]];
      if (!existing.copiedByBook || typeof existing.copiedByBook !== 'object') {
        existing.copiedByBook = {};
      }
      return { sid: m[1], data: existing };
    }
    const sid = crypto.randomBytes(12).toString('hex');
    const data = {
      userId: `reader-${sid.slice(0, 6)}@publisher.local`,
      copiedByBook: {},
      createdAt: new Date().toISOString(),
    };
    state.sessions[sid] = data;
    persist();
    const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `mode2_sid=${sid}; HttpOnly; SameSite=Lax; Path=/${secureFlag}`);
    return { sid, data };
  }

  function listBooks() {
    if (!fs.existsSync(artifactsDir)) return [];
    const books = [];
    for (const name of fs.readdirSync(artifactsDir)) {
      if (!isSafeBookId(name)) continue;
      const mp = path.join(artifactsDir, name, 'book-manifest.json');
      if (fs.existsSync(mp)) {
        try {
          const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
          books.push({ bookId: name, title: m.title, pageCount: m.pageCount, dir: m.dir });
        } catch {
          // ignore malformed manifest
        }
      }
    }
    return books.sort((a, b) => a.bookId.localeCompare(b.bookId));
  }

  function readManifest(bookId) {
    if (!isSafeBookId(bookId)) return null;
    const mp = resolveContainedPath(artifactsDir, bookId, 'book-manifest.json');
    if (!mp) return null;
    return JSON.parse(fs.readFileSync(mp, 'utf8'));
  }

  function getQuota(bookId, sessionData, manifest) {
    const limit = Math.max(50, Math.floor((Number(manifest?.totalChars) || 500) * 0.1));
    const rawUsed = sessionData.copiedByBook?.[bookId] || 0;
    const used = Number.isFinite(Number(rawUsed)) && Number(rawUsed) >= 0 ? Number(rawUsed) : 0;
    return { used, limit, remaining: Math.max(0, limit - used) };
  }

  function loadSearchIndex(bookId) {
    if (!isSafeBookId(bookId)) return null;
    const ip = resolveContainedPath(artifactsDir, bookId, 'search-index.json');
    if (!ip) return null;
    const stat = fs.statSync(ip);
    const cached = searchIndexCache.get(bookId);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.data;
    const data = JSON.parse(fs.readFileSync(ip, 'utf8'));
    searchIndexCache.set(bookId, { mtimeMs: stat.mtimeMs, data });
    return data;
  }

  function userBookKey(userId, bookId) {
    return `${userId}:${bookId}`;
  }

  function getAnnotationsList(userId, bookId) {
    const key = userBookKey(userId, bookId);
    if (!Array.isArray(state.annotations[key])) state.annotations[key] = [];
    return state.annotations[key];
  }

  function getResponsesEntry(userId, bookId) {
    const key = userBookKey(userId, bookId);
    if (!state.responses[key] || typeof state.responses[key] !== 'object') {
      state.responses[key] = { values: {}, attempts: 0, grades: {} };
    }
    const entry = state.responses[key];
    if (!entry.values || typeof entry.values !== 'object') entry.values = {};
    if (!Number.isSafeInteger(entry.attempts) || entry.attempts < 0) entry.attempts = 0;
    if (!entry.grades || typeof entry.grades !== 'object') entry.grades = {};
    return entry;
  }

  function getFlashcardsList(userId) {
    if (!Array.isArray(state.flashcards[userId])) state.flashcards[userId] = [];
    return state.flashcards[userId];
  }

  function getPlaylistsList(userId) {
    if (!Array.isArray(state.playlists[userId])) state.playlists[userId] = [];
    return state.playlists[userId];
  }

  function annotatePlaylistEntitlements(pl, entitledSet) {
    return {
      ...pl,
      items: (Array.isArray(pl.items) ? pl.items : []).map((it) => ({
        ...it,
        entitled: entitledSet.has(it.bookId),
      })),
    };
  }

  return http.createServer(async (req, res) => {
    applySecurityHeaders(req, res);
    const method = (req.method || 'GET').toUpperCase();
    const clientIp = getClientIp(req);
    let parsedUrl;
    let pathname;
    try {
      parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
      pathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
      return sendTextError(res, 400, 'bad_url');
    }

    if (pathname.includes('\0')) {
      return sendTextError(res, 404, 'not_found');
    }

    // Health & readiness probes
    if (pathname === '/healthz' && method === 'GET') {
      return sendJson(res, 200, { ok: true, uptimeSec: +(process.uptime()).toFixed(2), pid: process.pid });
    }
    if (pathname === '/readyz' && method === 'GET') {
      let artifactsReadable = false;
      let books = 0;
      try {
        fs.accessSync(artifactsDir, fs.constants.R_OK);
        artifactsReadable = fs.statSync(artifactsDir).isDirectory();
        if (artifactsReadable) books = listBooks().length;
      } catch {
        artifactsReadable = false;
      }
      return sendJson(res, artifactsReadable ? 200 : 503, {
        ok: artifactsReadable,
        artifactsReadable,
        books,
        wasmReady: gatewayWasmReady,
      });
    }

    // CSRF Origin check on all mutating /api/* routes
    if (pathname.startsWith('/api/') && (method === 'POST' || method === 'PUT' || method === 'DELETE')) {
      if (!checkOrigin(req)) {
        return sendTextError(res, 403, 'origin_mismatch');
      }
    }

    try {
      // 1. List pre-paginated books
      if (pathname === '/api/books' && method === 'GET') {
        return sendJson(res, 200, { books: listBooks() });
      }

      // 1b. Upload & render an EPUB into Mode 2 (POST /api/books/upload?id=optional&overwrite=0|1&maxChapters=6&maxPagesPerChapter=6)
      if (pathname === '/api/books/upload' && method === 'POST') {
        const rl = rateLimiter('upload', clientIp, rateUploadPerMin);
        if (!rl.allowed) {
          return sendJson(res, 429, { error: 'rate_limited' }, { 'Retry-After': String(rl.retryAfterSec) });
        }
        if (uploadApiKey) {
          const provided = extractUploadKey(req);
          if (!provided || !timingSafeEqualString(provided, uploadApiKey)) {
            return sendJson(res, 401, { error: 'unauthorized' });
          }
        }
        const zipBytes = await readBinaryBody(req, MAX_UPLOAD_BYTES);
        if (zipBytes.length < 4 || zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b) {
          return sendJson(res, 400, { error: 'invalid_epub_zip' });
        }
        const rawId = parsedUrl.searchParams.get('id') || req.headers['x-book-id'] || '';
        const baseId = slugifyBookId(rawId || `upload-${Date.now().toString(36)}`);
        const safeBaseId = isSafeBookId(baseId) ? baseId : `upload-${crypto.randomBytes(4).toString('hex')}`;
        const overwrite = parsedUrl.searchParams.get('overwrite') === '1' || parsedUrl.searchParams.get('overwrite') === 'true';
        let bookId = safeBaseId;
        if (!overwrite && fs.existsSync(path.resolve(artifactsDir, bookId))) {
          let suffix = 2;
          while (suffix <= 9999 && fs.existsSync(path.resolve(artifactsDir, `${safeBaseId}-${suffix}`))) {
            suffix++;
          }
          bookId = suffix <= 9999
            ? `${safeBaseId}-${suffix}`
            : `${safeBaseId}-${crypto.randomBytes(3).toString('hex')}`;
        }
        const maxChapters = Math.max(1, Math.min(20, Number(parsedUrl.searchParams.get('maxChapters') || 6)));
        const maxPagesPerChapter = Math.max(1, Math.min(20, Number(parsedUrl.searchParams.get('maxPagesPerChapter') || 6)));
        const outDir = path.resolve(artifactsDir, bookId);
        if (!isInsideDir(artifactsDir, outDir)) {
          return sendJson(res, 400, { error: 'bad_book_id' });
        }

        // Always stage & render into a sibling temp dir; only swap into outDir after render succeeds
        fs.mkdirSync(artifactsDir, { recursive: true });
        const stageDir = path.resolve(artifactsDir, `.staging-${bookId}-${crypto.randomBytes(6).toString('hex')}`);
        if (!isInsideDir(artifactsDir, stageDir)) {
          return sendJson(res, 500, { error: 'unsafe_staging_dir' });
        }
        let staged;
        try {
          staged = stageUploadedEpub(zipBytes, stageDir, maxChapters);
        } catch (err) {
          safeRmDirInside(artifactsDir, stageDir);
          return sendJson(res, 422, { error: 'epub_stage_failed', detail: String(err?.message || err) });
        }
        if (!staged.chapters.length) {
          safeRmDirInside(artifactsDir, stageDir);
          return sendJson(res, 422, { error: 'no_renderable_chapters' });
        }
        const workerPath = path.join(ROOT_DIR, 'mode2-poc', 'worker', 'render-book.mjs');
        const renderRes = await new Promise((resolve) => {
          let stderr = '';
          const child = spawn(
            process.execPath,
            [workerPath, '--staged', stageDir, '--out', stageDir, '--bookId', bookId, '--slim', '--maxChapters', String(maxChapters), '--maxPagesPerChapter', String(maxPagesPerChapter)],
            { cwd: ROOT_DIR, stdio: ['ignore', 'ignore', 'pipe'] },
          );
          child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 2000) stderr = stderr.slice(-2000); });
          child.on('close', (code) => resolve({ code, stderr }));
          child.on('error', (err) => resolve({ code: 1, stderr: String(err?.message || err) }));
        });
        if (renderRes.code !== 0) {
          safeRmDirInside(artifactsDir, stageDir);
          return sendJson(res, 500, { error: 'render_failed', detail: renderRes.stderr.trim().slice(0, 500) });
        }
        // Remove temporary staged HTML/assets now that canonical Vector PDFs & text.json are built
        try { fs.rmSync(path.join(stageDir, 'staged'), { recursive: true, force: true }); } catch { /* ignore */ }
        try { fs.rmSync(path.join(stageDir, 'staged-manifest.json'), { force: true }); } catch { /* ignore */ }

        // Atomic swap into outDir (backup & rollback on failure so existing books are never wiped)
        let backupDir = null;
        try {
          const realArtifacts = fs.realpathSync(artifactsDir);
          const realStage = fs.realpathSync(stageDir);
          if (!isInsideDir(realArtifacts, realStage)) {
            throw new Error('unsafe_staging_realpath');
          }
          if (fs.existsSync(outDir)) {
            const realOut = fs.realpathSync(outDir);
            if (!isInsideDir(realArtifacts, realOut)) {
              throw new Error('unsafe_target_realpath');
            }
            backupDir = path.resolve(artifactsDir, `.bak-${bookId}-${crypto.randomBytes(6).toString('hex')}`);
            fs.renameSync(realOut, backupDir);
          }
          fs.renameSync(realStage, outDir);
          if (backupDir) safeRmDirInside(artifactsDir, backupDir);
        } catch (swapErr) {
          try {
            if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(outDir)) {
              fs.renameSync(backupDir, outDir);
            }
          } catch {
            // ignore rollback error
          }
          safeRmDirInside(artifactsDir, stageDir);
          return sendJson(res, 500, { error: 'atomic_swap_failed', detail: String(swapErr?.message || swapErr) });
        }

        const manifest = readManifest(bookId);
        return sendJson(res, 201, {
          bookId,
          title: manifest?.title || staged.title,
          pageCount: manifest?.pageCount || 0,
          manifestUrl: `/api/books/${encodeURIComponent(bookId)}/manifest`,
          readerUrl: `/host.html?backend=exact&book=${encodeURIComponent(bookId)}`,
        });
      }

      // 2. Mint session
      if (pathname === '/api/session' && method === 'POST') {
        const { sid, data } = getOrCreateSession(req, res);
        return sendJson(res, 200, { sessionId: sid, userId: data.userId, ttlSec });
      }

      // 3. Playlists (GET / POST / DELETE /api/playlists[/:id])
      if (pathname === '/api/playlists' && method === 'GET') {
        const { data } = getOrCreateSession(req, res);
        const entitledSet = new Set(listBooks().map((b) => b.bookId));
        const playlists = getPlaylistsList(data.userId).map((pl) => annotatePlaylistEntitlements(pl, entitledSet));
        return sendJson(res, 200, { playlists });
      }
      if (pathname === '/api/playlists' && method === 'POST') {
        const { data } = getOrCreateSession(req, res);
        const body = await readJsonBody(req);
        const rawTitle = typeof body.title === 'string' ? body.title : (typeof body.name === 'string' ? body.name : '');
        const title = rawTitle.trim();
        if (!title || title.length > 120) {
          return sendJson(res, 400, { error: 'bad_title' });
        }
        const rawItems = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
        const items = rawItems
          .filter((it) => it && typeof it.bookId === 'string' && isSafeBookId(it.bookId))
          .map((it) => ({
            bookId: it.bookId,
            title: typeof it.title === 'string' ? it.title.slice(0, 200) : it.bookId,
            addedAt: typeof it.addedAt === 'string' ? it.addedAt : new Date().toISOString(),
          }));
        const list = getPlaylistsList(data.userId);
        const now = new Date().toISOString();
        let pl = null;
        if (body.id && isSafeId(body.id, ANN_ID_RE)) {
          pl = list.find((p) => p.id === body.id) || null;
        }
        if (pl) {
          pl.title = title;
          pl.items = items;
          pl.updatedAt = now;
        } else {
          const id = body.id && isSafeId(body.id, ANN_ID_RE)
            ? body.id
            : `pl-${crypto.randomBytes(6).toString('hex')}`;
          pl = { id, title, items, createdAt: now, updatedAt: now };
          list.push(pl);
        }
        persist();
        const entitledSet = new Set(listBooks().map((b) => b.bookId));
        return sendJson(res, 201, { playlist: annotatePlaylistEntitlements(pl, entitledSet) });
      }
      const plDelMatch = /^\/api\/playlists(?:\/([a-zA-Z0-9._-]+))?$/.exec(pathname);
      if (plDelMatch && method === 'DELETE') {
        const { data } = getOrCreateSession(req, res);
        let id = plDelMatch[1] || parsedUrl.searchParams.get('id') || '';
        if (!id) {
          const body = await readJsonBody(req);
          id = typeof body.id === 'string' ? body.id : '';
        }
        if (!isSafeId(id, ANN_ID_RE)) return sendJson(res, 400, { error: 'bad_playlist_id' });
        const list = getPlaylistsList(data.userId);
        const idx = list.findIndex((p) => p.id === id);
        if (idx === -1) return sendTextError(res, 404, 'playlist_not_found');
        list.splice(idx, 1);
        persist();
        return sendJson(res, 200, { deleted: true, id });
      }

      // 4. Signed book manifest with per-page signed URLs (incl. formsUrl) + quota info
      const manMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/manifest$/.exec(pathname);
      if (manMatch && method === 'GET') {
        const bookId = manMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const manifest = readManifest(bookId);
        if (!manifest) return sendTextError(res, 404, 'book_not_found');
        const quota = getQuota(bookId, data, manifest);
        const exp = Math.floor(Date.now() / 1000) + ttlSec;
        const sign = (p) => `${p}?exp=${exp}&sig=${signPath(p, exp)}`;
        const signedPages = (Array.isArray(manifest.pages) ? manifest.pages : []).map((p) => {
          const out = {
            ...p,
            webp1xUrl: p.webp1x ? sign(`/books/${bookId}/${p.webp1x}`) : undefined,
            webp2xUrl: p.webp2x ? sign(`/books/${bookId}/${p.webp2x}`) : undefined,
            thumbUrl: p.thumb ? sign(`/books/${bookId}/${p.thumb}`) : undefined,
            textUrl: p.text ? sign(`/books/${bookId}/${p.text}`) : undefined,
          };
          if (p.tile1x) out.tile1xUrl = sign(`/books/${bookId}/${p.tile1x}`);
          if (p.tile2x) out.tile2xUrl = sign(`/books/${bookId}/${p.tile2x}`);
          if (p.tile3x) out.tile3xUrl = sign(`/books/${bookId}/${p.tile3x}`);
          if (p.tile4x) out.tile4xUrl = sign(`/books/${bookId}/${p.tile4x}`);
          if (p.forms) out.formsUrl = sign(`/books/${bookId}/${p.forms}`);
          if (p.pagePdf) out.pagePdfUrl = sign(`/books/${bookId}/${p.pagePdf}`);
          if (p.chapterPdf) out.chapterPdfUrl = sign(`/books/${bookId}/${p.chapterPdf}`);
          return out;
        });
        const hasAnswerKey = Boolean(resolveContainedPath(artifactsDir, bookId, 'private', 'answer-key.json'));
        return sendJson(res, 200, {
          ...manifest,
          hasAnswerKey,
          watermark: `${data.userId} • ${new Date().toISOString().slice(0, 16)}Z`,
          quotaLeft: quota.remaining,
          quotaLimit: quota.limit,
          pdfUrl: manifest.artifacts?.pdf ? sign(`/books/${bookId}/${manifest.artifacts.pdf}`) : undefined,
          pageMapUrl: manifest.artifacts?.pageMap ? sign(`/books/${bookId}/${manifest.artifacts.pageMap}`) : undefined,
          pages: signedPages,
        });
      }

      // 5. Copy quota status & enforcement
      const quotaMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/quota$/.exec(pathname);
      if (quotaMatch && method === 'GET') {
        const bookId = quotaMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const manifest = readManifest(bookId);
        if (!manifest) return sendTextError(res, 404, 'book_not_found');
        return sendJson(res, 200, getQuota(bookId, data, manifest));
      }

      const copyMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/events\/copy$/.exec(pathname);
      if (copyMatch && method === 'POST') {
        const rl = rateLimiter('copy', clientIp, rateCopyPerMin);
        if (!rl.allowed) {
          return sendJson(res, 429, { error: 'rate_limited' }, { 'Retry-After': String(rl.retryAfterSec) });
        }
        const bookId = copyMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const manifest = readManifest(bookId);
        if (!manifest) return sendTextError(res, 404, 'book_not_found');
        const body = await readJsonBody(req);
        const { used, limit } = getQuota(bookId, data, manifest);
        const dec = validateCopyQuotaDecision(used, limit, body.chars);
        if (!dec.valid) return sendJson(res, 400, { error: dec.error || 'bad_chars' });
        if (!dec.allowed) {
          return sendJson(res, 403, { error: dec.error || 'copy_quota_exceeded', used: dec.used, limit: dec.limit, remaining: dec.remaining });
        }
        data.copiedByBook[bookId] = dec.used;
        persist();
        return sendJson(res, 200, {
          allowed: true,
          used: dec.used,
          limit: dec.limit,
          remaining: dec.remaining,
          ...(gatewayWasmReady ? { engine: 'rust-wasm' } : {}),
        });
      }

      // 6. Staged source route for Plan D mode switching (strictly inside artifacts/<id>/staged/)
      const sourceMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/source\/(.+)$/.exec(pathname);
      if (sourceMatch && method === 'GET') {
        const bookId = sourceMatch[1];
        const rawRel = sourceMatch[2];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'not_found');
        const normRel = normalizePosixRel(rawRel);
        if (!normRel || containsPrivateSegment(normRel)) return sendTextError(res, 404, 'not_found');
        const stagedRoot = path.resolve(artifactsDir, bookId, 'staged');
        if (!fs.existsSync(stagedRoot)) return sendTextError(res, 404, 'not_found');
        let candidate = path.resolve(stagedRoot, normRel);
        if (!isInsideDir(stagedRoot, candidate) || !fs.existsSync(candidate)) {
          // Fallback: resolve original OPF/fixture sourceHref via staged-manifest.json
          const smPath = path.resolve(artifactsDir, bookId, 'staged-manifest.json');
          if (isInsideDir(artifactsDir, smPath) && fs.existsSync(smPath)) {
            try {
              const sm = JSON.parse(fs.readFileSync(smPath, 'utf8'));
              const ch = (sm.chapters || []).find(
                (c) => c.sourceHref === normRel || c.source_href === normRel || path.basename(c.sourceHref || '') === path.basename(normRel)
              );
              if (ch) {
                const sf = normalizePosixRel(String(ch.stagedFile || ch.staged_file || '').replace(/^staged\//, ''));
                if (sf && !containsPrivateSegment(sf)) {
                  candidate = path.resolve(stagedRoot, sf);
                }
              }
            } catch {
              // ignore malformed manifest
            }
          }
        }
        if (!isInsideDir(stagedRoot, candidate) || !fs.existsSync(candidate)) {
          return sendTextError(res, 404, 'not_found');
        }
        const realRoot = fs.realpathSync(stagedRoot);
        const realFile = fs.realpathSync(candidate);
        if (!isInsideDir(realRoot, realFile) || containsPrivateSegment(path.relative(realRoot, realFile))) {
          return sendTextError(res, 404, 'not_found');
        }
        if (fs.statSync(realFile).isDirectory()) return sendTextError(res, 404, 'not_found');
        const ext = path.extname(realFile).toLowerCase();
        return serveRangedFile(req, res, realFile, MIME[ext] || 'application/octet-stream', {
          'Content-Security-Policy': "sandbox allow-same-origin; default-src 'self' data: blob:; script-src 'none';",
        });
      }

      // 7. Search API (Unicode NFC literal substring match over server-only search-index.json)
      const searchMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/search$/.exec(pathname);
      if (searchMatch && method === 'GET') {
        const rl = rateLimiter('search', clientIp, rateSearchPerMin);
        if (!rl.allowed) {
          return sendJson(res, 429, { error: 'rate_limited' }, { 'Retry-After': String(rl.retryAfterSec) });
        }
        const bookId = searchMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const q = parsedUrl.searchParams.get('q') || '';
        const csParam = parsedUrl.searchParams.get('caseSensitive') || '0';
        const caseSensitive = csParam === '1' || csParam === 'true';
        if (q.trim().length < 2) {
          return sendJson(res, 400, { error: 'query_too_short', query: q.trim(), total: 0, matches: [] });
        }
        const indexData = loadSearchIndex(bookId);
        if (!indexData) {
          return sendJson(res, 200, { query: q.trim(), total: 0, matches: [] });
        }
        return sendJson(res, 200, searchIndexPages(indexData, q, caseSensitive));
      }

      // 8. Reading progress (GET / PUT)
      const progMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/progress$/.exec(pathname);
      if (progMatch && (method === 'GET' || method === 'PUT')) {
        const bookId = progMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const key = userBookKey(data.userId, bookId);
        if (method === 'GET') {
          const p = state.progress[key] || { pageIndex: 0, mode: 'paginated', spineHref: '', updatedAt: null };
          return sendJson(res, 200, p);
        }
        const body = await readJsonBody(req);
        const pageIndex = body.pageIndex !== undefined ? Number(body.pageIndex) : (state.progress[key]?.pageIndex ?? 0);
        if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) {
          return sendJson(res, 400, { error: 'bad_page_index' });
        }
        const mode = typeof body.mode === 'string' && body.mode.length <= 32 ? body.mode : (state.progress[key]?.mode || 'paginated');
        const spineHref = typeof body.spineHref === 'string' && body.spineHref.length <= 256 ? body.spineHref : (state.progress[key]?.spineHref || '');
        const rec = { pageIndex, mode, spineHref, updatedAt: new Date().toISOString() };
        state.progress[key] = rec;
        persist();
        return sendJson(res, 200, rec);
      }

      // 9. Sync API (GET /api/books/:id/sync?since=0)
      const syncMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/sync$/.exec(pathname);
      if (syncMatch && method === 'GET') {
        const bookId = syncMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const sinceRaw = Number(parsedUrl.searchParams.get('since') || 0);
        const since = Number.isFinite(sinceRaw) && sinceRaw >= 0 ? sinceRaw : 0;
        const key = userBookKey(data.userId, bookId);
        const annotations = getAnnotationsList(data.userId, bookId).filter((a) => (a.seq || 0) > since);
        const respEntry = state.responses[key] || null;
        return sendJson(res, 200, {
          since,
          seq: state.seq,
          progress: state.progress[key] || null,
          annotations,
          responses: respEntry ? { values: respEntry.values, attempts: respEntry.attempts, grades: respEntry.grades } : null,
        });
      }

      // 10. Annotations (GET / POST / PUT /:annId / DELETE /:annId)
      const annColMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/annotations$/.exec(pathname);
      if (annColMatch && method === 'GET') {
        const bookId = annColMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const includeDeleted = parsedUrl.searchParams.get('includeDeleted') === '1';
        const list = getAnnotationsList(data.userId, bookId);
        const filtered = includeDeleted ? list : list.filter((a) => !a.deleted);
        return sendJson(res, 200, { annotations: filtered, seq: state.seq });
      }

      if (annColMatch && method === 'POST') {
        const bookId = annColMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const body = await readJsonBody(req);
        const list = getAnnotationsList(data.userId, bookId);
        const id = body.id !== undefined ? String(body.id) : `ann-${crypto.randomBytes(6).toString('hex')}`;
        if (!isSafeId(id, ANN_ID_RE)) return sendJson(res, 400, { error: 'bad_annotation_id' });
        const kind = typeof body.kind === 'string' && body.kind.length <= 40 ? body.kind : 'highlight';
        const anchor = body.anchor && typeof body.anchor === 'object' ? body.anchor : null;
        const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
        const now = new Date().toISOString();

        const existing = list.find((a) => a.id === id);
        if (existing) {
          if (body.baseRev !== undefined && body.baseRev !== null) {
            const baseRev = Number(body.baseRev);
            if (!Number.isFinite(baseRev) || baseRev < existing.rev) {
              let conflictId = `${id}-conflict-${Date.now()}`;
              if (list.some((a) => a.id === conflictId)) {
                conflictId = `${conflictId}-${crypto.randomBytes(2).toString('hex')}`;
              }
              const conflictCopy = {
                id: conflictId,
                kind,
                anchor: anchor ?? existing.anchor,
                payload: { ...(payload || {}), conflictOf: id },
                rev: 1,
                seq: ++state.seq,
                deleted: false,
                updatedAt: now,
              };
              list.push(conflictCopy);
              persist();
              return sendJson(res, 409, { error: 'conflict', serverRecord: existing, conflictCopy });
            }
          }
          existing.kind = kind;
          if (body.anchor !== undefined) existing.anchor = anchor;
          if (body.payload !== undefined) existing.payload = payload;
          existing.deleted = false;
          existing.rev = (existing.rev || 1) + 1;
          existing.seq = ++state.seq;
          existing.updatedAt = now;
          persist();
          return sendJson(res, 200, { annotation: existing, seq: state.seq });
        }

        const rec = {
          id,
          kind,
          anchor,
          payload,
          rev: 1,
          seq: ++state.seq,
          deleted: false,
          updatedAt: now,
        };
        list.push(rec);
        persist();
        return sendJson(res, 201, { annotation: rec, seq: state.seq });
      }

      const annItemMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/annotations\/([a-zA-Z0-9._-]+)$/.exec(pathname);
      if (annItemMatch && method === 'PUT') {
        const bookId = annItemMatch[1];
        const annId = annItemMatch[2];
        if (!isSafeBookId(bookId) || !isSafeId(annId, ANN_ID_RE)) return sendTextError(res, 404, 'annotation_not_found');
        const { data } = getOrCreateSession(req, res);
        const body = await readJsonBody(req);
        const list = getAnnotationsList(data.userId, bookId);
        const existing = list.find((a) => a.id === annId);
        if (!existing) return sendTextError(res, 404, 'annotation_not_found');
        const now = new Date().toISOString();

        if (body.baseRev !== undefined && body.baseRev !== null) {
          const baseRev = Number(body.baseRev);
          if (!Number.isFinite(baseRev) || baseRev < existing.rev) {
            let conflictId = `${annId}-conflict-${Date.now()}`;
            if (list.some((a) => a.id === conflictId)) {
              conflictId = `${conflictId}-${crypto.randomBytes(2).toString('hex')}`;
            }
            const basePayload =
              existing.payload && typeof existing.payload === 'object' ? existing.payload : {};
            const incomingPayload =
              body.payload && typeof body.payload === 'object' ? body.payload : {};
            const conflictCopy = {
              id: conflictId,
              kind: typeof body.kind === 'string' && body.kind.length <= 40 ? body.kind : existing.kind,
              anchor: body.anchor !== undefined ? body.anchor : existing.anchor,
              payload: { ...basePayload, ...incomingPayload, conflictOf: annId },
              rev: 1,
              seq: ++state.seq,
              deleted: false,
              updatedAt: now,
            };
            list.push(conflictCopy);
            persist();
            return sendJson(res, 409, { error: 'conflict', serverRecord: existing, conflictCopy });
          }
        }

        if (typeof body.kind === 'string' && body.kind.length <= 40) existing.kind = body.kind;
        if (body.anchor !== undefined) existing.anchor = body.anchor;
        if (body.payload !== undefined && typeof body.payload === 'object') existing.payload = body.payload;
        if (typeof body.deleted === 'boolean') existing.deleted = body.deleted;
        existing.rev = (existing.rev || 1) + 1;
        existing.seq = ++state.seq;
        existing.updatedAt = now;
        persist();
        return sendJson(res, 200, { annotation: existing, seq: state.seq });
      }

      if (annItemMatch && method === 'DELETE') {
        const bookId = annItemMatch[1];
        const annId = annItemMatch[2];
        if (!isSafeBookId(bookId) || !isSafeId(annId, ANN_ID_RE)) return sendTextError(res, 404, 'annotation_not_found');
        const { data } = getOrCreateSession(req, res);
        const list = getAnnotationsList(data.userId, bookId);
        const existing = list.find((a) => a.id === annId);
        if (!existing) return sendTextError(res, 404, 'annotation_not_found');
        existing.deleted = true;
        existing.rev = (existing.rev || 1) + 1;
        existing.seq = ++state.seq;
        existing.updatedAt = new Date().toISOString();
        persist();
        return sendJson(res, 200, { deleted: true, annotation: existing, seq: state.seq });
      }

      // 11. Workbook responses & server-side grading
      const respMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/responses$/.exec(pathname);
      if (respMatch && method === 'GET') {
        const bookId = respMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const entry = getResponsesEntry(data.userId, bookId);
        return sendJson(res, 200, { values: entry.values, attempts: entry.attempts, grades: entry.grades });
      }

      if (respMatch && method === 'POST') {
        const bookId = respMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const body = await readJsonBody(req);
        const entry = getResponsesEntry(data.userId, bookId);
        const incoming = {};

        if (body.values && typeof body.values === 'object' && !Array.isArray(body.values)) {
          for (const [k, v] of Object.entries(body.values)) {
            if (!isSafeId(k, FIELD_ID_RE)) return sendJson(res, 400, { error: 'invalid_field_id', fieldId: k });
            incoming[k] = sanitizeResponseValue(v);
          }
        } else if (body.fieldId !== undefined) {
          if (!isSafeId(body.fieldId, FIELD_ID_RE)) {
            return sendJson(res, 400, { error: 'invalid_field_id', fieldId: String(body.fieldId) });
          }
          incoming[body.fieldId] = sanitizeResponseValue(body.value);
        }

        const totalKeys = new Set([...Object.keys(entry.values), ...Object.keys(incoming)]).size;
        if (totalKeys > MAX_RESPONSE_FIELDS) {
          return sendJson(res, 400, { error: 'too_many_fields', maxFields: MAX_RESPONSE_FIELDS });
        }
        Object.assign(entry.values, incoming);
        entry.updatedAt = new Date().toISOString();
        persist();
        return sendJson(res, 200, { values: entry.values, attempts: entry.attempts, grades: entry.grades });
      }

      const gradeMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/responses\/grade$/.exec(pathname);
      if (gradeMatch && method === 'POST') {
        const bookId = gradeMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const keyPath = resolveContainedPath(artifactsDir, bookId, 'private', 'answer-key.json');
        if (!keyPath) {
          return sendTextError(res, 404, 'answer_key_not_found');
        }
        const body = await readJsonBody(req);
        const entry = getResponsesEntry(data.userId, bookId);
        if (entry.attempts >= MAX_GRADE_ATTEMPTS) {
          return sendJson(res, 429, {
            error: 'max_attempts_exceeded',
            attempts: entry.attempts,
            maxAttempts: MAX_GRADE_ATTEMPTS,
          });
        }
        if (body.values && typeof body.values === 'object' && !Array.isArray(body.values)) {
          for (const [k, v] of Object.entries(body.values)) {
            if (!isSafeId(k, FIELD_ID_RE)) return sendJson(res, 400, { error: 'invalid_field_id', fieldId: k });
            entry.values[k] = sanitizeResponseValue(v);
          }
        }
        const answerKeyRaw = fs.readFileSync(keyPath, 'utf8');
        let totalScore = 0;
        let maxScore = 0;
        let results = {};
        let gradedBy = 'js';
        if (gatewayWasmReady) {
          try {
            const summary = JSON.parse(wasmGradeResponses(JSON.stringify(entry.values), answerKeyRaw));
            totalScore = summary.totalScore;
            maxScore = summary.maxScore;
            results = summary.results || {};
            gradedBy = 'rust-wasm';
          } catch {
            // fall back below
          }
        }
        if (gradedBy === 'js') {
          const answerKey = JSON.parse(answerKeyRaw);
          const rules = normalizeAnswerKeyEntries(answerKey);
          for (const [fieldId, rule] of rules) {
            const ev = evaluateRule(entry.values[fieldId], rule);
            totalScore += ev.score;
            maxScore += ev.maxScore;
            const out = { correct: ev.correct, score: ev.score, maxScore: ev.maxScore };
            if (typeof rule.feedback === 'string') out.feedback = rule.feedback;
            results[fieldId] = out;
          }
        }

        entry.attempts += 1;
        entry.grades = { totalScore, maxScore, results, gradedAt: new Date().toISOString(), gradedBy };
        persist();
        return sendJson(res, 200, {
          totalScore,
          maxScore,
          attempts: entry.attempts,
          maxAttempts: MAX_GRADE_ATTEMPTS,
          results,
          gradedBy,
        });
      }

      // 12. Dictionary lookup (offline starter lexicon)
      const dictMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/dictionary$/.exec(pathname);
      if (dictMatch && method === 'GET') {
        const rawWord = parsedUrl.searchParams.get('word') || '';
        const clean = rawWord
          .trim()
          .normalize('NFC')
          .toLowerCase()
          .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
        if (!clean || !Object.hasOwn(DICTIONARY, clean)) {
          return sendJson(res, 200, { word: clean, found: false, pos: '', def: '', source: 'offline-starter' });
        }
        const entry = DICTIONARY[clean];
        return sendJson(res, 200, { word: clean, found: true, pos: entry.pos, def: entry.def, source: 'offline-starter' });
      }

      // 13. Flashcards (GET / POST / DELETE + POST /:cardId/review SM-2)
      const fcColMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/flashcards$/.exec(pathname);
      if (fcColMatch && method === 'GET') {
        const bookId = fcColMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const includeAll = parsedUrl.searchParams.get('all') === '1';
        const cards = getFlashcardsList(data.userId);
        return sendJson(res, 200, { cards: includeAll ? cards : cards.filter((c) => c.bookId === bookId) });
      }

      if (fcColMatch && method === 'POST') {
        const bookId = fcColMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const body = await readJsonBody(req);
        const front = typeof body.front === 'string' ? body.front.trim().slice(0, 500) : '';
        const back = typeof body.back === 'string' ? body.back.trim().slice(0, 2000) : '';
        if (!front) return sendJson(res, 400, { error: 'bad_front' });
        const now = new Date().toISOString();
        const card = {
          id: body.id && isSafeId(body.id, ANN_ID_RE) ? body.id : `fc-${crypto.randomBytes(6).toString('hex')}`,
          bookId,
          front,
          back,
          anchor: body.anchor && typeof body.anchor === 'object' ? body.anchor : null,
          reps: 0,
          interval: 0,
          ease: 2.5,
          dueAt: now,
          createdAt: now,
          updatedAt: now,
        };
        const cards = getFlashcardsList(data.userId);
        cards.push(card);
        persist();
        return sendJson(res, 201, { card });
      }

      if (fcColMatch && method === 'DELETE') {
        const bookId = fcColMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        let cardId = parsedUrl.searchParams.get('id') || '';
        if (!cardId) {
          const body = await readJsonBody(req);
          cardId = typeof body.id === 'string' ? body.id : '';
        }
        if (!isSafeId(cardId, ANN_ID_RE)) return sendJson(res, 400, { error: 'bad_card_id' });
        const cards = getFlashcardsList(data.userId);
        const idx = cards.findIndex((c) => c.id === cardId && c.bookId === bookId);
        if (idx === -1) return sendTextError(res, 404, 'card_not_found');
        cards.splice(idx, 1);
        persist();
        return sendJson(res, 200, { deleted: true, id: cardId });
      }

      const fcItemMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/flashcards\/([a-zA-Z0-9._-]+)$/.exec(pathname);
      if (fcItemMatch && method === 'DELETE') {
        const bookId = fcItemMatch[1];
        const cardId = fcItemMatch[2];
        if (!isSafeBookId(bookId) || !isSafeId(cardId, ANN_ID_RE)) return sendTextError(res, 404, 'card_not_found');
        const { data } = getOrCreateSession(req, res);
        const cards = getFlashcardsList(data.userId);
        const idx = cards.findIndex((c) => c.id === cardId && c.bookId === bookId);
        if (idx === -1) return sendTextError(res, 404, 'card_not_found');
        cards.splice(idx, 1);
        persist();
        return sendJson(res, 200, { deleted: true, id: cardId });
      }

      const fcReviewMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/flashcards\/([a-zA-Z0-9._-]+)\/review$/.exec(pathname);
      if (fcReviewMatch && method === 'POST') {
        const bookId = fcReviewMatch[1];
        const cardId = fcReviewMatch[2];
        if (!isSafeBookId(bookId) || !isSafeId(cardId, ANN_ID_RE)) return sendTextError(res, 404, 'card_not_found');
        const { data } = getOrCreateSession(req, res);
        const body = await readJsonBody(req);
        const rating = typeof body.rating === 'string' ? body.rating.toLowerCase() : '';
        if (!['again', 'hard', 'good', 'easy'].includes(rating)) {
          return sendJson(res, 400, { error: 'bad_rating' });
        }
        const cards = getFlashcardsList(data.userId);
        const card = cards.find((c) => c.id === cardId && c.bookId === bookId);
        if (!card) return sendTextError(res, 404, 'card_not_found');
        applySm2Review(card, rating);
        persist();
        return sendJson(res, 200, { card });
      }

      // 14. Watermarked Export (md | json) with copy quota charging
      const exportMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/export$/.exec(pathname);
      if (exportMatch && method === 'GET') {
        const bookId = exportMatch[1];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'book_not_found');
        const { data } = getOrCreateSession(req, res);
        const manifest = readManifest(bookId);
        if (!manifest) return sendTextError(res, 404, 'book_not_found');
        const format = (parsedUrl.searchParams.get('format') || 'md').toLowerCase();
        if (format !== 'md' && format !== 'json') {
          return sendJson(res, 400, { error: 'bad_format' });
        }
        const annotations = getAnnotationsList(data.userId, bookId).filter((a) => !a.deleted);
        const quotedChars = annotations.reduce(
          (sum, a) => sum + (a.anchor && typeof a.anchor.quote === 'string' ? a.anchor.quote.length : 0),
          0
        );
        const { used, limit } = getQuota(bookId, data, manifest);
        let nextUsed = used;
        let nextRemaining = Math.max(0, limit - used);
        if (quotedChars > 0) {
          const dec = validateCopyQuotaDecision(used, limit, quotedChars);
          if (!dec.valid) {
            return sendJson(res, 400, { error: dec.error || 'bad_chars' });
          }
          if (!dec.allowed) {
            return sendJson(res, 403, {
              error: dec.error || 'copy_quota_exceeded',
              used: dec.used,
              limit: dec.limit,
              remaining: dec.remaining,
              requested: quotedChars,
            });
          }
          nextUsed = dec.used;
          nextRemaining = dec.remaining;
          data.copiedByBook[bookId] = nextUsed;
          persist();
        }
        const exportedAt = new Date().toISOString();
        const watermark = `${data.userId} • ${exportedAt}`;
        if (format === 'json') {
          return sendJson(
            res,
            200,
            {
              watermark,
              bookId,
              title: manifest.title || bookId,
              exportedAt,
              quotedChars,
              quota: { used: nextUsed, limit, remaining: nextRemaining },
              annotations,
            },
            { 'Content-Disposition': `attachment; filename="${bookId}-notes.json"` }
          );
        }
        const md = buildMarkdownExport(bookId, manifest.title, watermark, exportedAt, annotations);
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${bookId}-notes.md"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(md);
        return;
      }

      // 14b. Unified System Status (Mode 2 PDF + Open-KFX SVG + Parley Reflow + Plan D A11y + epub-core WASM)
      if (pathname === '/api/system/status' && method === 'GET') {
        let kfxOnline = false;
        let kfxBooks = [];
        let kfxEngine = null;
        try {
          const ac = new AbortController();
          const t = setTimeout(() => ac.abort(), 900);
          const r = await fetch(`${OPEN_KFX_URL}/api/books`, { signal: ac.signal });
          clearTimeout(t);
          if (r.ok) {
            const j = await r.json();
            kfxOnline = true;
            kfxBooks = (j.books || []).map((b) => b.bookId).filter(Boolean);
            kfxEngine = j.engine || 'rust-axum-open-kfx';
          }
        } catch {
          kfxOnline = false;
        }
        return sendJson(res, 200, {
          system: 'unified-ereader-v1',
          origin: `http://127.0.0.1:${PORT}`,
          engines: {
            mode2Pdf: {
              online: true,
              books: listBooks().length,
              role: 'Primary vector PDF.js + full 8-layer SDK',
            },
            openKfxSvg: {
              online: kfxOnline,
              engine: kfxEngine || 'rust-axum-open-kfx',
              upstream: OPEN_KFX_URL,
              books: kfxBooks,
              role: 'Zero-Chromium protected <defs>/<use> SVG (<text>=0)',
            },
            epubCoreWasm: {
              online: gatewayWasmReady,
              role: 'Shared Rust/WASM security, quota, grading & SM-2',
            },
          },
        });
      }

      // 14c. Same-origin reverse proxy to Open-KFX Rust gateway (/api/kfx/* -> OPEN_KFX_URL/*)
      if (pathname === '/api/kfx' || pathname.startsWith('/api/kfx/')) {
        const rawReqPath = (req.url || '/').split('?')[0];
        const rawSubPath = rawReqPath.startsWith('/api/kfx') ? (rawReqPath.slice('/api/kfx'.length) || '/') : (pathname.slice('/api/kfx'.length) || '/');
        const decodedRawSub = iterativeDecodePath(rawSubPath, 3);
        const subPath = pathname.slice('/api/kfx'.length) || '/';
        const decodedSub = iterativeDecodePath(subPath, 3);
        if (
          decodedRawSub === null ||
          decodedSub === null ||
          decodedRawSub.includes('\0') ||
          decodedSub.includes('\0') ||
          decodedRawSub.includes('\\') ||
          decodedSub.includes('\\') ||
          hasDotDotSegment(decodedRawSub) ||
          hasDotDotSegment(decodedSub) ||
          containsPrivateSegment(decodedRawSub) ||
          containsPrivateSegment(decodedSub) ||
          /\/private(\/|$)/i.test(decodedRawSub) ||
          /\/private(\/|$)/i.test(decodedSub)
        ) {
          return sendTextError(res, 404, 'not_found');
        }
        let upstreamUrl;
        try {
          upstreamUrl = new URL(`${subPath}${parsedUrl.search}`, OPEN_KFX_URL);
        } catch {
          return sendTextError(res, 400, 'bad_proxy_path');
        }
        const rawBody = (method === 'POST' || method === 'PUT' || method === 'PATCH')
          ? await new Promise((resolve, reject) => {
            const chunks = [];
            let total = 0;
            req.on('data', (c) => {
              total += c.length;
              if (total > MAX_BODY_BYTES) {
                reject(Object.assign(new Error('payload_too_large'), { status: 413 }));
                req.destroy();
                return;
              }
              chunks.push(c);
            });
            req.on('end', () => resolve(Buffer.concat(chunks)));
            req.on('error', reject);
          }).catch((err) => {
            if (err?.status === 413) { sendTextError(res, 413, 'payload_too_large'); return null; }
            sendTextError(res, 400, 'bad_request');
            return null;
          })
          : null;
        if (rawBody === null && (method === 'POST' || method === 'PUT' || method === 'PATCH')) return;

        const isManifestJson = method === 'GET' && /^\/api\/books\/[a-zA-Z0-9._-]+\/manifest$/.test(subPath);
        const fwdHeaders = {};
        if (req.headers['content-type']) fwdHeaders['content-type'] = req.headers['content-type'];
        if (req.headers.cookie) fwdHeaders.cookie = req.headers.cookie;
        if (rawBody) fwdHeaders['content-length'] = String(rawBody.length);

        await new Promise((resolve) => {
          const proxyReq = http.request(
            upstreamUrl,
            { method, headers: fwdHeaders, timeout: 5000 },
            (proxyRes) => {
              const outHeaders = {
                'Cache-Control': proxyRes.headers['cache-control'] || 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-Unified-Proxy': 'open-kfx',
              };
              if (proxyRes.headers['content-type']) outHeaders['Content-Type'] = proxyRes.headers['content-type'];
              if (proxyRes.headers['x-kfx-watermark']) outHeaders['X-Kfx-Watermark'] = proxyRes.headers['x-kfx-watermark'];
              if (proxyRes.headers['x-content-watermark']) outHeaders['X-Content-Watermark'] = proxyRes.headers['x-content-watermark'];
              if (proxyRes.headers['set-cookie']) {
                const rawCookies = Array.isArray(proxyRes.headers['set-cookie'])
                  ? proxyRes.headers['set-cookie']
                  : [proxyRes.headers['set-cookie']];
                outHeaders['Set-Cookie'] = rawCookies.map((c) => c.replace(/Path=\/[^;]*/i, 'Path=/'));
              }
              if (isManifestJson && proxyRes.statusCode === 200) {
                const chunks = [];
                proxyRes.on('data', (c) => chunks.push(c));
                proxyRes.on('end', () => {
                  try {
                    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    if (Array.isArray(data.pages)) {
                      for (const p of data.pages) {
                        if (typeof p.svgUrl === 'string' && p.svgUrl.startsWith('/api/')) {
                          p.svgUrl = `/api/kfx${p.svgUrl}`;
                        }
                        if (typeof p.geomUrl === 'string' && p.geomUrl.startsWith('/api/')) {
                          p.geomUrl = `/api/kfx${p.geomUrl}`;
                        }
                      }
                    }
                    const buf = Buffer.from(JSON.stringify(data), 'utf8');
                    outHeaders['Content-Type'] = 'application/json; charset=utf-8';
                    outHeaders['Content-Length'] = String(buf.length);
                    res.writeHead(200, outHeaders);
                    res.end(buf);
                  } catch {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'bad_kfx_manifest' }));
                  }
                  resolve();
                });
                return;
              }
              res.writeHead(proxyRes.statusCode || 502, outHeaders);
              proxyRes.pipe(res);
              proxyRes.on('end', resolve);
            },
          );
          proxyReq.on('timeout', () => {
            proxyReq.destroy();
            if (!res.headersSent) sendJson(res, 504, { error: 'open_kfx_timeout' });
            resolve();
          });
          proxyReq.on('error', () => {
            if (!res.headersSent) sendJson(res, 503, { error: 'open_kfx_offline', upstream: OPEN_KFX_URL });
            resolve();
          });
          if (rawBody && rawBody.length) proxyReq.write(rawBody);
          proxyReq.end();
        });
        return;
      }

      // Unknown /api/* route
      if (pathname.startsWith('/api/')) {
        return sendTextError(res, 404, 'not_found');
      }

      // 15. Protected signed resource streaming (tiles, thumbs, text JSON, forms JSON, PDF w/ Range 206)
      const assetMatch = /^\/books\/([a-zA-Z0-9._-]+)\/(.+)$/.exec(pathname);
      if (assetMatch) {
        const bookId = assetMatch[1];
        const rawRel = assetMatch[2];
        if (!isSafeBookId(bookId)) return sendTextError(res, 404, 'not_found');
        const normRel = normalizePosixRel(rawRel);
        // Reject private/ even if HMAC-signed!
        if (!normRel || containsPrivateSegment(rawRel) || containsPrivateSegment(normRel)) {
          return sendTextError(res, 404, 'not_found');
        }
        const exp = parsedUrl.searchParams.get('exp');
        const sig = parsedUrl.searchParams.get('sig');
        if (!verifySig(pathname, exp, sig)) {
          return sendJson(res, 403, { error: 'invalid_or_expired_signature' });
        }
        const bookRoot = path.resolve(artifactsDir, bookId);
        const fullPath = path.resolve(bookRoot, normRel);
        if (!isInsideDir(bookRoot, fullPath) || !fs.existsSync(fullPath)) {
          return sendTextError(res, 404, 'not_found');
        }
        const realBookRoot = fs.realpathSync(bookRoot);
        const realPath = fs.realpathSync(fullPath);
        if (
          !isInsideDir(realBookRoot, realPath) ||
          containsPrivateSegment(path.relative(realBookRoot, realPath)) ||
          fs.statSync(realPath).isDirectory()
        ) {
          return sendTextError(res, 404, 'not_found');
        }
        const watermarkHeader = `mode2-wm-${signPath(pathname, exp).slice(0, 12)}`;
        // Dynamically rewrite relative media/ paths inside forms.json to short-lived signed /books/:id/media/... URLs
        if (normRel.toLowerCase().endsWith('.forms.json')) {
          try {
            const formsObj = JSON.parse(fs.readFileSync(realPath, 'utf8'));
            const mediaExp = Math.floor(Date.now() / 1000) + ttlSec;
            const signMediaSrc = (rawSrc) => {
              if (typeof rawSrc !== 'string') return '';
              const cleaned = rawSrc.trim().replace(/^\.\//, '').replace(/^\/+/, '');
              if (!cleaned) return '';
              if (/^(javascript|data|vbscript|https?:)/i.test(cleaned)) return '';
              const normMedia = normalizePosixRel(cleaned);
              if (!normMedia || containsPrivateSegment(normMedia) || !normMedia.startsWith('media/') || !MEDIA_EXT_RE.test(normMedia)) {
                return '';
              }
              const mediaFile = resolveContainedPath(realBookRoot, normMedia);
              if (!mediaFile || fs.statSync(mediaFile).isDirectory()) return '';
              const urlPath = `/books/${bookId}/${normMedia}`;
              return `${urlPath}?exp=${mediaExp}&sig=${signPath(urlPath, mediaExp)}`;
            };
            if (formsObj && Array.isArray(formsObj.fields)) {
              for (const f of formsObj.fields) {
                if (!f || (f.kind !== 'media' && f.kind !== 'audio' && f.kind !== 'video')) continue;
                if (typeof f.src === 'string' && f.src.trim()) {
                  const signed = signMediaSrc(f.src);
                  f.src = signed;
                  if (signed) f.signedSrc = signed;
                }
                if (Array.isArray(f.tracks)) {
                  f.tracks = f.tracks.map((tr) => {
                    if (!tr || typeof tr !== 'object') return tr;
                    const signedTrack = signMediaSrc(tr.src);
                    return { ...tr, src: signedTrack, ...(signedTrack ? { signedSrc: signedTrack } : {}) };
                  }).filter((tr) => tr && tr.src);
                }
              }
            }
            return sendJson(res, 200, formsObj, {
              'X-Content-Watermark': watermarkHeader,
              'Cache-Control': 'private, no-store',
            });
          } catch {
            // fall through to raw file serve if JSON cannot be parsed
          }
        }
        const ext = path.extname(realPath).toLowerCase();
        return serveRangedFile(req, res, realPath, MIME[ext] || 'application/octet-stream', {
          'X-Content-Watermark': watermarkHeader,
        });
      }

      // 16. Strict allowlist static file serving
      const relRaw = pathname === '/' ? 'host.html' : pathname.replace(/^\/+/, '');
      const relNorm = normalizePosixRel(relRaw);
      if (
        !relNorm ||
        hasForbiddenSegment(relNorm) ||
        relNorm.startsWith('mode2-poc/artifacts/') ||
        relNorm.startsWith('mode2-poc/corpus/') ||
        relNorm.startsWith('mode2-poc/data/') ||
        !PUBLIC.some((re) => re.test(relNorm))
      ) {
        return sendTextError(res, 404, 'not_found');
      }
      const fullPath = path.resolve(ROOT_DIR, relNorm);
      if (!isInsideDir(ROOT_DIR, fullPath) || !fs.existsSync(fullPath)) {
        return sendTextError(res, 404, 'not_found');
      }
      const realRoot = fs.realpathSync(ROOT_DIR);
      const realPath = fs.realpathSync(fullPath);
      if (!isInsideDir(realRoot, realPath) || fs.statSync(realPath).isDirectory()) {
        return sendTextError(res, 404, 'not_found');
      }
      const ext = path.extname(realPath).toLowerCase();
      const ct = MIME[ext] || 'application/octet-stream';
      const fStat = fs.statSync(realPath);
      if (canGzip(req, ct, fStat.size)) {
        res.writeHead(200, {
          'Content-Type': ct,
          'Content-Encoding': 'gzip',
          'Vary': 'Accept-Encoding',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        fs.createReadStream(realPath).pipe(zlib.createGzip({ level: 6 })).pipe(res);
      } else {
        res.writeHead(200, {
          'Content-Type': ct,
          'Content-Length': fStat.size,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        fs.createReadStream(realPath).pipe(res);
      }
    } catch (err) {
      if (err && (err.status === 413 || err.code === 'payload_too_large')) {
        return sendTextError(res, 413, 'payload_too_large');
      }
      if (err && (err.status === 400 || err.code === 'invalid_json')) {
        return sendTextError(res, 400, 'invalid_json');
      }
      return sendTextError(res, 500, 'internal_error');
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const srv = createGatewayServer();
  srv.listen(PORT, '127.0.0.1', () => {
    const port = srv.address().port;
    const books = [];
    if (fs.existsSync(DEFAULT_ARTIFACTS_DIR)) {
      for (const name of fs.readdirSync(DEFAULT_ARTIFACTS_DIR)) {
        const mp = path.join(DEFAULT_ARTIFACTS_DIR, name, 'book-manifest.json');
        if (fs.existsSync(mp)) {
          try {
            const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
            books.push(`${name}(${m.pageCount}p)`);
          } catch {
            // ignore
          }
        }
      }
    }
    console.log(`Mode 2 Gateway running at http://127.0.0.1:${port}/host.html?backend=exact (TTL=${DEFAULT_TTL_SEC}s)`);
    console.log(`Pre-paginated books indexed: ${books.sort().join(', ') || '(none)'}`);
  });
}
