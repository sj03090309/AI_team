import type { Accessory, AgentColors } from './components/PixelAgent';

export interface Persona {
  name: string;
  /**
   * What this teammate is called on screen. Plain Korean on purpose — "백엔드",
   * "QA", "데브옵스" mean nothing to someone who doesn't write code, and this
   * label is the first thing they read in the office and the chat.
   */
  role: string;
  /** One-line "what this person actually does", shown on hover. */
  job: string;
  colors: AgentColors;
  accessory: Accessory;
  /** Home desk position in office pixel-scene units (384x180; x = center, y = feet). */
  desk: { x: number; y: number };
}

/**
 * The agent roster (mirrors .claude/agents/*.md) — a real IT product team.
 * Shared by the office and the chat. Front row = the build pipeline
 * (기획자/서버 담당/화면 담당/팀장), back row = 디자이너/테스트 담당/환경 담당/보안 담당.
 *
 * The back row was re-spaced when the security engineer joined (M16): desks
 * are solid obstacles for the walk routing, and at 28px half-width their
 * centres must stay ≥56px apart or people would have to walk through one.
 */
export const ROSTER: Persona[] = [
  {
    name: 'ceo',
    role: '대표',
    job: '결과가 원하던 방향인지 마지막으로 봐요',
    // sharp suit, silver-streaked hair — the corner desk by the window
    colors: { hair: '#4a4a52', shirt: '#2f3b52', accent: '#8fa6c8' },
    accessory: [
      { x: 6, y: 8, c: '#c4544f' },
      { x: 7, y: 8, c: '#c4544f' },
      { x: 7, y: 9, c: '#a83f3b' },
      { x: 4, y: 2, c: '#8b8684' },
      { x: 11, y: 2, c: '#8b8684' },
    ],
    desk: { x: 344, y: 138 },
  },
  {
    name: 'pm',
    role: '기획자',
    job: '무엇을 만들지 정리해요',
    // neat side-part + a pair of glasses — the one with the roadmap
    colors: { hair: '#3a3550', shirt: '#6366f1', accent: '#a5b4fc' },
    accessory: [
      { x: 5, y: 4, c: '#221a2b' },
      { x: 7, y: 4, c: '#221a2b' },
      { x: 8, y: 4, c: '#221a2b' },
      { x: 10, y: 4, c: '#221a2b' },
    ],
    desk: { x: 58, y: 162 },
  },
  {
    name: 'backend',
    role: '서버 담당',
    job: '눈에 안 보이는 속(기능·데이터)을 만들어요',
    // over-ear headphones, deep-focus mode
    colors: { hair: '#2a2f3a', shirt: '#4b83c4', accent: '#7fb2e8' },
    accessory: [
      { x: 3, y: 4, c: '#1a1f28' },
      { x: 3, y: 5, c: '#1a1f28' },
      { x: 12, y: 4, c: '#1a1f28' },
      { x: 12, y: 5, c: '#1a1f28' },
      { x: 5, y: 1, c: '#7fb2e8' },
      { x: 10, y: 1, c: '#7fb2e8' },
    ],
    desk: { x: 140, y: 162 },
  },
  {
    name: 'frontend',
    role: '화면 담당',
    job: '눈에 보이는 화면을 만들어요',
    colors: { hair: '#2f2a3d', shirt: '#cf6f9a', accent: '#e8a6c2' },
    // beanie + a coffee that never leaves the hand
    accessory: [
      { x: 4, y: 1, c: '#e8a6c2' },
      { x: 5, y: 1, c: '#e8a6c2' },
      { x: 6, y: 1, c: '#e8a6c2' },
      { x: 7, y: 1, c: '#e8a6c2' },
      { x: 8, y: 1, c: '#e8a6c2' },
      { x: 3, y: 2, c: '#b8567f' },
      { x: 13, y: 11, c: '#e8d9a0' },
      { x: 13, y: 10, c: '#6fc3d8' },
    ],
    desk: { x: 222, y: 162 },
  },
  {
    name: 'techlead',
    role: '팀장',
    job: '만든 걸 검토하고 통과시켜요',
    // reading glasses pushed up + senior-gray temples
    colors: { hair: '#4a4544', shirt: '#3f9e82', accent: '#8fd7c0' },
    accessory: [
      { x: 4, y: 2, c: '#8b8684' },
      { x: 11, y: 2, c: '#8b8684' },
      { x: 5, y: 4, c: '#2c2c34' },
      { x: 6, y: 4, c: '#2c2c34' },
      { x: 9, y: 4, c: '#2c2c34' },
      { x: 10, y: 4, c: '#2c2c34' },
    ],
    desk: { x: 300, y: 162 },
  },
  {
    name: 'designer',
    role: '디자이너',
    job: '화면 모양과 색을 정해요',
    // beret + stylus tucked behind the ear
    colors: { hair: '#33304a', shirt: '#c99a3f', accent: '#e6c877' },
    accessory: [
      { x: 4, y: 1, c: '#e6c877' },
      { x: 5, y: 1, c: '#e6c877' },
      { x: 6, y: 1, c: '#e6c877' },
      { x: 7, y: 1, c: '#e6c877' },
      { x: 8, y: 1, c: '#d8b25a' },
      { x: 12, y: 3, c: '#c96f4a' },
      { x: 12, y: 4, c: '#c96f4a' },
    ],
    desk: { x: 62, y: 112 },
  },
  {
    name: 'qa',
    role: '테스트 담당',
    job: '진짜 잘 되는지 하나씩 눌러봐요',
    // sharp bob cut + a checklist always in reach
    colors: { hair: '#22252e', shirt: '#c4544f', accent: '#e89b97' },
    accessory: [
      { x: 3, y: 3, c: '#22252e' },
      { x: 12, y: 3, c: '#22252e' },
      { x: 3, y: 4, c: '#22252e' },
      { x: 12, y: 4, c: '#22252e' },
      { x: 13, y: 11, c: '#e6eaf4' },
      { x: 13, y: 10, c: '#4ab07a' },
    ],
    desk: { x: 138, y: 112 },
  },
  {
    name: 'devops',
    role: '환경 담당',
    job: '프로그램이 잘 돌아가게 설정을 손봐요',
    // backwards cap — the one who reboots the server
    colors: { hair: '#3a3a42', shirt: '#9268c4', accent: '#c6a3e6' },
    accessory: [
      { x: 4, y: 1, c: '#9268c4' },
      { x: 5, y: 1, c: '#9268c4' },
      { x: 6, y: 1, c: '#9268c4' },
      { x: 7, y: 1, c: '#9268c4' },
      { x: 8, y: 1, c: '#9268c4' },
      { x: 9, y: 2, c: '#7a4fb0' },
      { x: 10, y: 2, c: '#7a4fb0' },
    ],
    desk: { x: 214, y: 112 },
  },
  {
    name: 'security',
    role: '보안 담당',
    job: '뚫릴 만한 곳이 없는지 살펴봐요',
    // hoodie up, dark slate — the one who reads code looking for the way in
    colors: { hair: '#242832', shirt: '#41505f', accent: '#7d919f' },
    accessory: [
      // hood bunched at the shoulders
      { x: 2, y: 5, c: '#33404d' },
      { x: 3, y: 4, c: '#33404d' },
      { x: 12, y: 4, c: '#33404d' },
      { x: 13, y: 5, c: '#33404d' },
      // small shield badge on the chest
      { x: 7, y: 8, c: '#d8b25a' },
      { x: 8, y: 8, c: '#d8b25a' },
      { x: 7, y: 9, c: '#b8933f' },
      { x: 8, y: 9, c: '#b8933f' },
    ],
    desk: { x: 290, y: 112 },
  },
  {
    name: 'cleaner',
    role: '이윤서',
    job: '사무실을 치워요 (개발엔 참여 안 해요)',
    // 사진 속 인물 기반: 짧은 검은 머리 + 차콜 회색 티셔츠 + 손목 구슬 팔찌.
    // 개발 파이프라인엔 안 들어가는 배경 캐릭터 — 사무실을 계속 돌며 청소한다.
    colors: { hair: '#17171c', shirt: '#4a4a52', accent: '#8a8a92' },
    accessory: [
      // 볼륨 있는 짧은 검은 머리 (앞머리 살짝)
      { x: 5, y: 1, c: '#17171c' },
      { x: 6, y: 1, c: '#17171c' },
      { x: 9, y: 1, c: '#17171c' },
      { x: 10, y: 1, c: '#17171c' },
      // 손에 든 빗자루: 자루(세로) + 짚솔(아래)
      { x: 13, y: 6, c: '#8a5a33' },
      { x: 13, y: 7, c: '#8a5a33' },
      { x: 13, y: 8, c: '#8a5a33' },
      { x: 13, y: 9, c: '#8a5a33' },
      { x: 12, y: 10, c: '#d8b25a' },
      { x: 13, y: 10, c: '#d8b25a' },
      { x: 14, y: 10, c: '#d8b25a' },
      { x: 12, y: 11, c: '#c99a3f' },
      { x: 14, y: 11, c: '#c99a3f' },
      // 손목 구슬 팔찌 (붉은 톤)
      { x: 3, y: 10, c: '#a8483f' },
    ],
    // 책상이 아니라 청소도구를 두는 왼쪽 구석(물통 옆)이 홈.
    desk: { x: 24, y: 150 },
  },
];

export function personaFor(name: string): Persona | undefined {
  return ROSTER.find((p) => p.name === name);
}

export function roleKo(name: string): string {
  return personaFor(name)?.role ?? name;
}

/** Plain-language "what this teammate does", for tooltips and stage lists. */
export function jobKo(name: string): string {
  return personaFor(name)?.job ?? '';
}

/**
 * Picks the right Korean particle for `word` — the choice depends on whether
 * the last syllable ends in a consonant (받침). Hard-coding one form gives
 * "코딩와" instead of "코딩과", which reads as broken Korean.
 */
export function withParticle(word: string, withBatchim: string, withoutBatchim: string): string {
  const last = word.trim().slice(-1).toUpperCase();
  const code = last.charCodeAt(0);
  // Hangul syllables are laid out so (code - 0xac00) % 28 is the final-consonant index; 0 = none.
  const hangulBatchim = code >= 0xac00 && code <= 0xd7a3 && (code - 0xac00) % 28 !== 0;
  // Latin letters/digits read in Korean: 엘/엠/엔, 일/삼/육/칠/팔/영 end in a consonant ("PM과", "QA와").
  const latinBatchim = 'LMN130678'.includes(last);
  return `${word}${hangulBatchim || latinBatchim ? withBatchim : withoutBatchim}`;
}
