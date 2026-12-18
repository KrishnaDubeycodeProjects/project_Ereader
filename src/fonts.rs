use std::sync::Arc;

use parley::fontique::{Blob, Collection, CollectionOptions, FamilyId, GenericFamily, SourceCache};
use parley::FontContext;

/// Publication font family (PT Serif Regular, Bold, Italic — SIL OFL) embedded
/// directly inside the `.wasm` binary so typography and line-wrapping never
/// depend on host OS fonts.
static EMBEDDED_FONT_REGULAR: &[u8] = include_bytes!("font.ttf");
static EMBEDDED_FONT_BOLD: &[u8] = include_bytes!("font-bold.ttf");
static EMBEDDED_FONT_ITALIC: &[u8] = include_bytes!("font-italic.ttf");

/// Builds an isolated `FontContext` with `system_fonts: false` so every browser
/// and OS shapes text using the exact same embedded font binaries.
pub fn build_locked_font_context(extra_fonts: &[Vec<u8>]) -> FontContext {
    let mut collection = Collection::new(CollectionOptions {
        shared: false,
        system_fonts: false,
    });

    // Register primary embedded font family (Regular, Bold, Italic) and capture its family IDs.
    let registered_primary =
        collection.register_fonts(Blob::new(Arc::new(EMBEDDED_FONT_REGULAR) as _), None);
    collection.register_fonts(Blob::new(Arc::new(EMBEDDED_FONT_BOLD) as _), None);
    collection.register_fonts(Blob::new(Arc::new(EMBEDDED_FONT_ITALIC) as _), None);

    // Register Blitz's built-in list bullet font.
    collection.register_fonts(Blob::new(Arc::new(blitz_dom::BULLET_FONT) as _), None);

    // Register any additional publication fonts supplied by the host (.ttf / .woff2).
    for font_bytes in extra_fonts {
        let owned = font_bytes.clone();
        collection.register_fonts(Blob::new(Arc::new(owned) as _), None);
    }

    // Bind every CSS generic family to our deterministic publication font so
    // CSS `serif`, `sans-serif`, `monospace`, etc. never fail or vary by OS.
    let primary_families: Vec<FamilyId> = registered_primary
        .into_iter()
        .map(|(family_id, _)| family_id)
        .collect();

    if !primary_families.is_empty() {
        let generics = [
            GenericFamily::Serif,
            GenericFamily::SansSerif,
            GenericFamily::Monospace,
            GenericFamily::Cursive,
            GenericFamily::Fantasy,
            GenericFamily::SystemUi,
            GenericFamily::UiSerif,
            GenericFamily::UiSansSerif,
            GenericFamily::UiMonospace,
            GenericFamily::UiRounded,
            GenericFamily::Math,
            GenericFamily::Emoji,
            GenericFamily::FangSong,
        ];
        for generic in generics {
            collection.set_generic_families(generic, primary_families.iter().copied());
        }
    }

    FontContext {
        source_cache: SourceCache::new_shared(),
        collection,
    }
}
