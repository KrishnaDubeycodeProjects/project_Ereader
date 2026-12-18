use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use blitz_traits::net::{Bytes, NetHandler, NetProvider, Request};
use data_url::DataUrl;
use url::Url;

/// In-memory store for pre-registered e-publication assets (CSS, images, fonts)
/// and pending fetch requests initiated by `blitz-dom` during document parsing.
#[derive(Default)]
pub struct AssetStore {
    files: HashMap<String, Vec<u8>>,
    pending_urls: Vec<String>,
    pending_set: HashSet<String>,
    pending_handlers: HashMap<String, Vec<(String, Box<dyn NetHandler>)>>,
}

impl AssetStore {
    pub fn insert(&mut self, url: &str, bytes: Vec<u8>) {
        let key = normalize_key(url);
        self.files.insert(key, bytes);
    }

    pub fn clear(&mut self) {
        self.files.clear();
        self.pending_urls.clear();
        self.pending_set.clear();
        self.pending_handlers.clear();
    }

    pub fn clear_pending(&mut self) {
        self.pending_urls.clear();
        self.pending_set.clear();
        self.pending_handlers.clear();
    }

    pub fn get(&self, url: &Url) -> Option<&[u8]> {
        let full = url.as_str();
        if let Some(bytes) = self.files.get(full) {
            return Some(bytes.as_slice());
        }

        let normalized = normalize_key(full);
        if let Some(bytes) = self.files.get(&normalized) {
            return Some(bytes.as_slice());
        }

        // Fallback: match by path without origin (useful when base_url is e.g. https://epub.local/)
        let path = url.path();
        if let Some(bytes) = self.files.get(path) {
            return Some(bytes.as_slice());
        }
        let trimmed = path.trim_start_matches('/');
        if let Some(bytes) = self.files.get(trimmed) {
            return Some(bytes.as_slice());
        }

        None
    }

    pub fn take_pending_urls(&self) -> Vec<String> {
        self.pending_urls.clone()
    }

    pub fn take_handlers_for_asset(
        &mut self,
        url: &str,
        bytes: Vec<u8>,
    ) -> Vec<(String, Box<dyn NetHandler>)> {
        let key = normalize_key(url);
        self.files.insert(key, bytes);

        let mut collected = Vec::new();
        for k in candidate_keys(url) {
            if let Some(handlers) = self.pending_handlers.remove(&k) {
                self.pending_set.remove(&k);
                self.pending_urls.retain(|u| u != &k);
                collected.extend(handlers);
            }
        }
        collected
    }

    pub fn take_handlers_only(&mut self, url: &str) -> Vec<(String, Box<dyn NetHandler>)> {
        let mut collected = Vec::new();
        for k in candidate_keys(url) {
            if let Some(handlers) = self.pending_handlers.remove(&k) {
                self.pending_set.remove(&k);
                self.pending_urls.retain(|u| u != &k);
                collected.extend(handlers);
            }
        }
        collected
    }

    pub fn take_all_handlers(&mut self) -> Vec<(String, Box<dyn NetHandler>)> {
        let drained: Vec<(String, Vec<(String, Box<dyn NetHandler>)>)> =
            self.pending_handlers.drain().collect();
        self.pending_urls.clear();
        self.pending_set.clear();
        drained.into_iter().flat_map(|(_, h)| h).collect()
    }

    fn record_pending(&mut self, url: String, handler: Box<dyn NetHandler>) {
        if self.pending_set.insert(url.clone()) {
            self.pending_urls.push(url.clone());
        }
        self.pending_handlers
            .entry(url.clone())
            .or_default()
            .push((url, handler));
    }
}

fn normalize_key(url: &str) -> String {
    url.trim().to_string()
}

fn candidate_keys(url: &str) -> Vec<String> {
    let mut keys = vec![url.to_string()];
    if let Ok(parsed) = Url::parse(url) {
        let path = parsed.path().to_string();
        if !keys.contains(&path) {
            keys.push(path.clone());
        }
        let trimmed = path.trim_start_matches('/').to_string();
        if !keys.contains(&trimmed) {
            keys.push(trimmed);
        }
    }
    keys
}

/// A deterministic, WASM-safe `NetProvider` backed by `AssetStore`.
///
/// - `data:` URLs are decoded synchronously in-memory.
/// - Pre-registered assets are delivered synchronously inside `fetch`.
/// - Missing URLs are queued so the JavaScript host can fetch and inject them
///   via `provide_asset` / `fail_asset`.
pub struct MemoryNetProvider {
    pub store: Arc<Mutex<AssetStore>>,
}

impl MemoryNetProvider {
    pub fn new(store: Arc<Mutex<AssetStore>>) -> Self {
        Self { store }
    }
}

impl NetProvider for MemoryNetProvider {
    fn fetch(&self, _doc_id: usize, request: Request, handler: Box<dyn NetHandler>) {
        let url_str = request.url.as_str().to_string();

        // Decode inline `data:` URIs synchronously (e.g. embedded SVG/PNG/CSS)
        if request.url.scheme() == "data" {
            let decoded = DataUrl::process(&url_str)
                .map_err(|e| format!("Invalid data URL: {e:?}"))
                .and_then(|d| {
                    d.decode_to_vec()
                        .map(|(body, _)| body)
                        .map_err(|e| format!("Invalid data URL payload: {e:?}"))
                });
            match decoded {
                Ok(bytes) => handler.bytes(url_str, Bytes::from(bytes)),
                Err(err) => handler.error(url_str, err),
            }
            return;
        }

        // Look up in pre-registered asset store
        let mut store = self.store.lock().unwrap();
        if let Some(bytes) = store.get(&request.url) {
            let payload = Bytes::from(bytes.to_vec());
            drop(store);
            handler.bytes(url_str, payload);
            return;
        }

        // Queue for JS host fetch
        store.record_pending(url_str, handler);
    }
}
