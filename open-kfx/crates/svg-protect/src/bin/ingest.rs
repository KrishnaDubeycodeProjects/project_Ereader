use book_ir::{
    BOOK_IR_SCHEMA_VERSION, BookIrV1, PageIr, SemanticBlock, WordRecord,
};
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;
use svg_protect::render_pdf_page_to_svg;

#[derive(Deserialize)]
struct Mode2Manifest {
    #[serde(rename = "bookId")]
    book_id: String,
    title: String,
    language: Option<String>,
    dir: Option<String>,
    #[serde(rename = "totalChars")]
    total_chars: Option<u64>,
    pages: Vec<Mode2Page>,
}

#[derive(Deserialize)]
struct Mode2Page {
    index: u32,
    id: String,
    #[serde(rename = "widthPx")]
    width_px: f32,
    #[serde(rename = "heightPx")]
    height_px: f32,
    dir: Option<String>,
    #[serde(rename = "pagePdf")]
    page_pdf: Option<String>,
    text: String,
}

#[derive(Deserialize)]
struct Mode2PageMap {
    pages: Vec<Mode2PageMapEntry>,
}

#[derive(Deserialize)]
struct Mode2PageMapEntry {
    #[serde(rename = "pageIndex")]
    page_index: u32,
    #[serde(rename = "spineHref")]
    spine_href: Option<String>,
}

#[derive(Deserialize)]
struct Mode2TextJson {
    dir: Option<String>,
    #[serde(default)]
    words: Vec<Mode2Word>,
    #[serde(default)]
    lines: Vec<Mode2Line>,
    #[serde(default)]
    figures: Vec<Mode2Figure>,
}

#[derive(Deserialize)]
struct Mode2Word {
    t: String,
    #[serde(default)]
    u16: [u32; 2],
    r: [f32; 4],
    #[serde(default)]
    sp: u8,
    lang: Option<String>,
}

#[derive(Deserialize)]
struct Mode2Line {
    id: u32,
    dir: Option<String>,
    words: [u32; 2],
}

#[derive(Deserialize)]
struct Mode2Figure {
    alt: Option<String>,
}

fn ingest_book(src_dir: &Path, out_root: &Path, max_pages: usize) -> Result<(), String> {
    let manifest_path = src_dir.join("book-manifest.json");
    if !manifest_path.exists() {
        return Err(format!("missing {}", manifest_path.display()));
    }
    let m: Mode2Manifest = serde_json::from_str(
        &fs::read_to_string(&manifest_path).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;

    let page_map_path = src_dir.join("page-map.json");
    let spine_by_page: std::collections::HashMap<u32, String> = if page_map_path.exists() {
        let pm: Mode2PageMap = serde_json::from_str(
            &fs::read_to_string(&page_map_path).map_err(|e| e.to_string())?,
        )
        .unwrap_or(Mode2PageMap { pages: vec![] });
        pm.pages
            .into_iter()
            .map(|p| (p.page_index, p.spine_href.unwrap_or_default()))
            .collect()
    } else {
        std::collections::HashMap::new()
    };

    let book_out = out_root.join(&m.book_id);
    let pages_out = book_out.join("pages");
    fs::create_dir_all(&pages_out).map_err(|e| e.to_string())?;

    let t0 = Instant::now();
    let mut ir_pages = Vec::new();
    let mut total_chars = 0u64;
    let mut total_svg_bytes = 0usize;

    for mp in m.pages.iter().take(max_pages) {
        let pdf_rel = mp.page_pdf.clone().unwrap_or_else(|| format!("pages/{}.pdf", mp.id));
        let pdf_path = src_dir.join(&pdf_rel);
        if !pdf_path.exists() {
            return Err(format!("missing canonical page PDF {}", pdf_path.display()));
        }
        let pdf_bytes = fs::read(&pdf_path).map_err(|e| e.to_string())?;
        let svg = render_pdf_page_to_svg(pdf_bytes)?;
        total_svg_bytes += svg.len();
        let svg_file = format!("pages/{}.svg", mp.id);
        fs::write(book_out.join(&svg_file), svg.as_bytes()).map_err(|e| e.to_string())?;

        // Read authoritative text.json (kept strictly inside book.ir.rkyv server-side!)
        let tj_path = src_dir.join(&mp.text);
        let tj: Mode2TextJson = if tj_path.exists() {
            serde_json::from_str(&fs::read_to_string(&tj_path).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?
        } else {
            Mode2TextJson { dir: mp.dir.clone(), words: vec![], lines: vec![], figures: vec![] }
        };

        let mut line_of_word = vec![0u32; tj.words.len()];
        let mut dir_of_word = vec![tj.dir.clone().unwrap_or_else(|| "ltr".into()); tj.words.len()];
        for ln in &tj.lines {
            let start = (ln.words[0] as usize).min(tj.words.len());
            let end = (ln.words[1] as usize).min(tj.words.len());
            for wi in start..end {
                line_of_word[wi] = ln.id;
                if let Some(d) = &ln.dir {
                    dir_of_word[wi] = d.clone();
                }
            }
        }

        let w_px = mp.width_px.max(1.0);
        let h_px = mp.height_px.max(1.0);
        let words: Vec<WordRecord> = tj
            .words
            .iter()
            .enumerate()
            .map(|(i, w)| {
                total_chars += w.t.chars().count() as u64 + if w.sp == 1 { 1 } else { 0 };
                WordRecord {
                    idx: i as u32,
                    line_id: line_of_word[i],
                    src_id: mp.index * 1000 + line_of_word[i],
                    u16_start: w.u16[0],
                    u16_end: w.u16[1],
                    bbox: [
                        (w.r[0] / w_px).clamp(0.0, 1.0),
                        (w.r[1] / h_px).clamp(0.0, 1.0),
                        (w.r[2] / w_px).clamp(0.0, 1.0),
                        (w.r[3] / h_px).clamp(0.0, 1.0),
                    ],
                    sp: w.sp,
                    lang: w.lang.clone().unwrap_or_else(|| m.language.clone().unwrap_or_else(|| "en".into())),
                    dir: dir_of_word[i].clone(),
                    text: w.t.clone(),
                }
            })
            .collect();

        let mut semantics = Vec::new();
        for ln in &tj.lines {
            semantics.push(SemanticBlock {
                src_id: mp.index * 1000 + ln.id,
                role: "p".into(),
                page_index: mp.index,
                word_start: ln.words[0],
                word_end: ln.words[1],
                href: None,
                alt: None,
            });
        }
        for (fi, fg) in tj.figures.iter().enumerate() {
            if let Some(alt) = &fg.alt {
                if !alt.is_empty() {
                    semantics.push(SemanticBlock {
                        src_id: mp.index * 1000 + 900 + fi as u32,
                        role: "figure".into(),
                        page_index: mp.index,
                        word_start: 0,
                        word_end: 0,
                        href: None,
                        alt: Some(alt.clone()),
                    });
                }
            }
        }

        let geom_file = format!("pages/{}.geom.json", mp.id);
        ir_pages.push(PageIr {
            index: mp.index,
            id: mp.id.clone(),
            spine_href: spine_by_page.get(&mp.index).cloned().unwrap_or_default(),
            width_px: w_px,
            height_px: h_px,
            dir: mp.dir.clone().unwrap_or_else(|| m.dir.clone().unwrap_or_else(|| "ltr".into())),
            svg_file,
            geom_file,
            words,
            semantics,
        });
    }

    let final_chars = m.total_chars.unwrap_or(total_chars).max(total_chars);
    let copy_limit = ((final_chars as f64) * 0.10).floor().max(50.0) as u64;
    let ir = BookIrV1 {
        schema_version: BOOK_IR_SCHEMA_VERSION,
        book_id: m.book_id.clone(),
        title: m.title.clone(),
        language: m.language.unwrap_or_else(|| "en".into()),
        dir: m.dir.unwrap_or_else(|| "ltr".into()),
        total_chars: final_chars,
        copy_limit,
        pages: ir_pages,
    };

    // Write client-safe bbox-only geometry JSON (ZERO plaintext words!)
    for p in &ir.pages {
        if let Some(geom) = ir.protected_page_geometry(p.index as usize) {
            let json = serde_json::to_string(&geom).map_err(|e| e.to_string())?;
            fs::write(book_out.join(&p.geom_file), json).map_err(|e| e.to_string())?;
        }
    }

    // Write compact rkyv zero-copy server-authoritative archive (stays strictly server-side)
    let rkyv_bytes = ir.to_rkyv_bytes()?;
    let private_dir = book_out.join("private");
    fs::create_dir_all(&private_dir).map_err(|e| e.to_string())?;
    fs::write(private_dir.join("book.ir.rkyv"), &rkyv_bytes).map_err(|e| e.to_string())?;

    // Write public summary manifest
    let pub_manifest = serde_json::json!({
        "schemaVersion": BOOK_IR_SCHEMA_VERSION,
        "bookId": ir.book_id,
        "title": ir.title,
        "language": ir.language,
        "dir": ir.dir,
        "mode": "open-kfx-protected-svg",
        "pageCount": ir.pages.len(),
        "totalChars": ir.total_chars,
        "copyLimit": ir.copy_limit,
        "irBytes": rkyv_bytes.len(),
        "svgBytes": total_svg_bytes,
        "pages": ir.pages.iter().map(|p| serde_json::json!({
            "index": p.index,
            "id": p.id,
            "widthPx": p.width_px,
            "heightPx": p.height_px,
            "dir": p.dir,
            "wordCount": p.words.len(),
        })).collect::<Vec<_>>(),
    });
    fs::write(book_out.join("manifest.json"), serde_json::to_string_pretty(&pub_manifest).unwrap())
        .map_err(|e| e.to_string())?;

    println!(
        "[OPEN-KFX] {} | {}p | rkyv={}B | svg={}B | chars={} | quota={} | {:.1}ms",
        ir.book_id,
        ir.pages.len(),
        rkyv_bytes.len(),
        total_svg_bytes,
        ir.total_chars,
        ir.copy_limit,
        t0.elapsed().as_secs_f64() * 1000.0
    );
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let artifacts_root = PathBuf::from(
        args.get(1)
            .map(String::as_str)
            .unwrap_or("../mode2-poc/artifacts"),
    );
    let out_root = PathBuf::from(
        args.get(2)
            .map(String::as_str)
            .unwrap_or("./data/books"),
    );
    let max_pages: usize = args
        .get(3)
        .and_then(|s| s.parse().ok())
        .unwrap_or(40);

    let books = [
        "repo-samples",
        "complex-workbook",
        "idpf-mahabharata-devanagari",
        "idpf-arabic-rtl",
        "idpf-sous-le-vent-fxl",
    ];
    let mut ok = 0usize;
    for id in books {
        let src = artifacts_root.join(id);
        if !src.exists() {
            println!("[SKIP] {id}: not found");
            continue;
        }
        match ingest_book(&src, &out_root, max_pages) {
            Ok(()) => ok += 1,
            Err(e) => eprintln!("[ERR] {id}: {e}"),
        }
    }
    println!("Ingested {ok}/{} books into {}", books.len(), out_root.display());
}
