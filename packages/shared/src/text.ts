/**
 * Turning what the pipeline wrote down into something the owner can read.
 *
 * Shared because both sides need it: the server writes new reasons through
 * it, and the dashboard runs rows already in the database through it — those
 * were written before this existed, in English or as raw review markdown.
 */

/** What every teammate is called on screen — mirrors web/src/agents.ts. */
export const STAGE_KO: Readonly<Record<string, string>> = {
  pm: '기획자',
  designer: '디자이너',
  backend: '서버 담당',
  frontend: '화면 담당',
  qa: '테스트 담당',
  techlead: '팀장',
  devops: '환경 담당',
  security: '보안 담당',
  ceo: '대표',
};

export function stageKo(stage: string): string {
  return STAGE_KO[stage] ?? stage;
}

/** Markdown down to the words: no headings, rules, emphasis, tables or list markers. */
export function markdownToLines(md: string): string[] {
  return md
    .split('\n')
    .map((l) =>
      l
        .replace(/^\s*(#{1,6}|>|[-*+]|\d+[.)])\s+/, '')
        .replace(/\*\*|__|`/g, '')
        .replace(/\s*\|\s*/g, ' ')
        .trim(),
    )
    .filter((l) => l !== '' && !/^[-*_=:\s|]+$/.test(l));
}

/** A line that only states the verdict ("판정: 조건부 승인", "반려") — true but not a reason. */
const VERDICT_ONLY = /^(판정\s*[:：]?\s*)?(조건부\s*승인|승인|반려)\s*[.!]?$|^판정\s*[:：]/;
/** A heading that introduces the actual problems. */
const FINDINGS_HEAD = /^(지적\s*사항|핵심\s*근거|수정\s*(이\s*)?필요|필수\s*수정|문제점?|블로커|고칠\s*것)/;

/**
 * The one or two sentences of a tech-lead review that say what is wrong.
 *
 * The whole review used to be pasted into the queue row and the briefing —
 * "84 테스트 통과 확인 완료. 핵심 파일 직접 판독 결과: --- ## 판정: 조건부
 * 승인 84 pass / 0 fail…" — and the actual complaint was past the cut-off.
 */
export function verdictGist(review: string, max = 180): string {
  const lines = markdownToLines(review);

  const basis = lines.find((l) => /^핵심\s*근거\s*[:：]/.test(l));
  let picked: string[];
  if (basis) {
    picked = [basis.replace(/^핵심\s*근거\s*[:：]\s*/, '')];
  } else {
    const head = lines.findIndex((l) => FINDINGS_HEAD.test(l));
    picked =
      head >= 0
        ? lines.slice(head + 1, head + 3)
        : lines.filter((l) => !VERDICT_ONLY.test(l)).slice(0, 2);
  }

  const text = picked.join(' · ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

const REVIEW_PREFIX = '팀장이 수정을 요구했어요 — ';

/**
 * Legacy reasons the pipeline wrote in English before it spoke Korean. Matched
 * by shape, so the stage name and the technical detail carry over.
 */
const LEGACY: Array<[RegExp, (m: RegExpExecArray) => string]> = [
  [
    /^Rate limited during stage "([^"]+)"/,
    (m) => `사용량 한도에 걸려 쉬는 중이에요 (${stageKo(m[1])} 차례) — 한도가 풀리면 이어서 해요`,
  ],
  [
    /^Connection lost during stage "([^"]+)"/,
    (m) => `연결이 끊겨서 멈췄어요 (${stageKo(m[1])} 차례) — 잠시 뒤 저절로 다시 시도해요`,
  ],
  [/^Paused: another workspace/, () => '다른 작업이 사용량 한도에 걸려서 같이 쉬는 중이에요'],
  [/^Cancelled by owner during stage "([^"]+)"/, (m) => `${stageKo(m[1])} 차례에서 취소했어요`],
  [
    /^Stage "([^"]+)" hit an authentication error/,
    (m) => `로그인이 풀려서 멈췄어요 (${stageKo(m[1])} 차례)`,
  ],
  [/^Stage "([^"]+)" failed \((.*)\)$/s, (m) => `${stageKo(m[1])} 차례에서 오류가 나서 멈췄어요 · ${m[2]}`],
  [/^Workspace "([^"]+)" is not usable/, (m) => `작업 폴더를 git 저장소로 쓸 수 없어요 (${m[1]})`],
  [/^No agent definition found for stage "([^"]+)"/, (m) => `${stageKo(m[1])} 설정 파일을 찾지 못했어요`],
];

/**
 * A stored stop reason, made readable: Korean, one line, and — for a rejected
 * review — the complaint rather than the whole review.
 */
export function reasonForDisplay(raw: string | null | undefined): string {
  if (!raw) return '';
  const text = raw.trim();
  if (text.startsWith(REVIEW_PREFIX)) {
    const gist = verdictGist(text.slice(REVIEW_PREFIX.length));
    return gist ? `${REVIEW_PREFIX}${gist}` : REVIEW_PREFIX.replace(/ — $/, '');
  }
  for (const [re, fmt] of LEGACY) {
    const m = re.exec(text);
    if (m) return fmt(m);
  }
  return text.replace(/\s+/g, ' ');
}
