import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 4173);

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
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function isInsideDir(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function sendNotFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end('Not found');
}

function isForbiddenRelPath(relPosix) {
  if (!relPosix || relPosix.includes('\0') || relPosix.includes('\\')) return true;
  const parts = relPosix.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) return true;
  const lower = relPosix.toLowerCase();
  if (lower === 'mode2-poc/data' || lower.startsWith('mode2-poc/data/')) return true;
  if (lower.startsWith('mode2-poc/artifacts/') && parts.some((seg) => seg.toLowerCase() === 'private')) return true;
  return false;
}

const server = http.createServer((req, res) => {
  let reqPath;
  try {
    reqPath = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end('Bad request');
    return;
  }

  if (reqPath.includes('\0') || reqPath.includes('\\')) {
    sendNotFound(res);
    return;
  }

  const rawRel = reqPath === '/' ? 'host.html' : reqPath.replace(/^\/+/, '');
  const relPosix = path.posix.normalize(rawRel);
  if (relPosix.startsWith('/') || isForbiddenRelPath(relPosix)) {
    sendNotFound(res);
    return;
  }

  const fullPath = path.resolve(ROOT_DIR, relPosix);
  if (!isInsideDir(ROOT_DIR, fullPath) || !fs.existsSync(fullPath)) {
    sendNotFound(res);
    return;
  }

  let realRoot;
  let realPath;
  try {
    realRoot = fs.realpathSync(ROOT_DIR);
    realPath = fs.realpathSync(fullPath);
  } catch {
    sendNotFound(res);
    return;
  }

  const realRelPosix = path.relative(realRoot, realPath).split(path.sep).join('/');
  if (!isInsideDir(realRoot, realPath) || isForbiddenRelPath(realRelPosix) || fs.statSync(realPath).isDirectory()) {
    sendNotFound(res);
    return;
  }

  const ext = path.extname(realPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(realPath).pipe(res);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
    console.log(`Port ${PORT} unavailable (${err.code}), picking an open port...`);
    server.listen(0, '127.0.0.1');
  } else {
    console.error(err);
    process.exit(1);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const { port } = server.address();
  console.log(`E-Publication WASM server running at:`);
  console.log(`  Reader UI:     http://127.0.0.1:${port}/host.html`);
  console.log(`  Source Editor: http://127.0.0.1:${port}/index.html`);
});
