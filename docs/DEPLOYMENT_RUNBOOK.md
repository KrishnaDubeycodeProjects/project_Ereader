# Deployment Runbook — Mode 2 Unified E-Reader Gateway & Worker

This runbook documents production deployment, configuration, probes, rate limits, backup/rollback, Docker image pinning, and the security boundary of the Mode 2 authenticated streaming gateway (`mode2-poc/gateway/server.mjs`) and pre-pagination worker (`mode2-poc/worker/render-book.mjs`).

## 1. Environment Variables

| Variable | Required in prod | Default | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | Yes (`production`) | unset | Enables fail-fast validation for `GATEWAY_SECRET` and `UPLOAD_API_KEY`. |
| `GATEWAY_SECRET` | **Yes** (`>= 16` chars) | random ephemeral (dev only, logs warning) | HMAC-SHA256 signing key for short-lived `/books/:id/...` asset URLs and watermarks. |
| `UPLOAD_API_KEY` | **Yes** | unset (open in dev) | Protects `POST /api/books/upload`. Accepted via `Authorization: Bearer <key>` or `X-Upload-Key` (constant-time check). |
| `PORT` | No | `4173` | Listening port on `127.0.0.1` (terminate public TLS at a reverse proxy). |
| `OPEN_KFX_URL` | No | `http://127.0.0.1:4192` | Internal upstream URL for `/api/kfx/*` protected SVG proxy. |
| `GATEWAY_TTL_SEC` | No | `300` | Signed URL expiration TTL in seconds. |
| `MAX_UPLOAD_BYTES` | No | `67108864` (64 MiB) | Maximum EPUB upload size accepted by `POST /api/books/upload`. |
| `FORCE_SECURE_COOKIE` | No | `0` | Set `1` to force `; Secure` on `mode2_sid` and HSTS regardless of proxy header. |
| `TRUST_PROXY` | No | `0` | Set `1` only behind a trusted reverse proxy to read client IP from the first hop of `X-Forwarded-For` for rate limiting. |
| `RATE_UPLOAD_PER_MIN` | No | `10` | Per-IP sliding-window cap for `POST /api/books/upload`. |
| `RATE_SEARCH_PER_MIN` | No | `120` | Per-IP sliding-window cap for `GET /api/books/:id/search`. |
| `RATE_COPY_PER_MIN` | No | `120` | Per-IP sliding-window cap for `POST /api/books/:id/events/copy`. |
| `SOURCE_DATE_EPOCH` | No | unset (use fixed epoch in CI) | Deterministic PDF metadata timestamp (`CreationDate` / `ModDate`) for `render-book.mjs` and `scripts/repair-artifacts.mjs`. |
| `BLOCK_EPUB_JS` | No | `0` (kept enabled) | When `0`, EPUB `<script>` runs inside the **air-gapped** pre-pagination worker (all external network requests remain aborted; client viewers still receive static PDFs). Set `BLOCK_EPUB_JS=1` to strip and disable EPUB scripts before rendering untrusted third-party uploads. |

## 2. TLS, Security Headers & Session Cookies

Run the gateway behind a TLS-terminating reverse proxy (Caddy, nginx, Envoy, or cloud ALB) that forwards `X-Forwarded-Proto: https`, `Host`, and (when `TRUST_PROXY=1`) overwrites/appends `X-Forwarded-For`.

Every gateway response includes:

- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`
- `X-Frame-Options: SAMEORIGIN`
- `Strict-Transport-Security: max-age=31536000; includeSubDomains` (when `X-Forwarded-Proto: https` or `FORCE_SECURE_COOKIE=1`)

Session cookies (`mode2_sid`) are always set with `HttpOnly; SameSite=Lax; Path=/`, and automatically include `; Secure` under HTTPS or `FORCE_SECURE_COOKIE=1`.

Mutating `/api/*` requests (`POST`, `PUT`, `DELETE`) enforce an `Origin` vs `Host` CSRF check (`403 { "error": "origin_mismatch" }`).

## 3. Health & Readiness Probes

- **Liveness**: `GET /healthz`
  - Returns `200 { "ok": true, "uptimeSec": <n>, "pid": <n> }`
- **Readiness**: `GET /readyz`
  - Returns `200 { "ok": true, "artifactsReadable": true, "books": <count>, "wasmReady": <bool> }`
  - Returns `503` if `artifactsDir` is missing or unreadable.

Configure Kubernetes/load-balancer liveness on `/healthz` and readiness on `/readyz`.

## 4. Rate Limits

Per-IP 60-second sliding-window limits return `429 { "error": "rate_limited" }` with a `Retry-After` header (seconds):

- `POST /api/books/upload`: `RATE_UPLOAD_PER_MIN` (default `10/min`)
- `GET /api/books/:id/search`: `RATE_SEARCH_PER_MIN` (default `120/min`)
- `POST /api/books/:id/events/copy`: `RATE_COPY_PER_MIN` (default `120/min`)

Note: Limits are in-process per gateway instance; for multi-replica deployments enforce global limits at the ingress/API gateway as well.

## 5. Upload Safety, Backup & Rollback

### Atomic Uploads & Overwrites
- `POST /api/books/upload` requires `UPLOAD_API_KEY` whenever set (mandatory when `NODE_ENV=production`).
- Without `?overwrite=1`, colliding slugs are auto-suffixed (`-2`, `-3`, …). Existing books are never deleted.
- Uploads stage and render into a hidden sibling temp directory (`.staging-<bookId>-<rand>`) inside `artifactsDir`.
- Only after `render-book.mjs` exits `0` does the gateway remove temporary `staged/` files and atomically swap into `artifacts/<bookId>` (moving the previous version to `.bak-<bookId>-<rand>`, renaming the new dir in, and cleaning up the backup; rolling back the backup if the swap fails).

### Backups
Back up two paths together on a scheduled snapshot:
1. `mode2-poc/data/state.json` — sessions, reading progress, annotations/tombstones, workbook responses, flashcards, playlists (written atomically via `.tmp` + rename with Windows `EPERM`/`EBUSY` retry).
2. `mode2-poc/artifacts/` — pre-paginated book manifests, PDFs, thumbnails, `text.json`, `forms.json`, server-only `search-index.json`, and `private/answer-key.json`.

### Rollback
1. Stop gateway traffic / drain requests.
2. Restore the previous container image or git revision.
3. If rolling back state or a book artifact, atomically swap the snapshot copy back into place (`state.json` and/or `artifacts/<bookId>`).
4. Start the gateway and verify `GET /readyz` returns `200` and `node tests/verify-unified-system.mjs` passes.

## 6. Docker Worker Build & Digest Pinning

`mode2-poc/Dockerfile` builds a multi-stage air-gapped worker image containing `prepag-cli`, Node.js 22, production npm deps (including `playwright`), Noto/CJK/emoji fonts, and pinned `chrome-headless-shell`.

1. Pin base images by immutable `@sha256` digest in CI before releasing:
   - `rust:bookworm@sha256:<digest>`
   - `node:22-bookworm-slim@sha256:<digest>`
   - `debian:bookworm-slim@sha256:<digest>`
2. Provide the exact SHA-256 of the Chrome for Testing zip (build fails closed if empty unless `ALLOW_UNVERIFIED_CFT=1` is passed for dev):
   ```sh
   docker build \
     -f mode2-poc/Dockerfile \
     --build-arg CFT_VERSION=159.0.8154.112 \
     --build-arg CFT_SHA256=<sha256-of-chrome-headless-shell-linux64.zip> \
     -t prepag-worker:release .
   ```
3. The container includes a `HEALTHCHECK` verifying `node`, executable `/usr/local/bin/prepag-cli`, and readable `/opt/prepag/mode2-poc/worker/render-book.mjs`.

## 7. Honest Security Boundary (DRM & Copy Quota)

The Mode 2 gateway enforces authenticated, short-lived HMAC-signed streaming, server-only `search-index.json` / `private/answer-key.json` isolation, watermarked exports, and server-tracked copy quotas (`events/copy` and `/export`). These controls raise friction against bulk scraping and unauthorized extraction, **but they are not hardware DRM**:

- Anything rendered on a user's screen can be captured via OS screenshots, camera/analog capture, or browser developer tools.
- Copy quotas track cooperative clipboard/export requests per session (`mode2_sid`); clearing cookies or using multiple sessions resets session-scoped counters unless tied to an external IdP/account store.
- Treat `private/answer-key.json` and `search-index.json` as strictly server-side assets; never expose `mode2-poc/artifacts/` directly via a static web server.
