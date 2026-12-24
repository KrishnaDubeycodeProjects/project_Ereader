#!/usr/bin/env node
/**
 * Unified E-Publication System Launcher
 * Starts:
 *   1. Open-KFX zero-Chromium Rust gateway (port 4192, if binary exists & port free)
 *   2. Mode 2 unified gateway + reverse proxy + reader UI (port 4173)
 * Single entry point: http://127.0.0.1:4173/?backend=exact
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const KFX_PORT = Number(process.env.OPEN_KFX_PORT || 4192);
const MODE2_PORT = Number(process.env.PORT || 4173);

function isPortOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.setTimeout(350);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => { sock.destroy(); resolve(false); });
    sock.once('timeout', () => { sock.destroy(); resolve(false); });
  });
}

function findKfxBinary() {
  const exe = process.platform === 'win32' ? 'kfx-gateway.exe' : 'kfx-gateway';
  const candidates = [
    { bin: path.join(ROOT, 'open-kfx', 'target', 'release', exe), cwd: path.join(ROOT, 'open-kfx') },
    { bin: path.join(ROOT, '..', 'open-kfx', 'target', 'release', exe), cwd: path.join(ROOT, '..', 'open-kfx') },
  ];
  return candidates.find((c) => fs.existsSync(c.bin)) || null;
}

const children = [];
function shutdown() {
  for (const child of children) {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

async function main() {
  const kfxUp = await isPortOpen(KFX_PORT);
  if (kfxUp) {
    console.log(`[UNIFIED] Open-KFX Rust gateway already listening on :${KFX_PORT}`);
  } else {
    const found = findKfxBinary();
    if (found) {
      const kfx = spawn(found.bin, [], {
        cwd: found.cwd,
        env: { ...process.env, PORT: String(KFX_PORT), OPEN_KFX_DIR: found.cwd },
        stdio: 'inherit',
      });
      children.push(kfx);
      kfx.on('exit', (code) => console.log(`[UNIFIED] Open-KFX exited (${code})`));
    } else {
      console.log('[UNIFIED] Open-KFX binary not built yet — running Mode 2 PDF + Plan D (build with: cd open-kfx && cargo build --release)');
    }
  }

  const gw = spawn(process.execPath, [path.join(ROOT, 'mode2-poc', 'gateway', 'server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(MODE2_PORT),
      OPEN_KFX_URL: `http://127.0.0.1:${KFX_PORT}`,
    },
    stdio: 'inherit',
  });
  children.push(gw);
  gw.on('exit', (code) => {
    console.log(`[UNIFIED] Gateway exited (${code})`);
    shutdown();
  });

  console.log(`\n============================================================`);
  console.log(`  Unified E-Publication Engine running at:`);
  console.log(`  -> http://127.0.0.1:${MODE2_PORT}/?backend=exact`);
  console.log(`  -> System status: http://127.0.0.1:${MODE2_PORT}/api/system/status`);
  console.log(`  -> Modes: Exact PDF | KFX Protected SVG | Parley Reflow | Plan D A11y`);
  console.log(`============================================================\n`);
}

main().catch((err) => {
  console.error('[UNIFIED] Failed to start:', err);
  shutdown();
});
