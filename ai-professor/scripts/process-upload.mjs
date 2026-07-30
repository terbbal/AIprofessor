// 업로드된 강의 PDF를 "챕터"로 자동 변환한다. (업로드 API가 서버에서 실행)
//   1) 페이지별 1장짜리 PDF로 분할  → public/uploads/<id>/p{N}.pdf
//   2) 페이지별 텍스트 추출          → 슬라이드 뼈대 노트
//   3) public/uploads/chapters.json 에 챕터 upsert (같은 id면 교체)
//
// 무거운 의존성(pdfjs/pdf-lib)을 Next 번들에서 분리하려고 별도 node 프로세스로 돌린다.
//
// 사용법: node scripts/process-upload.mjs <pdf경로> <id> <제목>
import { PDFDocument } from "pdf-lib";
import { readFile, writeFile, mkdir } from "fs/promises";
import path from "path";
import { pathToFileURL } from "url";
import { getClient, extractAll, EXTRACT_MODEL } from "./lib/notes.mjs";

const [, , pdfPath, id, titleArg] = process.argv;
if (!pdfPath || !id) {
  console.error("usage: node scripts/process-upload.mjs <pdf> <id> [title]");
  process.exit(1);
}
const title = titleArg || id;
const cwd = process.cwd();
const uploadsDir = path.join(cwd, "public", "uploads");
const outDir = path.join(uploadsDir, id);
const chaptersJson = path.join(uploadsDir, "chapters.json");

// --- 1) 페이지별 분할 -------------------------------------------------------
const srcBytes = await readFile(pdfPath);
const srcDoc = await PDFDocument.load(srcBytes);
const numPages = srcDoc.getPageCount();
await mkdir(outDir, { recursive: true });
for (let i = 0; i < numPages; i++) {
  const one = await PDFDocument.create();
  const [pg] = await one.copyPages(srcDoc, [i]);
  one.addPage(pg);
  await writeFile(path.join(outDir, `p${i + 1}.pdf`), await one.save());
}

// --- 2) 페이지별 텍스트 추출 ------------------------------------------------
const pdfjs = await import(
  pathToFileURL(
    path.join(cwd, "node_modules", "pdfjs-dist", "legacy", "build", "pdf.mjs"),
  ).href
);
const doc = await pdfjs.getDocument({
  data: new Uint8Array(srcBytes),
  useSystemFonts: true,
}).promise;

// 페이지 하단 반복 푸터/페이지번호 같은 잡음 제거
function isNoise(line) {
  if (!line) return true;
  if (/^\s*\d{1,3}\s*\/\s*\d{1,3}\s*$/.test(line)) return true; // "3/14"
  if (/\b\d{1,3}\s*\/\s*\d{1,3}\s*$/.test(line) && line.length < 60) return true;
  return false;
}

function extractLines(items) {
  const lines = [];
  let line = "";
  let lastY = null;
  for (const it of items) {
    const y = it.transform[5];
    if (lastY !== null && Math.abs(y - lastY) > 3) {
      lines.push(line);
      line = "";
    }
    line += it.str;
    if (it.hasEOL) {
      lines.push(line);
      line = "";
    }
    lastY = y;
  }
  if (line) lines.push(line);
  return lines.map((l) => l.trim()).filter((l) => l.length > 0);
}

const pages = [];
for (let p = 1; p <= doc.numPages; p++) {
  const page = await doc.getPage(p);
  const tc = await page.getTextContent();
  const raw = extractLines(tc.items).filter((l) => !isNoise(l));
  pages.push({ slide: p, rawLines: raw });
}

// --- 2b) 뼈대 노트 만들기 ---------------------------------------------------
// 원문 라인을 그대로 key_facts 에 넣으면 문장 조각이 '핵심 사실'이 되어
// 사실 고정 레이어가 무너진다. 키가 있으면 LLM 으로 구조화 추출하고,
// 없으면 기존 동작(원문 슬라이스)으로 폴백한다.
const client = getClient();
if (!client) {
  console.log(
    "  · ANTHROPIC_API_KEY 없음 → 원문 텍스트 폴백으로 뼈대 노트를 만듭니다.\n" +
      "    (key_facts 가 문장 조각일 수 있습니다. 키를 넣고 다시 업로드하면 정제됩니다.)",
  );
} else {
  console.log(`  · 뼈대 노트 추출 중 (${EXTRACT_MODEL}, ${pages.length}장)...`);
}

const extracted = client
  ? await extractAll(client, pages, {
      chapterTitle: title,
      onProgress: (done, total) => {
        if (done === total || done % 5 === 0) {
          console.log(`    ${done}/${total}`);
        }
      },
    })
  : new Array(pages.length).fill(null);

/** 원문 라인 그대로 쓰는 폴백 — LLM 추출 이전의 기존 동작. */
function rawNote({ slide, rawLines }) {
  const slideTitle = rawLines[0] || `슬라이드 ${slide}`;
  const keyFacts = rawLines.slice(1, 13);
  return {
    title: slideTitle,
    key_facts: keyFacts.length ? keyFacts : [slideTitle],
    common_misconceptions: [],
    prerequisites: [],
  };
}

const slides = pages.map((pg, i) => {
  const note = extracted[i] ?? rawNote(pg);
  return {
    slide: pg.slide,
    title: note.title,
    // body 는 화면 표시·검수용 원문. 항상 원문 그대로 남긴다.
    body: pg.rawLines.join("\n") || `(슬라이드 ${pg.slide})`,
    key_facts: note.key_facts,
    common_misconceptions: note.common_misconceptions,
    prerequisites: note.prerequisites,
    notes_source: extracted[i] ? "llm" : "raw",
  };
});

const rawCount = slides.filter((s) => s.notes_source === "raw").length;

// --- 3) chapters.json upsert ------------------------------------------------
const chapter = {
  id,
  title,
  pdfUrl: `/uploads/${path.basename(pdfPath)}`,
  slidesDir: `/uploads/${id}`,
  slides,
};

let store = { chapters: [] };
try {
  store = JSON.parse(await readFile(chaptersJson, "utf-8"));
  if (!Array.isArray(store.chapters)) store.chapters = [];
} catch {
  store = { chapters: [] };
}
const idx = store.chapters.findIndex((c) => c.id === id);
if (idx >= 0) store.chapters[idx] = chapter;
else store.chapters.push(chapter);
store.updatedAt = new Date().toISOString();
await writeFile(chaptersJson, JSON.stringify(store, null, 2), "utf-8");

console.log(
  `챕터 생성 완료: id=${id}, ${numPages}슬라이드 → chapters.json` +
    (rawCount > 0 ? ` (원문 폴백 ${rawCount}장 — 교수 미리보기에서 검수 필요)` : ""),
);
