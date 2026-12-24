use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use book_ir::BookIrV1;
use epub_core::mode2::{apply_sm2_review, validate_copy_quota};
use hmac::{Hmac, Mac};
use rand::RngCore;
use reflow_ir::ReflowEngine;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path as StdPath, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use svg_protect::shuffle_svg_ids_for_session;
use tower_http::limit::RequestBodyLimitLayer;

type HmacSha256 = Hmac<Sha256>;
const TTL_SECS: u64 = 300;
const MAX_BODY_BYTES: usize = 64 * 1024;

struct AppState {
    books_root: PathBuf,
    web_root: PathBuf,
    hmac_secret: [u8; 32],
    books: HashMap<String, Arc<BookIrV1>>,
    copy_used: Mutex<HashMap<(String, String), u64>>,
    reflow: Mutex<ReflowEngine>,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn is_safe_slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_inside_dir(base: &StdPath, candidate: &StdPath) -> bool {
    let Ok(real_base) = fs::canonicalize(base) else { return false };
    let Ok(real_cand) = fs::canonicalize(candidate) else { return false };
    if real_cand == real_base {
        return false;
    }
    let rel = real_cand.strip_prefix(&real_base);
    matches!(rel, Ok(r) if !r.components().any(|c| matches!(c, Component::ParentDir)))
}

fn sign_path(secret: &[u8], pathname: &str, exp: u64) -> String {
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key");
    mac.update(pathname.as_bytes());
    mac.update(b"|");
    mac.update(exp.to_string().as_bytes());
    let d = mac.finalize().into_bytes();
    hex::encode(&d[..16])
}

fn verify_signed(secret: &[u8], pathname: &str, exp: Option<u64>, sig: Option<&str>) -> bool {
    let (Some(exp), Some(sig_hex)) = (exp, sig) else { return false };
    if now_secs() > exp {
        return false;
    }
    let Ok(sig_bytes) = hex::decode(sig_hex) else { return false };
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key");
    mac.update(pathname.as_bytes());
    mac.update(b"|");
    mac.update(exp.to_string().as_bytes());
    let expected = mac.finalize().into_bytes();
    sig_bytes.len() == 16 && constant_time_eq(&expected[..16], &sig_bytes)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn get_or_mint_session(headers: &HeaderMap) -> (String, Option<String>) {
    if let Some(cookie_val) = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) {
        for part in cookie_val.split(';') {
            let t = part.trim();
            if let Some(sid) = t.strip_prefix("kfx_sid=") {
                if !sid.is_empty() && sid.len() <= 64 && sid.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return (sid.to_string(), None);
                }
            }
        }
    }
    let mut raw = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut raw);
    let sid = hex::encode(raw);
    let set_cookie = format!("kfx_sid={sid}; HttpOnly; SameSite=Lax; Path=/");
    (sid, Some(set_cookie))
}

fn apply_protected_headers(resp: &mut Response, sid: &str, set_cookie: Option<String>) {
    let h = resp.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    if let Ok(wm) = HeaderValue::from_str(&format!("kfx-{} • ts={}", &sid[..sid.len().min(8)], now_secs())) {
        h.insert("X-Content-Watermark", wm);
    }
    if let Some(sc) = set_cookie {
        if let Ok(hv) = HeaderValue::from_str(&sc) {
            h.append(header::SET_COOKIE, hv);
        }
    }
}

async fn index_html(State(st): State<Arc<AppState>>) -> Response {
    let idx = st.web_root.join("index.html");
    match fs::read_to_string(&idx) {
        Ok(html) => Html(html).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "web/index.html missing").into_response(),
    }
}

async fn list_books(State(st): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let mut list: Vec<serde_json::Value> = st
        .books
        .values()
        .map(|b| {
            serde_json::json!({
                "bookId": b.book_id,
                "title": b.title,
                "language": b.language,
                "dir": b.dir,
                "pageCount": b.pages.len(),
                "totalChars": b.total_chars,
                "copyLimit": b.copy_limit,
                "mode": "open-kfx-protected-svg",
            })
        })
        .collect();
    list.sort_by(|a, b| a["bookId"].as_str().cmp(&b["bookId"].as_str()));
    Json(serde_json::json!({ "books": list, "engine": "rust-axum-open-kfx" }))
}

async fn get_manifest(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(book_id): AxumPath<String>,
) -> Response {
    if !is_safe_slug(&book_id) {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error":"bad_book_id"}))).into_response();
    }
    let Some(book) = st.books.get(&book_id) else {
        return (StatusCode::NOT_FOUND, Json(serde_json::json!({"error":"book_not_found"}))).into_response();
    };
    let (sid, set_cookie) = get_or_mint_session(&headers);
    let exp = now_secs() + TTL_SECS;
    let used = *st
        .copy_used
        .lock()
        .unwrap()
        .get(&(sid.clone(), book_id.clone()))
        .unwrap_or(&0);
    let pages: Vec<serde_json::Value> = book
        .pages
        .iter()
        .map(|p| {
            let svg_path = format!("/api/books/{book_id}/pages/{}/svg", p.index);
            let geom_path = format!("/api/books/{book_id}/pages/{}/geometry", p.index);
            let svg_sig = sign_path(&st.hmac_secret, &svg_path, exp);
            let geom_sig = sign_path(&st.hmac_secret, &geom_path, exp);
            serde_json::json!({
                "index": p.index,
                "id": p.id,
                "spineHref": p.spine_href,
                "widthPx": p.width_px,
                "heightPx": p.height_px,
                "dir": p.dir,
                "wordCount": p.words.len(),
                "svgUrl": format!("{svg_path}?exp={exp}&sig={svg_sig}"),
                "geomUrl": format!("{geom_path}?exp={exp}&sig={geom_sig}"),
            })
        })
        .collect();

    let mut resp = Json(serde_json::json!({
        "schemaVersion": book.schema_version,
        "bookId": book.book_id,
        "title": book.title,
        "language": book.language,
        "dir": book.dir,
        "mode": "open-kfx-protected-svg",
        "pageCount": book.pages.len(),
        "totalChars": book.total_chars,
        "copyQuota": {
            "limit": book.copy_limit,
            "used": used,
            "remaining": book.copy_limit.saturating_sub(used),
        },
        "watermark": format!("kfx-{} • {}", &sid[..sid.len().min(8)], book.book_id),
        "pages": pages,
    }))
    .into_response();
    apply_protected_headers(&mut resp, &sid, set_cookie);
    resp
}

#[derive(Deserialize)]
struct SignedQuery {
    exp: Option<u64>,
    sig: Option<String>,
}

async fn get_page_svg(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((book_id, page_idx)): AxumPath<(String, u32)>,
    Query(q): Query<SignedQuery>,
) -> Response {
    let pathname = format!("/api/books/{book_id}/pages/{page_idx}/svg");
    if !is_safe_slug(&book_id) || !verify_signed(&st.hmac_secret, &pathname, q.exp, q.sig.as_deref()) {
        return (StatusCode::FORBIDDEN, Json(serde_json::json!({"error":"invalid_or_expired_signature"}))).into_response();
    }
    let Some(book) = st.books.get(&book_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(page) = book.pages.get(page_idx as usize) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let book_dir = st.books_root.join(&book_id);
    let svg_path = book_dir.join(&page.svg_file);
    if !is_inside_dir(&book_dir, &svg_path) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(raw_svg) = fs::read_to_string(&svg_path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (sid, set_cookie) = get_or_mint_session(&headers);
    // Kindle-style per-session randomized <defs> glyph IDs!
    let shuffled = shuffle_svg_ids_for_session(&raw_svg, &st.hmac_secret, &sid, page_idx);
    let mut resp = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "image/svg+xml; charset=utf-8")],
        shuffled,
    )
        .into_response();
    apply_protected_headers(&mut resp, &sid, set_cookie);
    resp
}

async fn get_page_geometry(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath((book_id, page_idx)): AxumPath<(String, u32)>,
    Query(q): Query<SignedQuery>,
) -> Response {
    let pathname = format!("/api/books/{book_id}/pages/{page_idx}/geometry");
    if !is_safe_slug(&book_id) || !verify_signed(&st.hmac_secret, &pathname, q.exp, q.sig.as_deref()) {
        return (StatusCode::FORBIDDEN, Json(serde_json::json!({"error":"invalid_or_expired_signature"}))).into_response();
    }
    let Some(book) = st.books.get(&book_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(geom) = book.protected_page_geometry(page_idx as usize) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (sid, set_cookie) = get_or_mint_session(&headers);
    let mut resp = Json(geom).into_response();
    apply_protected_headers(&mut resp, &sid, set_cookie);
    resp
}

#[derive(Deserialize)]
struct CopyReq {
    page: usize,
    #[serde(rename = "wordIndices")]
    word_indices: Vec<u32>,
}

/// Server-gated copy endpoint: client sends ONLY `{ page, wordIndices[] }`.
/// Authoritative text lives exclusively in `book.ir.rkyv` on the server; text is returned
/// ONLY if the request passes `epub_core::mode2::validate_copy_quota`.
async fn copy_selected(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(book_id): AxumPath<String>,
    Json(req): Json<CopyReq>,
) -> Response {
    if !is_safe_slug(&book_id) || req.word_indices.is_empty() || req.word_indices.len() > 2000 {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error":"bad_selection"}))).into_response();
    }
    let Some(book) = st.books.get(&book_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let text = match book.extract_selected_text(req.page, &req.word_indices) {
        Ok(t) => t,
        Err(e) => return (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": e}))).into_response(),
    };
    let char_count = text.chars().count() as f64;
    let (sid, set_cookie) = get_or_mint_session(&headers);
    let mut used_map = st.copy_used.lock().unwrap();
    let key = (sid.clone(), book_id);
    let used = *used_map.get(&key).unwrap_or(&0);
    let dec = validate_copy_quota(used, book.copy_limit, char_count);
    if !dec.allowed {
        let mut resp = (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "allowed": false,
                "reason": dec.error,
                "used": dec.used,
                "limit": dec.limit,
                "remaining": dec.remaining,
                "engine": "rust-epub-core",
            })),
        )
            .into_response();
        apply_protected_headers(&mut resp, &sid, set_cookie);
        return resp;
    }
    used_map.insert(key, dec.used);
    drop(used_map);

    let mut resp = Json(serde_json::json!({
        "allowed": true,
        "text": text,
        "used": dec.used,
        "limit": dec.limit,
        "remaining": dec.remaining,
        "engine": "rust-epub-core",
    }))
    .into_response();
    apply_protected_headers(&mut resp, &sid, set_cookie);
    resp
}

#[derive(Deserialize)]
struct SearchQuery {
    q: Option<String>,
}

async fn search_book(
    State(st): State<Arc<AppState>>,
    AxumPath(book_id): AxumPath<String>,
    Query(sq): Query<SearchQuery>,
) -> Response {
    let Some(book) = st.books.get(&book_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let q = sq.q.unwrap_or_default();
    let hits = book.search_literal(&q, 100);
    Json(serde_json::json!({ "query": q, "count": hits.len(), "hits": hits })).into_response()
}

#[derive(Deserialize)]
struct ReflowQuery {
    page: Option<usize>,
    #[serde(rename = "fontSize")]
    font_size: Option<f32>,
    width: Option<f32>,
}

/// Track A live KFX-style reflow powered by `parley 0.14` + `harfrust` (zero Chromium!).
async fn reflow_page(
    State(st): State<Arc<AppState>>,
    AxumPath(book_id): AxumPath<String>,
    Query(rq): Query<ReflowQuery>,
) -> Response {
    let Some(book) = st.books.get(&book_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let p_idx = rq.page.unwrap_or(0).min(book.pages.len().saturating_sub(1));
    let Some(page) = book.pages.get(p_idx) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut joined = String::new();
    for (i, w) in page.words.iter().enumerate() {
        joined.push_str(&w.text);
        if let Some(nw) = page.words.get(i + 1) {
            let line_break = nw.line_id != w.line_id;
            if w.sp == 1 || (line_break && !w.text.ends_with('-')) {
                joined.push(' ');
            }
        }
    }
    let fs = rq.font_size.unwrap_or(18.0);
    let mw = rq.width.unwrap_or(440.0);
    let result = st.reflow.lock().unwrap().reflow_text(&joined, fs, mw, 1.42);
    Json(serde_json::json!({
        "bookId": book_id,
        "pageIndex": p_idx,
        "engine": "parley+harfrust",
        "dir": page.dir,
        "reflow": result,
    }))
    .into_response()
}

#[derive(Deserialize, Serialize)]
struct Sm2Req {
    reps: u32,
    interval: u32,
    ease: f64,
    rating: String,
}

/// Single-source-of-truth SM-2 review calling `epub_core::mode2::apply_sm2_review` directly (fixes ISS-10!).
async fn sm2_review(Json(req): Json<Sm2Req>) -> Response {
    match apply_sm2_review(req.reps, req.interval, req.ease, &req.rating) {
        Ok(next) => Json(serde_json::json!({
            "reps": next.reps,
            "interval": next.interval,
            "ease": next.ease,
            "engine": "rust-epub-core",
        }))
        .into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e }))).into_response(),
    }
}

async fn block_private() -> StatusCode {
    StatusCode::NOT_FOUND
}

fn load_books(books_root: &StdPath) -> HashMap<String, Arc<BookIrV1>> {
    let mut out = HashMap::new();
    let Ok(entries) = fs::read_dir(books_root) else { return out };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let ir_path = dir.join("private").join("book.ir.rkyv");
        if !ir_path.exists() {
            continue;
        }
        if let Ok(bytes) = fs::read(&ir_path) {
            match BookIrV1::from_rkyv_bytes(&bytes) {
                Ok(ir) => {
                    println!(
                        "[LOADED] {} ({}p, rkyv={}B, quota={})",
                        ir.book_id,
                        ir.pages.len(),
                        bytes.len(),
                        ir.copy_limit
                    );
                    out.insert(ir.book_id.clone(), Arc::new(ir));
                }
                Err(e) => eprintln!("[SKIP] {}: {e}", ir_path.display()),
            }
        }
    }
    out
}

#[tokio::main]
async fn main() {
    let base_dir = std::env::var("OPEN_KFX_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(4192);
    let books_root = base_dir.join("data").join("books");
    let web_root = base_dir.join("web");
    let mut secret = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut secret);

    let books = load_books(&books_root);
    let state = Arc::new(AppState {
        books_root,
        web_root,
        hmac_secret: secret,
        books,
        copy_used: Mutex::new(HashMap::new()),
        reflow: Mutex::new(ReflowEngine::new_locked()),
    });

    let app = Router::new()
        .route("/", get(index_html))
        .route("/api/books", get(list_books))
        .route("/api/books/{book_id}/manifest", get(get_manifest))
        .route("/api/books/{book_id}/pages/{page_idx}/svg", get(get_page_svg))
        .route("/api/books/{book_id}/pages/{page_idx}/geometry", get(get_page_geometry))
        .route("/api/books/{book_id}/events/copy", post(copy_selected))
        .route("/api/books/{book_id}/search", get(search_book))
        .route("/api/books/{book_id}/reflow", get(reflow_page))
        .route("/api/books/{book_id}/private/{*rest}", get(block_private))
        .route("/api/cards/review", post(sm2_review))
        .layer(RequestBodyLimitLayer::new(MAX_BODY_BYTES))
        .with_state(state);

    let addr = format!("127.0.0.1:{port}");
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind port");
    println!("Open-KFX zero-Chromium Rust gateway live at http://{addr}/");
    axum::serve(listener, app).await.expect("serve");
}
