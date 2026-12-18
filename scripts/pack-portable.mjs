import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

function buildClassicWasmRuntime(proJsSource) {
  return proJsSource
    .replace(/^export class /gm, 'class ')
    .replace(/^export function /gm, 'function ')
    .replace(/import\.meta\.url/g, 'window.location.href')
    .replace(/^export \{[^}]+\};?\s*$/gm, '');
}

function buildClassicSdkRuntime(sdkJsSource) {
  return sdkJsSource
    .replace(/^import\s+initWasm,\s*\{\s*EpubEngine\s*\}\s+from\s+['"][^'"]+['"];?\s*/m, '')
    .replace(/^export\s+async\s+function\s+/gm, 'async function ')
    .replace(/^export\s+class\s+/gm, 'class ')
    .replace(/\binitWasm\b/g, '__wbg_init');
}

function main() {
  const hostHtml = fs.readFileSync(path.join(ROOT_DIR, 'host.html'), 'utf8');
  const proJs = fs.readFileSync(path.join(ROOT_DIR, 'pkg', 'pro.js'), 'utf8');
  const sdkJs = fs.readFileSync(path.join(ROOT_DIR, 'sdk', 'epub-renderer.js'), 'utf8');
  const wasmBase64 = fs.readFileSync(path.join(ROOT_DIR, 'pkg', 'pro_bg.wasm')).toString('base64');

  const embeddedFiles = {
    './samples/chapter1.xhtml': fs.readFileSync(path.join(ROOT_DIR, 'samples', 'chapter1.xhtml'), 'utf8'),
    './samples/chapter2.xhtml': fs.readFileSync(path.join(ROOT_DIR, 'samples', 'chapter2.xhtml'), 'utf8'),
    './samples/epub.css': fs.readFileSync(path.join(ROOT_DIR, 'samples', 'epub.css'), 'utf8'),
    './samples/diagram.svg': fs.readFileSync(path.join(ROOT_DIR, 'samples', 'diagram.svg'), 'utf8'),
  };

  // Build normalized lookup table (filename & relative path) for offline file:// resolution
  const inlineAssets = {};
  for (const [key, content] of Object.entries(embeddedFiles)) {
    inlineAssets[key] = content;
    inlineAssets[key.replace(/^\.\//, '')] = content;
    inlineAssets[path.basename(key)] = content;
  }

  const bootstrapScript = `
<script>
(function() {
  const WASM_B64 = ${JSON.stringify(wasmBase64)};
  const INLINE_ASSETS = ${JSON.stringify(inlineAssets)};

  function decodeBase64ToUint8(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function lookupInlineAsset(url) {
    if (!url) return null;
    if (Object.prototype.hasOwnProperty.call(INLINE_ASSETS, url)) return INLINE_ASSETS[url];
    const clean = String(url).split('?')[0].split('#')[0];
    const parts = clean.split('/');
    const base = parts[parts.length - 1];
    if (Object.prototype.hasOwnProperty.call(INLINE_ASSETS, base)) return INLINE_ASSETS[base];
    return null;
  }

  const origFetch = window.fetch.bind(window);
  window.fetch = async function(input, init) {
    const urlStr = typeof input === 'string' ? input : (input && input.url) || '';
    const hit = lookupInlineAsset(urlStr);
    if (hit !== null) {
      return new Response(new TextEncoder().encode(hit), {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }
    return origFetch(input, init);
  };

  ${buildClassicWasmRuntime(proJs)}
  ${buildClassicSdkRuntime(sdkJs)}

  const origCreateEpubReader = createEpubReader;
  window.__createPortableEpubReader = async function(options) {
    const wasmBytes = decodeBase64ToUint8(WASM_B64);
    return await origCreateEpubReader(
      Object.assign({}, options, {
        wasmInput: wasmBytes,
        assetFetcher: async (assetUrl) => {
          const hit = lookupInlineAsset(assetUrl);
          if (hit !== null) return new TextEncoder().encode(hit);
          return await defaultFetchBytes(assetUrl);
        },
      }),
    );
  };
})();
</script>`;

  // Replace the ES module loader block in host.html with classic portable bootstrap
  const portableHtml = hostHtml
    .replace(
      /<script type="module">\s*import\s+\{\s*createEpubReader\s*\}\s+from\s+'\.\/sdk\/epub-renderer\.js';/,
      `${bootstrapScript}\n  <script>\n    const createEpubReader = window.__createPortableEpubReader;`,
    )
    .replace(
      /const resp = await fetch\(new URL\(url, window\.location\.href\)\.href\);/,
      `const resp = await fetch(url);`,
    );

  fs.mkdirSync(DIST_DIR, { recursive: true });
  const outPath = path.join(DIST_DIR, 'portable-epub-reader.html');
  fs.writeFileSync(outPath, portableHtml, 'utf8');
  console.log(`Generated ${outPath} (${fs.statSync(outPath).size} bytes)`);
}

main();
