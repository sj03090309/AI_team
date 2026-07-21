import type { Accessory, AgentColors } from './components/PixelAgent';

export interface Persona {
  name: string;
  role: string;
  colors: AgentColors;
  accessory: Accessory;
  /** Home desk position in office pixel-scene units (384x180; x = center, y = feet). */
  desk: { x: number; y: number };
}

/**
 * The agent roster (mirrors .claude/agents/*.md). Shared by the office and the
 * chat. Front row = the build pipeline, back row = support roles.
 */
export const ROSTER: Persona[] = [
  {
    name: 'planner',
    role: '기획',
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
    name: 'coder',
    role: '코딩',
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
    role: '프론트',
    colors: { hair: '#2f2a3d', shirt: '#cf6f9a', accent: '#e8a6c2' },
    // designer's beret + a brush in hand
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
    name: 'reviewer',
    role: '검토',
    colors: { hair: '#3a2f2f', shirt: '#3f9e82', accent: '#8fd7c0' },
    accessory: [
      { x: 13, y: 10, c: '#bfe9db' },
      { x: 14, y: 10, c: '#bfe9db' },
      { x: 13, y: 11, c: '#bfe9db' },
      { x: 14, y: 12, c: '#6b4423' },
    ],
    desk: { x: 300, y: 162 },
  },
  {
    name: 'tester',
    role: '테스트',
    colors: { hair: '#33304a', shirt: '#c99a3f', accent: '#e6c877' },
    accessory: [
      { x: 5, y: 3, c: '#a07a2c' },
      { x: 6, y: 3, c: '#bfe2f5' },
      { x: 7, y: 3, c: '#a07a2c' },
      { x: 8, y: 3, c: '#a07a2c' },
      { x: 9, y: 3, c: '#bfe2f5' },
      { x: 10, y: 3, c: '#a07a2c' },
    ],
    desk: { x: 96, y: 112 },
  },
  {
    name: 'debugger',
    role: '디버그',
    colors: { hair: '#22252e', shirt: '#c4544f', accent: '#e89b97' },
    accessory: [
      { x: 5, y: 1, c: '#c4544f' },
      { x: 6, y: 1, c: '#c4544f' },
      { x: 7, y: 1, c: '#c4544f' },
      { x: 8, y: 1, c: '#c4544f' },
      { x: 9, y: 1, c: '#c4544f' },
      { x: 10, y: 1, c: '#c4544f' },
      { x: 3, y: 2, c: '#9c3f3b' },
    ],
    desk: { x: 192, y: 112 },
  },
  {
    name: 'docs-writer',
    role: '문서',
    colors: { hair: '#3a3a42', shirt: '#9268c4', accent: '#c6a3e6' },
    accessory: [
      { x: 12, y: 3, c: '#e6b84a' },
      { x: 12, y: 4, c: '#e6b84a' },
      { x: 12, y: 5, c: '#333333' },
    ],
    desk: { x: 288, y: 112 },
  },
];

export function personaFor(name: string): Persona | undefined {
  return ROSTER.find((p) => p.name === name);
}

export function roleKo(name: string): string {
  return personaFor(name)?.role ?? name;
}

/**
 * Picks the right Korean particle for `word` — the choice depends on whether
 * the last syllable ends in a consonant (받침). Hard-coding one form gives
 * "코딩와" instead of "코딩과", which reads as broken Korean.
 */
export function withParticle(word: string, withBatchim: string, withoutBatchim: string): string {
  const last = word.trim().slice(-1);
  const code = last.charCodeAt(0);
  // Hangul syllables are laid out so (code - 0xac00) % 28 is the final-consonant index; 0 = none.
  const hasBatchim = code >= 0xac00 && code <= 0xd7a3 && (code - 0xac00) % 28 !== 0;
  return `${word}${hasBatchim ? withBatchim : withoutBatchim}`;
}
