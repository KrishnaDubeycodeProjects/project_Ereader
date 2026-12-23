import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Mode 2 Local Authenticated Streaming Gateway (POC):
 * - Mints HMAC-SHA256 short-lived signed URLs (?exp=...&sig=...)
 * - Rejects expired or tampered URLs with HTTP 403
 * - Supports HTTP 206 Partial Content (Accept-Ranges: bytes) for PDF.js streaming
 * - Enforces server-tracked 10% copy quota per (sessionId, bookId)
 * - Serves repo root + mode2-poc/node_modules (DOMPurify, perfect-freehand, pdfjs-dist)
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const ARTIFACTS_DIR = path.join(ROOT_DIR, 'mode2-poc', 'artifacts');
const PORT = Number(process.env.PORT || 4173);
const TTL_SEC = Number(process.env.GATEWAY_TTL_SEC || 300);
const SECRET = process.env.GATEWAY_SECRET || crypto.randomBytes(32).toString('hex');

const sessions = new Map(); // sessionId -> { userId, copiedByBook: Map<bookId, number> }

const MIME = {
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
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function signPath(urlPath, exp) {
  return crypto.createHmac('sha256', SECRET).update(`${urlPath}|${exp}`).digest('hex').slice(0, 32);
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
  const m = /mode2_sid=([a-f0-9]+)/.exec(cookie);
  if (m && sessions.has(m[1])) return { sid: m[1], data: sessions.get(m[1]) };
  const sid = crypto.randomBytes(12).toString('hex');
  const data = { userId: `reader-${sid.slice(0, 6)}@publisher.local`, copiedByBook: new Map() };
  sessions.set(sid, data);
  res.setHeader('Set-Cookie', `mode2_sid=${sid}; HttpOnly; SameSite=Lax; Path=/`);
  return { sid, data };
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function listBooks() {
  if (!fs.existsSync(ARTIFACTS_DIR)) return [];
  const books = [];
  for (const name of fs.readdirSync(ARTIFACTS_DIR)) {
    const mp = path.join(ARTIFACTS_DIR, name, 'book-manifest.json');
    if (fs.existsSync(mp)) {
      const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
      books.push({ bookId: name, title: m.title, pageCount: m.pageCount, dir: m.dir });
    }
  }
  return books.sort((a, b) => a.bookId.localeCompare(b.bookId));
}

function serveRangedFile(req, res, filePath, contentType, extraHeaders = {}) {
  const stat = fs.statSync(filePath);
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
      if (start <= end && start < stat.size) {
        res.writeHead(206, {
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1,
          'Cache-Control': 'private, no-store',
          ...extraHeaders,
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Content-Length': stat.size,
    'Cache-Control': 'private, no-store',
    ...extraHeaders,
  });
  fs.createReadStream(filePath).pipe(res);
}

export function createGatewayServer() {
  return http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    // 1. List pre-paginated books
    if (pathname === '/api/books') {
      return sendJson(res, 200, { books: listBooks() });
    }

    // 2. Mint session + signed manifest URLs
    if (pathname === '/api/session' && req.method === 'POST') {
      const { sid, data } = getOrCreateSession(req, res);
      return sendJson(res, 200, { sessionId: sid, userId: data.userId, ttlSec: TTL_SEC });
    }

    // 3. Signed book manifest with per-page signed URLs
    const manMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/manifest$/.exec(pathname);
    if (manMatch) {
      const bookId = manMatch[1];
      const { data } = getOrCreateSession(req, res);
      const mp = path.join(ARTIFACTS_DIR, bookId, 'book-manifest.json');
      if (!fs.existsSync(mp)) return sendJson(res, 404, { error: 'book_not_found' });
      const manifest = JSON.parse(fs.readFileSync(mp, 'utf8'));
      const exp = Math.floor(Date.now() / 1000) + TTL_SEC;
      const sign = (p) => `${p}?exp=${exp}&sig=${signPath(p, exp)}`;
      const signedPages = manifest.pages.map((p) => ({
        ...p,
        webp1xUrl: sign(`/books/${bookId}/${p.webp1x}`),
        webp2xUrl: sign(`/books/${bookId}/${p.webp2x}`),
        thumbUrl: sign(`/books/${bookId}/${p.thumb}`),
        textUrl: sign(`/books/${bookId}/${p.text}`),
      }));
      return sendJson(res, 200, {
        ...manifest,
        watermark: `${data.userId} • ${new Date().toISOString().slice(0, 16)}Z`,
        pdfUrl: sign(`/books/${bookId}/${manifest.artifacts.pdf}`),
        pageMapUrl: sign(`/books/${bookId}/${manifest.artifacts.pageMap}`),
        pages: signedPages,
      });
    }

    // 4. Server-enforced 10% copy quota
    const copyMatch = /^\/api\/books\/([a-zA-Z0-9._-]+)\/events\/copy$/.exec(pathname);
    if (copyMatch && req.method === 'POST') {
      const bookId = copyMatch[1];
      const { data } = getOrCreateSession(req, res);
      const mp = path.join(ARTIFACTS_DIR, bookId, 'book-manifest.json');
      if (!fs.existsSync(mp)) return sendJson(res, 404, { error: 'book_not_found' });
      const manifest = JSON.parse(fs.readFileSync(mp, 'utf8'));
      const body = await readJsonBody(req);
      const reqChars = Math.max(0, Number(body.chars || 0));
      const limit = Math.max(50, Math.floor((manifest.totalChars || 500) * 0.1));
      const used = data.copiedByBook.get(bookId) || 0;
      if (used + reqChars > limit) {
        return sendJson(res, 403, { error: 'copy_quota_exceeded', used, limit, remaining: Math.max(0, limit - used) });
      }
      data.copiedByBook.set(bookId, used + reqChars);
      return sendJson(res, 200, { allowed: true, used: used + reqChars, limit, remaining: limit - (used + reqChars) });
    }

    // 5. Protected signed resource streaming (WebP tiles, thumbs, text JSON, PDF w/ Range 206)
    const assetMatch = /^\/books\/([a-zA-Z0-9._-]+)\/(.+)$/.exec(pathname);
    if (assetMatch) {
      const exp = parsedUrl.searchParams.get('exp');
      const sig = parsedUrl.searchParams.get('sig');
      if (!verifySig(pathname, exp, sig)) {
        return sendJson(res, 403, { error: 'invalid_or_expired_signature' });
      }
      const bookId = assetMatch[1];
      const rel = assetMatch[2];
      const bookRoot = path.resolve(ARTIFACTS_DIR, bookId);
      const fullPath = path.resolve(bookRoot, rel);
      if (!fullPath.startsWith(bookRoot) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        return sendJson(res, 404, { error: 'asset_not_found' });
      }
      const ext = path.extname(fullPath).toLowerCase();
      const watermarkHeader = `mode2-wm-${signPath(pathname, exp).slice(0, 12)}`;
      return serveRangedFile(req, res, fullPath, MIME[ext] || 'application/octet-stream', {
        'X-Content-Watermark': watermarkHeader,
      });
    }

    // 6. Serve static repo root (host.html, sdk/, pkg/, samples/, mode2-poc/node_modules/)
    const relPath = pathname === '/' ? 'host.html' : pathname.replace(/^\/+/, '');
    const fullPath = path.resolve(ROOT_DIR, relPath);
    if (!fullPath.startsWith(ROOT_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(fullPath).pipe(res);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const srv = createGatewayServer();
  srv.listen(PORT, '127.0.0.1', () => {
    const port = srv.address().port;
    console.log(`Mode 2 Gateway running at http://127.0.0.1:${port}/host.html?backend=exact (TTL=${TTL_SEC}s)`);
    console.log(`Pre-paginated books indexed: ${listBooks().map((b) => `${b.bookId}(${b.pageCount}p)`).join(', ') || '(none)'}`);
  });
}
