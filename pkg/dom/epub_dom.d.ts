/* tslint:disable */
/* eslint-disable */

export class EpubDomCore {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Allocate or resize the shared 32-byte-per-rect geometry buffer (`rect_count * 8` u32 words).
     * Returns a pointer into WASM linear memory, or null if `rect_count` exceeds the safety cap.
     */
    alloc_geom_buffer(rect_count: number): number;
    /**
     * Close the currently open EPUB archive and release its buffers.
     */
    close_epub(): void;
    /**
     * Validate and compute pagination from the geometry buffer populated by JS.
     * Returns `{ pageCount, totalWidth, pages: [{ pageIndex, startX, endX, rectCount, hasContent }], warnings }`.
     */
    compute_pages_from_buffer(rect_count: number, page_width: number, page_height: number, is_rtl: boolean): any;
    /**
     * Return the strict Content-Security-Policy string for sandboxed chapter iframes.
     */
    get_chapter_csp(): string;
    /**
     * Read raw bytes for an archive entry path (safely quota- and path-checked).
     */
    get_entry_bytes(path: string): Uint8Array;
    /**
     * Guess the MIME type for a resource path.
     */
    get_entry_mime(path: string): string;
    constructor();
    /**
     * Open and parse an EPUB archive from raw ZIP bytes.
     * Returns `{ title, language, dir, opfPath, spine, manifest, toc, warnings }`.
     */
    open_epub(bytes: Uint8Array | number[]): any;
    /**
     * Resolve a relative EPUB resource path safely against `base`.
     */
    resolve_path(base: string, rel: string): string;
    /**
     * Sanitize chapter CSS (strips `@import`, remote `url()`/`image-set()`,
     * `expression()`, `behavior:`, and `position: fixed`).
     */
    sanitize_css(css: string): string;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_epubdomcore_free: (a: number, b: number) => void;
    readonly epubdomcore_alloc_geom_buffer: (a: number, b: number) => number;
    readonly epubdomcore_close_epub: (a: number) => void;
    readonly epubdomcore_compute_pages_from_buffer: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly epubdomcore_get_chapter_csp: (a: number, b: number) => void;
    readonly epubdomcore_get_entry_bytes: (a: number, b: number, c: number, d: number) => void;
    readonly epubdomcore_get_entry_mime: (a: number, b: number, c: number, d: number) => void;
    readonly epubdomcore_new: () => number;
    readonly epubdomcore_open_epub: (a: number, b: number, c: number, d: number) => void;
    readonly epubdomcore_resolve_path: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly epubdomcore_sanitize_css: (a: number, b: number, c: number, d: number) => void;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export4: (a: number) => void;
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
