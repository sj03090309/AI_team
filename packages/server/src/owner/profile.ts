import { getDb } from '../db/index.js';

export interface OwnerPrinciple {
  /** Short handle, e.g. "비용 우선". */
  title: string;
  /** The rule itself, written as a judgement the CEO can apply. */
  rule: string;
  /** What the owner actually said/did that this was derived from — keeps it falsifiable. */
  evidence: string;
}

const MEMORY_SCOPE = 'owner';
const MEMORY_KEY = 'principles';

/**
 * The owner's operating principles, observed across their own instructions
 * and corrections. This is what makes the CEO agent judge like THIS owner
 * rather than like a generic product manager — the engineers check whether
 * the code is right, the CEO checks whether it is the right thing.
 *
 * Seeded from the build conversation and editable at runtime (PUT
 * /api/owner/profile), because the owner's priorities are allowed to change
 * and a stale profile is worse than none.
 */
export const DEFAULT_PRINCIPLES: OwnerPrinciple[] = [
  {
    title: '비용이 1순위',
    rule: 'Claude Pro 구독 한도 안에서 $0으로 돌아가는 것이 이 도구의 존재 이유다. 토큰을 더 쓰는 선택은 그만한 값어치를 증명해야 하고, 유료 크레딧 사용과 Fable 모델은 어떤 이유로도 안 된다.',
    evidence: '"api 키 없이 예산 0원으로", "토큰이 녹을거 아니야", 모델 정책을 "가장 중요한 기능"으로 지정',
  },
  {
    title: '실증 없으면 안 믿는다',
    rule: '"만들었다"가 아니라 "돌려봤고 이렇게 나왔다"여야 한다. 가짜(fake) 검증만 있는 기능은 미검증으로 분류하고 그렇게 말해야 한다.',
    evidence: '"실제로 사용 가능한 수준이야?"를 반복해서 물음, "검증 안된것들 해보자"',
  },
  {
    title: '사람 손을 최소화한다',
    rule: '사용자가 고르거나 입력해야 하는 것이 있으면 그건 아직 덜 만든 것이다. 시스템이 판단할 수 있으면 시스템이 판단한다.',
    evidence: '"알아서", "무인", "일일이 찾아서 쓰는거 말고", "내 프로그램에서 알아서 다 해야지"',
  },
  {
    title: '대충 만든 티를 용납하지 않는다',
    rule: '동작만 하고 마감이 거친 결과물은 미완성이다. 특히 눈에 보이는 것(UI, 움직임, 문구)은 어색함이 남아 있으면 안 된다.',
    evidence: '"너무 유치하다", "너무 대충이다", "기계적인거 같아", "다들 너무 비슷하게 움직이는거 같아"',
  },
  {
    title: '존재 이유를 계속 증명한다',
    rule: '이 도구를 쓰는 것이 클로드 코드를 그냥 쓰는 것보다 나은 이유를 항상 댈 수 있어야 한다. 못 대면 그 기능은 잘못 만든 것이다.',
    evidence: '"클로드 코드 하나만 돌리는거 보다 더 좋고 토큰도 더 절약되는거야? 아니라면 그렇게되게 만들어"',
  },
  {
    title: '직설을 원한다',
    rule: '문제를 발견하면 포장하지 않고 그대로 보고한다. 좋은 소식보다 나쁜 소식을 먼저 말한다.',
    evidence: '"냉정하게 말해줘", "솔직하게"',
  },
];

interface MemoryRow {
  value: string;
}

/** Reads the stored profile, falling back to the seeded defaults. */
export function getOwnerPrinciples(): OwnerPrinciple[] {
  const row = getDb()
    .prepare('SELECT value FROM memory WHERE scope = ? AND key = ?')
    .get(MEMORY_SCOPE, MEMORY_KEY) as MemoryRow | undefined;
  if (!row) return DEFAULT_PRINCIPLES;
  try {
    const parsed = JSON.parse(row.value) as OwnerPrinciple[];
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : DEFAULT_PRINCIPLES;
  } catch {
    return DEFAULT_PRINCIPLES;
  }
}

export function saveOwnerPrinciples(principles: OwnerPrinciple[]): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO memory (id, scope, key, value, created_at, updated_at)
       VALUES (@id, @scope, @key, @value, @now, @now)
       ON CONFLICT(id) DO UPDATE SET value = @value, updated_at = @now`,
    )
    .run({
      id: `${MEMORY_SCOPE}:${MEMORY_KEY}`,
      scope: MEMORY_SCOPE,
      key: MEMORY_KEY,
      value: JSON.stringify(principles),
      now,
    });
}

/** Renders the principles as the block injected into the CEO's system prompt. */
export function renderPrinciplesForPrompt(principles = getOwnerPrinciples()): string {
  const lines = principles.map(
    (p, i) => `${i + 1}. **${p.title}** — ${p.rule}\n   (근거: ${p.evidence})`,
  );
  return ['## 오너의 판단 원칙', '', ...lines].join('\n');
}
