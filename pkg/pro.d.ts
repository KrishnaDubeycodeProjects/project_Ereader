/* tslint:disable */
/* eslint-disable */

export class EpubEngine {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Clears all cached assets and pending fetch requests.
     */
    clear_assets(): void;
    clear_text_selection(): void;
    /**
     * Handles a click at CSS viewport coordinates `(css_x, css_y)`.
     *
     * - Internal `#fragment` links jump to the target element (updating page/scroll).
     * - External/chapter `href` links return `{ action: "navigate", href }`.
     */
    click_at(css_x: number, css_y: number): any;
    current_page(): number;
    /**
     * Extends the active text selection to `(css_x, css_y)`.
     */
    extend_text_selection(css_x: number, css_y: number): boolean;
    /**
     * Marks a pending external asset as failed so Blitz unblocks critical CSS
     * rendering and paints with remaining resources.
     */
    fail_asset(url: string, error: string): boolean;
    /**
     * Recovers the active page index containing `quote` after live font reflow.
     */
    find_anchor_page(quote: string): number;
    get_metrics(): any;
    /**
     * Exports exact Parley word & grapheme-cluster geometry (`text.json` v2 schema)
     * for `page_index`, enabling flat selection, highlights, search, TTS, and quota
     * inside the unified `OverlayHost`.
     */
    get_page_geometry(page_index: number): any;
    /**
     * Exports tight per-line hyperlinks, interactive form controls, and structured
     * screen-reader semantics (`heading` / `list` / `table` / `figure`) for `page_index`.
     */
    get_page_overlay_meta(page_index: number): any;
    get_pages(): any;
    /**
     * Returns URLs of stylesheets, images, or fonts requested during document
     * parsing that were not yet present in the in-memory asset store.
     */
    get_pending_assets(): any;
    get_selected_text(): string | undefined;
    /**
     * Extracts Table of Contents entries from `h1`, `h2`, `h3` headings,
     * including their resolved `y` offset and page index.
     */
    get_toc(): any;
    go_to_page(page_index: number): number;
    /**
     * Performs layout hit-testing at CSS viewport coordinates `(css_x, css_y)`.
     */
    hit_test(css_x: number, css_y: number): any;
    /**
     * Parses and loads an HTML or XHTML e-publication chapter into Blitz.
     */
    load_document(content: string, base_url: string | null | undefined, is_xhtml: boolean): void;
    /**
     * Creates a new deterministic e-publication engine instance.
     */
    constructor();
    next_page(): number;
    page_count(): number;
    prev_page(): number;
    /**
     * Supplies bytes for a pending external asset requested by the document
     * and re-resolves style, layout, and pagination.
     */
    provide_asset(url: string, bytes: Uint8Array | number[]): boolean;
    /**
     * Pre-registers an asset (CSS stylesheet, PNG/JPEG/SVG/WebP image, or font)
     * in the in-memory store for synchronous resolution during document load.
     */
    register_asset(url: string, bytes: Uint8Array | number[]): void;
    /**
     * Registers an additional publication font (`.ttf` / `.woff2`) into the
     * isolated WASM font collection. If a document is already loaded, reloads
     * it immediately so newly registered script packs re-shape & re-paginate.
     */
    register_font(bytes: Uint8Array | number[]): void;
    /**
     * Rasterizes the active page or scroll viewport into an RGBA8 pixel buffer.
     */
    render_rgba(): Uint8Array;
    /**
     * Rasterizes the current frame and blits raw RGBA pixels onto `<canvas>`.
     */
    render_to_canvas(canvas_id: string): void;
    /**
     * Resolves CSS cascade, Taffy layout, Parley text shaping, and deterministic
     * line-aware pagination.
     */
    resolve_layout(): void;
    scroll_by(dy: number): number;
    scroll_to(y: number): number;
    /**
     * Enables or disables line-aware deterministic pagination.
     */
    set_paginated(paginated: boolean): void;
    /**
     * Live typography reflow & theme override via Stylo UA stylesheet.
     * Adjusts `font-size`, `line-height`, `padding`, and theme palette cleanly
     * across Stylo + Taffy + Parley + line-aware pagination.
     */
    set_typography_prefs(font_scale: number, line_height: number, margin_px: number, theme: string): void;
    /**
     * Configures logical CSS page dimensions, HiDPI scale, and optical zoom.
     *
     * Changing `zoom` scales `render_width` and `render_height` along with the
     * Blitz viewport scale factor, keeping CSS layout width invariant so text
     * line breaks and page boundaries do not shift unexpectedly.
     */
    set_viewport(width: number, height: number, hidpi_scale: number, zoom: number): void;
    /**
     * Optical zoom setter that preserves text reflow and pagination boundaries.
     */
    set_zoom(zoom: number): void;
    /**
     * Marks all remaining pending external assets as failed and forces layout.
     */
    skip_pending_assets(): void;
    /**
     * Begins text selection at CSS viewport coordinates `(css_x, css_y)`.
     */
    start_text_selection(css_x: number, css_y: number): boolean;
}

export function init_panic_hook(): void;

/**
 * Convenience one-shot entrypoint preserving compatibility with the original API.
 */
export function render_epub(xhtml_input: string, canvas_id: string): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_epubengine_free: (a: number, b: number) => void;
    readonly epubengine_clear_assets: (a: number) => void;
    readonly epubengine_clear_text_selection: (a: number) => void;
    readonly epubengine_click_at: (a: number, b: number, c: number) => any;
    readonly epubengine_current_page: (a: number) => number;
    readonly epubengine_extend_text_selection: (a: number, b: number, c: number) => number;
    readonly epubengine_fail_asset: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly epubengine_find_anchor_page: (a: number, b: number, c: number) => number;
    readonly epubengine_get_metrics: (a: number) => any;
    readonly epubengine_get_page_geometry: (a: number, b: number) => any;
    readonly epubengine_get_page_overlay_meta: (a: number, b: number) => any;
    readonly epubengine_get_pages: (a: number) => any;
    readonly epubengine_get_pending_assets: (a: number) => any;
    readonly epubengine_get_selected_text: (a: number) => [number, number];
    readonly epubengine_get_toc: (a: number) => any;
    readonly epubengine_go_to_page: (a: number, b: number) => number;
    readonly epubengine_hit_test: (a: number, b: number, c: number) => any;
    readonly epubengine_load_document: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly epubengine_new: () => number;
    readonly epubengine_next_page: (a: number) => number;
    readonly epubengine_page_count: (a: number) => number;
    readonly epubengine_prev_page: (a: number) => number;
    readonly epubengine_provide_asset: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly epubengine_register_asset: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly epubengine_register_font: (a: number, b: number, c: number) => void;
    readonly epubengine_render_rgba: (a: number) => [number, number, number, number];
    readonly epubengine_render_to_canvas: (a: number, b: number, c: number) => [number, number];
    readonly epubengine_resolve_layout: (a: number) => void;
    readonly epubengine_scroll_by: (a: number, b: number) => number;
    readonly epubengine_scroll_to: (a: number, b: number) => number;
    readonly epubengine_set_paginated: (a: number, b: number) => void;
    readonly epubengine_set_typography_prefs: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly epubengine_set_viewport: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly epubengine_set_zoom: (a: number, b: number) => void;
    readonly epubengine_skip_pending_assets: (a: number) => void;
    readonly epubengine_start_text_selection: (a: number, b: number, c: number) => number;
    readonly init_panic_hook: () => void;
    readonly render_epub: (a: number, b: number, c: number, d: number) => [number, number];
    readonly Servo_NumericType_MatchesAngle: (a: number) => number;
    readonly Servo_NumericType_MatchesLength: (a: number) => number;
    readonly Servo_NumericType_MatchesLengthPercentage: (a: number) => number;
    readonly Servo_NumericType_MatchesNumber: (a: number) => number;
    readonly Servo_NumericType_MatchesPercentage: (a: number) => number;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
