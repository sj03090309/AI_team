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

export function planFor(prompt: string): PlanGuess {
  const text = prompt.trim();
  const ui = UI_WORDS.test(text);
  const backend = BACKEND_WORDS.test(text);
  const kind: PlanKind = ui && backend ? 'fullstack' : ui ? 'ui' : 'backend';
  const size: PlanSize = text.length < 25 ? 'small' : text.length < 60 ? 'medium' : 'large';
  return {
    kind,
    size,
    reason: REASON[kind],
    stages: stagesFor(kind, size),
    preset: `auto-${kind}-${size}`,
  };
}
