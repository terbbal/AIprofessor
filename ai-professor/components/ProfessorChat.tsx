"use client";

import { useEffect, useRef, useState } from "react";

interface Props {
  chapter: string; // 챕터 id
  slide: number;
  personaId: string;
}

interface QA {
  question: string;
  answer: string;
}

// 스트리밍 응답 본문을 델타 단위로 읽어 콜백. 타이핑 효과의 핵심.
async function readStream(res: Response, onDelta: (t: string) => void) {
  const reader = res.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    onDelta(decoder.decode(value, { stream: true }));
  }
}

export default function ProfessorChat({ chapter, slide, personaId }: Props) {
  const [explanation, setExplanation] = useState("");
  const [explaining, setExplaining] = useState(false);
  const [qas, setQas] = useState<QA[]>([]);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 스트리밍 중 맨 아래를 따라갈지. 사용자가 위로 올려 읽기 시작하면 false가 된다.
  const stickRef = useRef(true);

  // 슬라이드 또는 페르소나가 바뀌면 설명을 새로 스트리밍한다.
  useEffect(() => {
    let cancelled = false;
    setExplanation("");
    setQas([]);
    setExplaining(true);
    stickRef.current = true; // 새 설명은 처음부터 따라간다
    (async () => {
      try {
        const res = await fetch("/api/explain", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chapter, slide, personaId }),
        });
        await readStream(res, (t) => {
          if (!cancelled) setExplanation((prev) => prev + t);
        });
      } finally {
        if (!cancelled) setExplaining(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chapter, slide, personaId]);

  // 새 텍스트가 붙을 때마다 맨 아래로. 단 사용자가 위를 읽고 있으면 건드리지 않는다.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTo({ top: el.scrollHeight });
  }, [explanation, qas]);

  // 바닥에서 40px 이내에 있을 때만 "따라가기"를 유지한다.
  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  }

  async function ask(e: React.FormEvent) {
    e.preventDefault();
    const q = question.trim();
    if (!q || asking) return;
    setQuestion("");
    setAsking(true);
    stickRef.current = true; // 내가 질문했으면 답변을 따라간다
    const idx = qas.length;
    setQas((prev) => [...prev, { question: q, answer: "" }]);
    try {
      const res = await fetch("/api/qna", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chapter, slide, personaId, question: q }),
      });
      await readStream(res, (t) => {
        setQas((prev) => {
          const next = [...prev];
          next[idx] = { ...next[idx], answer: next[idx].answer + t };
          return next;
        });
      });
    } finally {
      setAsking(false);
    }
  }

  return (
    // min-h-0 이 없으면 flex 자식의 min-height:auto 때문에 설명이 길어질수록
    // 스크롤 영역이 부모보다 커지고, 아래 질문 폼이 잘려 보이지 않게 된다.
    <div className="flex h-full min-h-0 flex-col bg-white">
      <div className="flex shrink-0 items-center gap-2 border-b border-zinc-200 px-5 py-3.5">
        <span className="text-sm font-medium text-zinc-900">AI 교수</span>
        {explaining && (
          <span className="ml-auto text-xs text-zinc-400">설명 작성 중…</span>
        )}
      </div>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 space-y-6 overflow-y-auto p-5"
      >
        {/* 슬라이드 실시간 설명 */}
        <div className="whitespace-pre-wrap text-[15px] leading-relaxed text-zinc-700">
          {explanation}
          {explaining && (
            <span className="ml-0.5 animate-pulse text-zinc-400">▋</span>
          )}
        </div>

        {/* QnA 스레드 */}
        {qas.map((qa, i) => (
          <div key={i} className="space-y-2.5 border-t border-zinc-100 pt-5">
            <div className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-tr-sm bg-zinc-900 px-3.5 py-2 text-sm text-white">
              {qa.question}
            </div>
            <div className="w-fit max-w-[90%] whitespace-pre-wrap rounded-2xl rounded-tl-sm bg-zinc-100 px-3.5 py-2 text-sm leading-relaxed text-zinc-700">
              {qa.answer || (
                <span className="animate-pulse text-zinc-400">생각 중…</span>
              )}
            </div>
          </div>
        ))}
      </div>

      <form onSubmit={ask} className="shrink-0 border-t border-zinc-200 p-3">
        <div className="flex items-center gap-2">
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="이 슬라이드에 대해 질문하세요"
            className="flex-1 rounded-full border border-zinc-200 bg-zinc-50 px-4 py-2 text-sm text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-zinc-400 focus:bg-white"
          />
          <button
            type="submit"
            disabled={asking || !question.trim()}
            className="rounded-full bg-zinc-900 px-4 py-2 text-sm font-medium text-white transition-opacity hover:bg-zinc-800 disabled:opacity-30"
          >
            질문
          </button>
        </div>
      </form>
    </div>
  );
}
