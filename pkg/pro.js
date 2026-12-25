/* @ts-self-types="./pro.d.ts" */

export class EpubEngine {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        EpubEngineFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_epubengine_free(ptr, 0);
    }
    /**
     * Clears all cached assets and pending fetch requests.
     */
    clear_assets() {
        wasm.epubengine_clear_assets(this.__wbg_ptr);
    }
    clear_text_selection() {
        wasm.epubengine_clear_text_selection(this.__wbg_ptr);
    }
    /**
     * Handles a click at CSS viewport coordinates `(css_x, css_y)`.
     *
     * - Internal `#fragment` links jump to the target element (updating page/scroll).
     * - External/chapter `href` links return `{ action: "navigate", href }`.
     * @param {number} css_x
     * @param {number} css_y
     * @returns {any}
     */
    click_at(css_x, css_y) {
        const ret = wasm.epubengine_click_at(this.__wbg_ptr, css_x, css_y);
        return ret;
    }
    /**
     * @returns {number}
     */
    current_page() {
        const ret = wasm.epubengine_current_page(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Extends the active text selection to `(css_x, css_y)`.
     * @param {number} css_x
     * @param {number} css_y
     * @returns {boolean}
     */
    extend_text_selection(css_x, css_y) {
        const ret = wasm.epubengine_extend_text_selection(this.__wbg_ptr, css_x, css_y);
        return ret !== 0;
    }
    /**
     * Marks a pending external asset as failed so Blitz unblocks critical CSS
     * rendering and paints with remaining resources.
     * @param {string} url
     * @param {string} error
     * @returns {boolean}
     */
    fail_asset(url, error) {
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passStringToWasm0(error, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.epubengine_fail_asset(this.__wbg_ptr, ptr0, len0, ptr1, len1);
        return ret !== 0;
    }
    /**
     * Recovers the active page index containing `quote` after live font reflow.
     * @param {string} quote
     * @returns {number}
     */
    find_anchor_page(quote) {
        const ptr0 = passStringToWasm0(quote, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.epubengine_find_anchor_page(this.__wbg_ptr, ptr0, len0);
        return ret;
    }
    /**
     * @returns {any}
     */
    get_metrics() {
        const ret = wasm.epubengine_get_metrics(this.__wbg_ptr);
        return ret;
    }
    /**
     * Exports exact Parley word & grapheme-cluster geometry (`text.json` v2 schema)
     * for `page_index`, enabling flat selection, highlights, search, TTS, and quota
     * inside the unified `OverlayHost`.
     * @param {number} page_index
     * @returns {any}
     */
    get_page_geometry(page_index) {
        const ret = wasm.epubengine_get_page_geometry(this.__wbg_ptr, page_index);
        return ret;
    }
    /**
     * Exports tight per-line hyperlinks, interactive form controls, and structured
     * screen-reader semantics (`heading` / `list` / `table` / `figure`) for `page_index`.
     * @param {number} page_index
     * @returns {any}
     */
    get_page_overlay_meta(page_index) {
        const ret = wasm.epubengine_get_page_overlay_meta(this.__wbg_ptr, page_index);
        return ret;
    }
    /**
     * @returns {any}
     */
    get_pages() {
        const ret = wasm.epubengine_get_pages(this.__wbg_ptr);
        return ret;
    }
    /**
     * Returns URLs of stylesheets, images, or fonts requested during document
     * parsing that were not yet present in the in-memory asset store.
     * @returns {any}
     */
    get_pending_assets() {
        const ret = wasm.epubengine_get_pending_assets(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {string | undefined}
     */
    get_selected_text() {
        const ret = wasm.epubengine_get_selected_text(this.__wbg_ptr);
        let v1;
        if (ret[0] !== 0) {
            v1 = getStringFromWasm0(ret[0], ret[1]);
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v1;
    }
    /**
     * Extracts Table of Contents entries from `h1`, `h2`, `h3` headings,
     * including their resolved `y` offset and page index.
     * @returns {any}
     */
    get_toc() {
        const ret = wasm.epubengine_get_toc(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {number} page_index
     * @returns {number}
     */
    go_to_page(page_index) {
        const ret = wasm.epubengine_go_to_page(this.__wbg_ptr, page_index);
        return ret >>> 0;
    }
    /**
     * Performs layout hit-testing at CSS viewport coordinates `(css_x, css_y)`.
     * @param {number} css_x
     * @param {number} css_y
     * @returns {any}
     */
    hit_test(css_x, css_y) {
        const ret = wasm.epubengine_hit_test(this.__wbg_ptr, css_x, css_y);
        return ret;
    }
    /**
     * Parses and loads an HTML or XHTML e-publication chapter into Blitz.
     * @param {string} content
     * @param {string | null | undefined} base_url
     * @param {boolean} is_xhtml
     */
    load_document(content, base_url, is_xhtml) {
        const val3 = +is_xhtml;
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(content, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = isLikeNone(base_url) ? 0 : passStringToWasm0(base_url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.epubengine_load_document(this.__wbg_ptr, ptr0, len0, ptr1, len1, val3);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Creates a new deterministic e-publication engine instance.
     */
    constructor() {
        const ret = wasm.epubengine_new();
        this.__wbg_ptr = ret;
        EpubEngineFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @returns {number}
     */
    next_page() {
        const ret = wasm.epubengine_next_page(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    page_count() {
        const ret = wasm.epubengine_page_count(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    prev_page() {
        const ret = wasm.epubengine_prev_page(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Supplies bytes for a pending external asset requested by the document
     * and re-resolves style, layout, and pagination.
     * @param {string} url
     * @param {Uint8Array | number[]} bytes
     * @returns {boolean}
     */
    provide_asset(url, bytes) {
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        const ret = wasm.epubengine_provide_asset(this.__wbg_ptr, ptr0, len0, ptr1, len1);
        return ret !== 0;
    }
    /**
     * Pre-registers an asset (CSS stylesheet, PNG/JPEG/SVG/WebP image, or font)
     * in the in-memory store for synchronous resolution during document load.
     * @param {string} url
     * @param {Uint8Array | number[]} bytes
     */
    register_asset(url, bytes) {
        let ptr0, len0, ptr1, len1;
        try {
            ptr0 = passStringToWasm0(url, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            len0 = WASM_VECTOR_LEN;
            ptr1 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
            len1 = WASM_VECTOR_LEN;
        } catch (e) {
            if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
            if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
            throw e;
        }
        wasm.epubengine_register_asset(this.__wbg_ptr, ptr0, len0, ptr1, len1);
    }
    /**
     * Registers an additional publication font (`.ttf` / `.woff2`) into the
     * isolated WASM font collection. If a document is already loaded, reloads
     * it immediately so newly registered script packs re-shape & re-paginate.
     * @param {Uint8Array | number[]} bytes
     */
    register_font(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.epubengine_register_font(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * Rasterizes the active page or scroll viewport into an RGBA8 pixel buffer.
     * @returns {Uint8Array}
     */
    render_rgba() {
        const ret = wasm.epubengine_render_rgba(this.__wbg_ptr);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * Rasterizes the current frame and blits raw RGBA pixels onto `<canvas>`.
     * @param {string} canvas_id
     */
    render_to_canvas(canvas_id) {
        const ptr0 = passStringToWasm0(canvas_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.epubengine_render_to_canvas(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Resolves CSS cascade, Taffy layout, Parley text shaping, and deterministic
     * line-aware pagination.
     */
    resolve_layout() {
        wasm.epubengine_resolve_layout(this.__wbg_ptr);
    }
    /**
     * @param {number} dy
     * @returns {number}
     */
    scroll_by(dy) {
        const ret = wasm.epubengine_scroll_by(this.__wbg_ptr, dy);
        return ret;
    }
    /**
     * @param {number} y
     * @returns {number}
     */
    scroll_to(y) {
        const ret = wasm.epubengine_scroll_to(this.__wbg_ptr, y);
        return ret;
    }
    /**
     * Enables or disables line-aware deterministic pagination.
     * @param {boolean} paginated
     */
    set_paginated(paginated) {
        wasm.epubengine_set_paginated(this.__wbg_ptr, paginated);
    }
    /**
     * Live typography reflow & theme override via Stylo UA stylesheet.
     * Adjusts `font-size`, `line-height`, `padding`, and theme palette cleanly
     * across Stylo + Taffy + Parley + line-aware pagination.
     * @param {number} font_scale
     * @param {number} line_height
     * @param {number} margin_px
     * @param {string} theme
     */
    set_typography_prefs(font_scale, line_height, margin_px, theme) {
        const val2 = +font_scale;
        const val3 = +line_height;
        const val4 = +margin_px;
        const ptr0 = passStringToWasm0(theme, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.epubengine_set_typography_prefs(this.__wbg_ptr, val2, val3, val4, ptr0, len0);
    }
    /**
     * Configures logical CSS page dimensions, HiDPI scale, and optical zoom.
     *
     * Changing `zoom` scales `render_width` and `render_height` along with the
     * Blitz viewport scale factor, keeping CSS layout width invariant so text
     * line breaks and page boundaries do not shift unexpectedly.
     * @param {number} width
     * @param {number} height
     * @param {number} hidpi_scale
     * @param {number} zoom
     */
    set_viewport(width, height, hidpi_scale, zoom) {
        wasm.epubengine_set_viewport(this.__wbg_ptr, width, height, hidpi_scale, zoom);
    }
    /**
     * Optical zoom setter that preserves text reflow and pagination boundaries.
     * @param {number} zoom
     */
    set_zoom(zoom) {
        wasm.epubengine_set_zoom(this.__wbg_ptr, zoom);
    }
    /**
     * Marks all remaining pending external assets as failed and forces layout.
     */
    skip_pending_assets() {
        wasm.epubengine_skip_pending_assets(this.__wbg_ptr);
    }
    /**
     * Begins text selection at CSS viewport coordinates `(css_x, css_y)`.
     * @param {number} css_x
     * @param {number} css_y
     * @returns {boolean}
     */
    start_text_selection(css_x, css_y) {
        const ret = wasm.epubengine_start_text_selection(this.__wbg_ptr, css_x, css_y);
        return ret !== 0;
    }
}
if (Symbol.dispose) EpubEngine.prototype[Symbol.dispose] = EpubEngine.prototype.free;

export function init_panic_hook() {
    wasm.init_panic_hook();
}

/**
 * Convenience one-shot entrypoint preserving compatibility with the original API.
 * @param {string} xhtml_input
 * @param {string} canvas_id
 */
export function render_epub(xhtml_input, canvas_id) {
    let ptr0, len0, ptr1, len1;
    try {
        ptr0 = passStringToWasm0(xhtml_input, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        len0 = WASM_VECTOR_LEN;
        ptr1 = passStringToWasm0(canvas_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        len1 = WASM_VECTOR_LEN;
    } catch (e) {
        if (ptr1) { wasm.__wbindgen_free(ptr1, len1 * 1, 1); }
        if (ptr0) { wasm.__wbindgen_free(ptr0, len0 * 1, 1); }
        throw e;
    }
    const ret = wasm.render_epub(ptr0, len0, ptr1, len1);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg_Error_208446807d0d1e30: function(arg0, arg1) {
            const ret = Error(getStringFromWasm0(arg0, arg1));
            return ret;
        },
        __wbg___wbindgen_is_undefined_be5b34249ff1fc15: function(arg0) {
            const ret = arg0 === undefined;
            return ret;
        },
        __wbg___wbindgen_throw_4c88d8bf264fd984: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_document_3b5c3071b43e97ee: function(arg0) {
            const ret = arg0.document;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_error_d1fc0193610e0e39: function(arg0) {
            console.error(arg0);
        },
        __wbg_getContext_d93f904b714852ae: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = arg0.getContext(getStringFromWasm0(arg1, arg2));
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        }, arguments); },
        __wbg_getElementById_7ee213db584f37b0: function(arg0, arg1, arg2) {
            const ret = arg0.getElementById(getStringFromWasm0(arg1, arg2));
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_height_ac6f1c3f49c13fe2: function(arg0) {
            const ret = arg0.height;
            return ret;
        },
        __wbg_instanceof_CanvasRenderingContext2d_72a60be8aaadecab: function(arg0) {
            let result;
            try {
                result = arg0 instanceof CanvasRenderingContext2D;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_HtmlCanvasElement_89f280683e987b9e: function(arg0) {
            let result;
            try {
                result = arg0 instanceof HTMLCanvasElement;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_instanceof_Window_5cf453f5639aa1a2: function(arg0) {
            let result;
            try {
                result = arg0 instanceof Window;
            } catch (_) {
                result = false;
            }
            const ret = result;
            return ret;
        },
        __wbg_new_37eb45aaf5eeb820: function() {
            const ret = new Array();
            return ret;
        },
        __wbg_new_cd4348290afae586: function() {
            const ret = new Object();
            return ret;
        },
        __wbg_new_with_u8_clamped_array_and_sh_e5d757b60792d996: function() { return handleError(function (arg0, arg1, arg2, arg3) {
            const ret = new ImageData(getClampedArrayU8FromWasm0(arg0, arg1), arg2 >>> 0, arg3 >>> 0);
            return ret;
        }, arguments); },
        __wbg_putImageData_4c8f5c533216d0a0: function() { return handleError(function (arg0, arg1, arg2, arg3) {
            arg0.putImageData(arg1, arg2, arg3);
        }, arguments); },
        __wbg_set_d2d33b52458e984a: function(arg0, arg1, arg2) {
            arg0[arg1 >>> 0] = arg2;
        },
        __wbg_set_e4b9a833d288759a: function(arg0, arg1, arg2) {
            arg0[arg1] = arg2;
        },
        __wbg_set_height_ae0610d318c3428c: function(arg0, arg1) {
            arg0.height = arg1 >>> 0;
        },
        __wbg_set_width_5f89a551b5472887: function(arg0, arg1) {
            arg0.width = arg1 >>> 0;
        },
        __wbg_static_accessor_GLOBAL_THIS_003ee833af9699fc: function() {
            const ret = typeof globalThis === 'undefined' ? undefined : globalThis;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_GLOBAL_e4293fb22cbe77da: function() {
            const ret = typeof global === 'undefined' ? undefined : global;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_SELF_53bb20457401453d: function() {
            const ret = typeof self === 'undefined' ? undefined : self;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_WINDOW_b5e0810bfecb7feb: function() {
            const ret = typeof window === 'undefined' ? undefined : window;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_width_babc5dc7654771b1: function(arg0) {
            const ret = arg0.width;
            return ret;
        },
        __wbindgen_generic_0000000000000001: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_generic_0000000000000002: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_generic_0000000000000003: function(arg0) {
            // Cast intrinsic for `U64 -> Externref`.
            const ret = BigInt.asUintN(64, arg0);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            table.set(0, undefined);
            table.set(1024, undefined);
            table.set(1025, null);
            table.set(1026, true);
            table.set(1027, false);
        },
    };
    return {
        __proto__: null,
        "./pro_bg.js": import0,
    };
}

const EpubEngineFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_epubengine_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

function getClampedArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ClampedArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

let cachedUint8ClampedArrayMemory0 = null;
function getUint8ClampedArrayMemory0() {
    if (cachedUint8ClampedArrayMemory0 === null || cachedUint8ClampedArrayMemory0.byteLength === 0) {
        cachedUint8ClampedArrayMemory0 = new Uint8ClampedArray(wasm.memory.buffer);
    }
    return cachedUint8ClampedArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(bytes) {
    numBytesDecoded += bytes.length;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
        cachedTextDecoder.decode();
        numBytesDecoded = bytes.length;
    }
    return cachedTextDecoder.decode(bytes);
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedUint8ArrayMemory0 = null;
    cachedUint8ClampedArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

let __wbg_init_promise;
async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;
    if (__wbg_init_promise === undefined) {
        __wbg_init_promise = __wbg_init_once(module_or_path);
        __wbg_init_promise.catch(() => { __wbg_init_promise = undefined; });
    }
    return __wbg_init_promise;
}

async function __wbg_init_once(module_or_path) {

    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('pro_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
