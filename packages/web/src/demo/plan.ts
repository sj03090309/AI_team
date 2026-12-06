import type { PrecheckWarning } from '@aiteam/shared';

/**
 * A rough guess at which teammates a request needs — the demo's stand-in for
 * the real planner behind "누가 맡을지 미리 보기". Keyword based, on purpose.
 */
export type PlanKind = 'ui' | 'backend' | 'fullstack' | 'build';
export type PlanSize = 'small' | 'medium' | 'large';

export interface PlanGuess {
  kind: PlanKind;
  size: PlanSize;
  reason: string;
  stages: string[];
  /** Name the run gets, like the real "auto-ui-medium". */
  preset: string;
}

const UI_WORDS = /화면|디자인|버튼|색|스타일|모양|레이아웃|페이지|카드|목록 위|다크|어두운|ui|ux/i;
const BACKEND_WORDS = /api|서버|데이터|저장|db|로그인|주문|알림|마감|계산|검색/i;

const REASON: Record<PlanKind, string> = {
  ui: '눈에 보이는 화면을 다루는 일이라 화면 담당이 맡아요',
  backend: '눈에 안 보이는 기능을 만드는 일이라 서버 담당이 맡아요',
  fullstack: '화면과 기능을 모두 다루는 일이라 두 담당이 같이 맡아요',
  build: '설정을 손보는 일이라 환경 담당이 맡아요',
};

function stagesFor(kind: PlanKind, size: PlanSize): string[] {
  if (kind === 'build') return size === 'small' ? ['devops'] : ['pm', 'devops', 'techlead'];
  if (size === 'small') return [kind === 'ui' ? 'frontend' : 'backend'];
  if (size === 'medium') {
    if (kind === 'ui') return ['pm', 'frontend', 'techlead'];
    if (kind === 'backend') return ['pm', 'backend', 'techlead'];
    return ['pm', 'backend', 'frontend', 'techlead'];
  }
  if (kind === 'ui') return ['pm', 'designer', 'frontend', 'qa', 'techlead'];
  if (kind === 'backend') return ['pm', 'backend', 'qa', 'techlead'];
  return ['pm', 'designer', 'backend', 'qa', 'techlead'];
}

export function planFor(prompt: string, opts: { solo?: boolean; planFirst?: boolean } = {}): PlanGuess {
  const text = prompt.trim();
  const ui = UI_WORDS.test(text);
  const backend = BACKEND_WORDS.test(text);
  const kind: PlanKind = ui && backend ? 'fullstack' : ui ? 'ui' : 'backend';
  const size: PlanSize = text.length < 25 ? 'small' : text.length < 60 ? 'medium' : 'large';
  // 혼자 빠르게 (M59): one engineer — after a planner only when 계획 먼저 is on too.
  if (opts.solo) {
    const engineer = kind === 'ui' ? 'frontend' : 'backend';
    return {
      kind,
      size,
      reason: opts.planFirst
        ? '혼자 빠르게와 계획 먼저 확인을 같이 켜서, 기획자가 계획을 보여드리고 괜찮다고 하시면 한 명이 바로 만들어요.'
        : '혼자 빠르게를 켜서 한 명만 일해요. 기획·테스트·검토는 건너뛰어요.',
      stages: opts.planFirst ? ['pm', engineer] : [engineer],
      preset: `auto-${kind === 'ui' ? 'ui' : 'backend'}-solo${opts.planFirst ? '-plan' : ''}`,
    };
  }
  return {
    kind,
    size,
    reason: REASON[kind],
    stages: stagesFor(kind, size),
    preset: `auto-${kind}-${size}`,
  };
}

/**
 * The demo's take on the submit-time check (M59): only the case people try
 * first — "push까지 해줘" — since the real rules live on the server.
 */
export function demoWarnings(prompt: string): PrecheckWarning[] {
  return /\bgit\s+push\b|(?<![\w.-])(?:푸시|push)(?![\w-])(?!\s*(?:알림|notification))/i.test(prompt)
    ? [{ code: 'push', message: '팀은 커밋까지만 하고 push(깃허브에 올리기)는 못 해요. 끝난 뒤 직접 올려 주세요.' }]
    : [];
}
