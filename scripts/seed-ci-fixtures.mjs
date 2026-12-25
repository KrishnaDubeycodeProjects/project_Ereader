#!/usr/bin/env node
/**
 * Deterministic CI fixture generator for Mode 2 verification.
 *
 * Uses ONLY tracked repository assets (samples/, mode2-poc/worker/fixtures/)
 * plus small synthetic RTL Arabic/Hebrew HTML documents so a clean checkout on
 * Linux/macOS/Windows can run the full Mode 2 gateway, visual-parity, and
 * Open-KFX suites without depending on gitignored external EPUB corpora.
 *
 * Usage:
 *   node scripts/seed-ci-fixtures.mjs
 *   node scripts/seed-ci-fixtures.mjs --out /tmp/ci-artifacts --skip-existing
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SAMPLES_DIR = path.join(ROOT, 'samples');
const FIXTURES_DIR = path.join(ROOT, 'mode2-poc', 'worker', 'fixtures');
const RENDER_SCRIPT = path.join(ROOT, 'mode2-poc', 'worker', 'render-book.mjs');

function parseArgs(argv) {
  const outIdx = argv.indexOf('--out');
  return {
    outRoot: outIdx >= 0 && argv[outIdx + 1]
      ? path.resolve(argv[outIdx + 1])
      : path.join(ROOT, 'mode2-poc', 'artifacts'),
    skipExisting: argv.includes('--skip-existing'),
  };
}

function baseReflowCss(width, height, dir = 'ltr') {
  return [
    `@page{size:${width}px ${height}px;margin:0}`,
    `html,body{margin:0;padding:0;background:#fcfaf5;color:#18181b;box-sizing:border-box;direction:${dir};}`,
    `h1,h2,h3,h4,h5,h6{break-after:avoid}`,
    `p,li{widows:2;orphans:2}`,
    `figure,img,svg,pre,blockquote,tr{break-inside:avoid}`,
    `thead{display:table-header-group}`,
    `img,svg{max-width:100%;height:auto}`,
    `*{animation:none!important;transition:none!important}`,
  ].join('');
}

function injectPageCss(html, width, height, dir = 'ltr') {
  const styleTag = `<style id="prepag-page-css">${baseReflowCss(width, height, dir)}</style>`;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${styleTag}</head>`);
  }
  return `<!DOCTYPE html><html dir="${dir}"><head><meta charset="utf-8"/>${styleTag}</head><body>${html}</body></html>`;
}

function runRender({ stagedDir, outDir, bookId, maxChapters, maxPagesPerChapter }) {
  const res = spawnSync(
    process.execPath,
    [
      RENDER_SCRIPT,
      '--staged', stagedDir,
      '--out', outDir,
      '--bookId', bookId,
      '--maxChapters', String(maxChapters),
      '--maxPagesPerChapter', String(maxPagesPerChapter),
      '--raster', 'none',
    ],
    {
      cwd: ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        SOURCE_DATE_EPOCH: process.env.SOURCE_DATE_EPOCH || '1700000000',
      },
    },
  );
  if (res.status !== 0) {
    throw new Error(`render-book.mjs failed for ${bookId} (exit ${res.status})`);
  }
}

function seedRepoSamples(stageRoot, outRoot, skipExisting) {
  const bookId = 'repo-samples';
  const outDir = path.join(outRoot, bookId);
  if (skipExisting && fs.existsSync(path.join(outDir, 'book-manifest.json'))) {
    console.log(`[SEED] SKIP ${bookId} (already exists)`);
    return;
  }
  const bookStage = path.join(stageRoot, bookId);
  const stagedFiles = path.join(bookStage, 'staged');
  fs.mkdirSync(stagedFiles, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  for (const name of ['epub.css', 'diagram.svg']) {
    fs.copyFileSync(path.join(SAMPLES_DIR, name), path.join(stagedFiles, name));
  }

  const chapters = [];
  for (const [idx, name] of ['chapter1.xhtml', 'chapter2.xhtml'].entries()) {
    const raw = fs.readFileSync(path.join(SAMPLES_DIR, name), 'utf8');
    const outName = name.replace(/\.xhtml$/i, '.html');
    fs.writeFileSync(path.join(stagedFiles, outName), injectPageCss(raw, 520, 680, 'ltr'), 'utf8');
    const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(raw);
    chapters.push({
      id: `ch${idx + 1}`,
      sourceHref: name,
      stagedFile: `staged/${outName}`,
      layout: 'reflowable',
      dir: 'ltr',
      widthPx: 520,
      heightPx: 680,
      title: titleMatch ? titleMatch[1].trim() : `Chapter ${idx + 1}`,
    });
  }

  fs.writeFileSync(
    path.join(bookStage, 'staged-manifest.json'),
    JSON.stringify({
      title: 'Repo Samples (ch1 + ch2)',
      language: 'en',
      dir: 'ltr',
      isEpub: false,
      chapters,
      obfuscatedFontsDecoded: 0,
      warnings: [],
    }, null, 2),
  );
  runRender({ stagedDir: bookStage, outDir, bookId, maxChapters: 2, maxPagesPerChapter: 4 });
}

function seedComplexWorkbook(stageRoot, outRoot, skipExisting) {
  const bookId = 'complex-workbook';
  const outDir = path.join(outRoot, bookId);
  if (skipExisting && fs.existsSync(path.join(outDir, 'book-manifest.json'))) {
    console.log(`[SEED] SKIP ${bookId} (already exists)`);
    return;
  }
  const bookStage = path.join(stageRoot, bookId);
  const stagedFiles = path.join(bookStage, 'staged');
  fs.mkdirSync(stagedFiles, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const raw = fs.readFileSync(path.join(FIXTURES_DIR, 'complex-interactive-workbook.xhtml'), 'utf8');
  fs.writeFileSync(path.join(stagedFiles, 'workbook.html'), injectPageCss(raw, 520, 680, 'ltr'), 'utf8');
  fs.writeFileSync(
    path.join(bookStage, 'staged-manifest.json'),
    JSON.stringify({
      title: 'Complex & Interactive Workbook (Mode 2)',
      language: 'en',
      dir: 'ltr',
      isEpub: false,
      chapters: [
        {
          id: 'workbook',
          sourceHref: 'complex-interactive-workbook.xhtml',
          stagedFile: 'staged/workbook.html',
          layout: 'reflowable',
          dir: 'ltr',
          widthPx: 520,
          heightPx: 680,
          title: 'Complex & Interactive Workbook Stress Test',
        },
      ],
      obfuscatedFontsDecoded: 0,
      warnings: [],
    }, null, 2),
  );

  runRender({ stagedDir: bookStage, outDir, bookId, maxChapters: 1, maxPagesPerChapter: 2 });

  const privDir = path.join(outDir, 'private');
  fs.mkdirSync(privDir, { recursive: true });
  fs.writeFileSync(
    path.join(privDir, 'answer-key.json'),
    JSON.stringify({
      schemaVersion: '1.0.0',
      rules: [
        { fieldId: 'stu-name', type: 'non_empty', points: 1 },
        { fieldId: 'choice', type: 'exact', expected: 'b', points: 1 },
        { fieldId: 'chk1', type: 'boolean', expected: true, points: 1 },
        { fieldId: 'rng1', type: 'range', min: 60, max: 70, points: 1 },
        { fieldId: 'essay', type: 'includes_ci', expected: 'layout', points: 2 },
      ],
    }, null, 2),
  );
}

function seedRtlBook(stageRoot, outRoot, skipExisting, { bookId, title, language, htmlBody }) {
  const outDir = path.join(outRoot, bookId);
  if (skipExisting && fs.existsSync(path.join(outDir, 'book-manifest.json'))) {
    console.log(`[SEED] SKIP ${bookId} (already exists)`);
    return;
  }
  const bookStage = path.join(stageRoot, bookId);
  const stagedFiles = path.join(bookStage, 'staged');
  fs.mkdirSync(stagedFiles, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const doc = `<!DOCTYPE html><html lang="${language}" dir="rtl"><head><meta charset="utf-8"/><title>${title}</title><style>${baseReflowCss(520, 680, 'rtl')}body{padding:28px;font-family:"Noto Sans Arabic","Noto Naskh Arabic","Noto Sans Hebrew","Noto Sans",sans-serif;font-size:16px;line-height:1.75;text-align:right;}h1{font-size:24px;margin:0 0 14px;}p{margin:0 0 12px;}</style></head><body>${htmlBody}</body></html>`;
  fs.writeFileSync(path.join(stagedFiles, 'chapter1.html'), doc, 'utf8');
  fs.writeFileSync(
    path.join(bookStage, 'staged-manifest.json'),
    JSON.stringify({
      title,
      language,
      dir: 'rtl',
      isEpub: false,
      chapters: [
        {
          id: 'ch1',
          sourceHref: 'chapter1.html',
          stagedFile: 'staged/chapter1.html',
          layout: 'reflowable',
          dir: 'rtl',
          widthPx: 520,
          heightPx: 680,
          title,
        },
      ],
      obfuscatedFontsDecoded: 0,
      warnings: [],
    }, null, 2),
  );
  runRender({ stagedDir: bookStage, outDir, bookId, maxChapters: 1, maxPagesPerChapter: 2 });
}

const ARABIC_BODY = `
<h1>تخطيط الكتب الرقمية من اليمين إلى اليسار</h1>
<p>تعتمد القراءة الرقمية الحديثة على تقديم الصفحات بدقة متناهية عبر جميع المتصفحات والأجهزة دون اختلاف في توزيع الكلمات أو ارتفاع السطور أو محاذاة الفقرات العربية المعقدة التي تتطلب تشكيلا صحيحا للحروف المتصلة واتصالا دقيقا بين المحارف.</p>
<p>عند تحويل النصوص العربية إلى مستندات رقمية ثابتة التخطيط يحتفظ المحرك بكل كلمة وموقعها الهندسي داخل الصفحة، مما يتيح للمستخدم تحديد النص العربي بسلاسة ونسخه والبحث فيه وإضافة الملاحظات والتعليقات التوضيحية دون تشويه ترتيب القراءة الطبيعي من اليمين إلى اليسار.</p>
<p>يضمن هذا الأسلوب توحيد تجربة القراءة للمدارس والجامعات ودور النشر والمكتبات الرقمية، حيث تظهر الرسوم البيانية والجداول والحواشي والروابط الداخلية في نفس الموضع الدقيق لكل قارئ في كل مرة يفتح فيها الكتاب على الحاسوب أو الجهاز اللوحي أو الهاتف الذكي.</p>
<p>بالإضافة إلى ذلك يدعم النظام الفصول متعددة اللغات التي تجمع بين العربية واللاتينية والأرقام والرموز الرياضية، مع الحفاظ على التباين العالي ووضوح الخطوط عند التكبير والتصغير دون أي تشويش أو ضياع للتفاصيل البصرية الدقيقة في الحروف.</p>
<p>تساهم هذه المعمارية أيضا في حفظ تقدم القراءة وتنظيم الإشارات المرجعية ومزامنة الملاحظات بأمان تام مع التحقق من الصلاحيات وحماية الملفات الداخلية الخاصة بكل ناشر ومؤسسة تعليمية عبر روابط موقعة زمنيا ومحددة الصلاحية.</p>
`;

const HEBREW_BODY = `
<h1>עימוד ספרים דיגיטליים מימין לשמאל</h1>
<p>קריאה דיגיטלית מודרנית דורשת תצוגה עקבית ומדויקת של כל עמוד בכל דפדפן ובכל מכשיר ללא הבדלים בשבירת שורות, במרווחים בין מילים או ביישור של פסקאות עבריות ארוכות ומורכבות.</p>
<p>באמצעות המרת התוכן למסמך מוקדם עם גיאומטריה מדויקת לכל מילה, הקורא יכול לסמן טקסט עברי, לחפש מושגים, להוסיף הערות ולנווט בין פרקים תוך שמירה מלאה על כיוון הקריאה הטבעי מימין לשמאל.</p>
<p>המערכת משלבת שפות מרובות, נוסחאות מתמטיות, טבלאות וקישורים פנימיים ושומרת על חדות גבוהה של האותיות גם בהגדלה משמעותית על מסכי מחשב וטלפונים חכמים.</p>
`;

function main() {
  const { outRoot, skipExisting } = parseArgs(process.argv.slice(2));
  fs.mkdirSync(outRoot, { recursive: true });
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mode2-ci-seed-'));
  try {
    seedRepoSamples(stageRoot, outRoot, skipExisting);
    seedComplexWorkbook(stageRoot, outRoot, skipExisting);
    seedRtlBook(stageRoot, outRoot, skipExisting, {
      bookId: 'idpf-arabic-rtl',
      title: 'Arabic RTL CI Fixture',
      language: 'ar',
      htmlBody: ARABIC_BODY,
    });
    seedRtlBook(stageRoot, outRoot, skipExisting, {
      bookId: 'idpf-hebrew-rtl',
      title: 'Hebrew RTL CI Fixture',
      language: 'he',
      htmlBody: HEBREW_BODY,
    });
    console.log(`[SEED] Ready in ${outRoot}`);
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

main();
