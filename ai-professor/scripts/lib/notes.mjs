// 슬라이드 원문 텍스트 → 구조화된 "뼈대 노트" (사실 고정 레이어).
//
// 왜 필요한가: PDF에서 뽑은 텍스트를 줄 단위로 잘라 key_facts 에 넣으면
// "and computer science in general: e.g.," 같은 문장 조각이 '핵심 사실'로 들어간다.
// 그러면 AI 교수가 그 조각을 근거로 설명하게 되고, README 가 약속한
// "AI 가 없는 개념을 지어내지 못한다"의 전제 자체가 무너진다.
//
// 이 모듈은 슬라이드 텍스트를 LLM 으로 한 번 정제해 완결된 사실 문장으로 바꾼다.
// 업로드 시 1회만 돌고, 결과는 chapters.json 에 저장된다 (학습 중 재호출 없음).
//
// ⚠️ 순수 node 스크립트라 lib/anthropic.ts(경로 별칭 + TS)를 import 할 수 없다.
//    모델 등급 전략은 그쪽과 동일하게 유지할 것.

import Anthropic from "@anthropic-ai/sdk";

/** 뼈대 노트 추출 — 기계적인 재구성 작업이라 가장 저렴한 등급으로 충분하다. */
export const EXTRACT_MODEL = "claude-haiku-4-5";

/** 키가 있을 때만 클라이언트를 만든다. 없으면 null → 호출부가 원문 폴백으로 처리. */
export function getClient() {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  return new Anthropic({ apiKey: key });
}

const NOTE_SCHEMA = {
  type: "object",
  properties: {
    title: {
      type: "string",
      description: "이 슬라이드의 주제를 나타내는 짧은 제목. 원문에 제목이 있으면 그대로 쓴다.",
    },
    key_facts: {
      type: "array",
      items: { type: "string" },
      description:
        "이 슬라이드가 반드시 정확히 전달해야 하는 핵심 사실. 각 항목은 그 자체로 완결된 하나의 문장이어야 한다.",
    },
    common_misconceptions: {
      type: "array",
      items: { type: "string" },
      description: "학생이 이 내용에서 흔히 하는 오해. 원문 근거로 확실할 때만 넣고, 없으면 빈 배열.",
    },
    prerequisites: {
      type: "array",
      items: { type: "string" },
      description: "이 슬라이드를 이해하는 데 필요한 선행 개념. 없으면 빈 배열.",
    },
  },
  required: ["title", "key_facts", "common_misconceptions", "prerequisites"],
  additionalProperties: false,
};

const EXTRACT_SYSTEM = [
  "당신은 대학 '프로그래밍 언어론' 강의자료를 구조화하는 조교입니다.",
  "슬라이드 한 장의 원문 텍스트를 받아, 그 슬라이드의 '뼈대 노트'를 만듭니다.",
  "",
  "== 절대 규칙 ==",
  "- 원문에 있는 내용만 쓰세요. 원문에 없는 개념·정의·예시를 절대 추가하지 마세요.",
  "- 이건 요약이 아니라 '사실 고정'입니다. 이후 AI 교수는 오직 여기 적힌 것만 근거로 설명합니다.",
  "- 확실하지 않으면 넣지 마세요. 적게 넣는 것이 틀리게 넣는 것보다 낫습니다.",
  "",
  "== key_facts 작성법 ==",
  "- 각 항목은 그 자체로 완결된 문장이어야 합니다.",
  "  나쁨: 'and computer science in general: e.g.,'  ← 문장 조각",
  "  나쁨: '• Data structures (e.g., lists, trees, graphs)'  ← 불릿 기호와 파편",
  "  좋음: '귀납적 정의는 프로그래밍 언어의 구문과 의미론을 정의하는 데 사용된다.'",
  "- 원문의 줄바꿈·불릿 기호·페이지 번호는 버리고 내용만 남기세요.",
  "- 슬라이드 한 장당 보통 2~6개입니다. 내용이 얇은 표지·목차 슬라이드는 1개여도 됩니다.",
  "- 원문이 영어여도 key_facts 는 한국어로 쓰되, 전문 용어는 'CFG(문맥자유문법)'처럼 원어를 함께 남기세요.",
  "",
  "== common_misconceptions ==",
  "- 원문이 명시적으로 경고하거나, 정의상 헷갈릴 여지가 분명할 때만 넣으세요.",
  "- 지어내지 마세요. 대부분의 슬라이드는 빈 배열이 정답입니다.",
].join("\n");

/**
 * 슬라이드 원문 라인들 → 구조화된 뼈대 노트.
 * 실패하면 null 을 반환한다 (호출부가 원문 폴백으로 처리).
 */
export async function extractNote(client, { slide, rawLines, chapterTitle }) {
  const body = rawLines.join("\n").slice(0, 6000);
  if (!body.trim()) return null;

  const userMsg = [
    `과목 자료: ${chapterTitle}`,
    `슬라이드 번호: ${slide}`,
    "",
    "=== 슬라이드 원문 텍스트 ===",
    body,
  ].join("\n");

  const res = await client.messages.create({
    model: EXTRACT_MODEL,
    max_tokens: 2048,
    system: EXTRACT_SYSTEM,
    output_config: { format: { type: "json_schema", schema: NOTE_SCHEMA } },
    messages: [{ role: "user", content: userMsg }],
  });

  if (res.stop_reason === "refusal") return null;

  const text = res.content.find((b) => b.type === "text")?.text;
  if (!text) return null;

  const parsed = JSON.parse(text);
  // 스키마가 강제되긴 하지만, 빈 key_facts 는 폴백이 나으므로 여기서 한 번 더 거른다.
  const keyFacts = (parsed.key_facts ?? []).map((f) => f.trim()).filter(Boolean);
  if (keyFacts.length === 0) return null;

  return {
    title: (parsed.title ?? "").trim() || `슬라이드 ${slide}`,
    key_facts: keyFacts,
    common_misconceptions: (parsed.common_misconceptions ?? [])
      .map((m) => m.trim())
      .filter(Boolean),
    prerequisites: (parsed.prerequisites ?? []).map((p) => p.trim()).filter(Boolean),
  };
}

/**
 * 여러 슬라이드를 제한된 동시성으로 처리한다.
 * 한 장이 실패해도 전체 업로드를 실패시키지 않는다 — 그 장만 원문 폴백.
 */
export async function extractAll(client, slides, { chapterTitle, concurrency = 4, onProgress }) {
  const results = new Array(slides.length).fill(null);
  let cursor = 0;
  let done = 0;

  async function worker() {
    while (cursor < slides.length) {
      const i = cursor++;
      try {
        results[i] = await extractNote(client, {
          slide: slides[i].slide,
          rawLines: slides[i].rawLines,
          chapterTitle,
        });
      } catch (err) {
        // 개별 슬라이드 실패는 폴백으로 흡수. 원인은 남겨서 진단 가능하게.
        console.warn(
          `  ! 슬라이드 ${slides[i].slide} 추출 실패 (원문 폴백): ${err?.message ?? err}`,
        );
        results[i] = null;
      }
      onProgress?.(++done, slides.length);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, slides.length) }, worker),
  );
  return results;
}
