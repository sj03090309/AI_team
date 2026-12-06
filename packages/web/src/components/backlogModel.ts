import { FOLDER_HEALTH_SOURCE } from '@aiteam/shared';
import { roleKo } from '../agents';

/*
 * The suggestions panel's parts that are not React (see Backlog.tsx), so they
 * can be tested without a browser.
 */

/** Ideas the assistant found on its own (M26) — see server scout/index.ts. */
export const SCOUT_SOURCE = 'scout';

export interface BacklogGroups<T> {
  /** What the idle-time folder health check found broken (M59) — shown first. */
  health: T[];
  /** What the team suggested while working. */
  team: T[];
  /** The scout's ideas for programs that don't exist yet. */
  scout: T[];
}

export function groupBacklog<T extends { source: string }>(items: readonly T[]): BacklogGroups<T> {
  const groups: BacklogGroups<T> = { health: [], team: [], scout: [] };
  for (const item of items) {
    if (item.source === FOLDER_HEALTH_SOURCE) groups.health.push(item);
    else if (item.source === SCOUT_SOURCE) groups.scout.push(item);
    else groups.team.push(item);
  }
  return groups;
}

/** Who a row came from, in the caption under its title. */
export function backlogSourceLabel(source: string): string {
  if (source === FOLDER_HEALTH_SOURCE) return '건강검진';
  if (source === SCOUT_SOURCE) return '비서가 찾아온 것';
  return `${roleKo(source)} 제안`;
}

/** The line under the panel title: where these suggestions came from. */
export function backlogSubtitle(counts: { health: number; team: number; scout: number }): string {
  const kinds = [
    counts.health > 0 && 'health',
    counts.team > 0 && 'team',
    counts.scout > 0 && 'scout',
  ].filter(Boolean) as Array<keyof typeof counts>;
  if (kinds.length === 0) return '';
  if (kinds.length === 1) {
    const only = {
      health: '할 일이 없을 때 폴더를 건강검진해서 찾은 것',
      team: '팀이 일하다 떠올린 것',
      scout: '할 일이 없을 때 비서가 찾아온 것',
    }[kinds[0]];
    return `${only}이에요.`;
  }
  const short = { health: '건강검진에서 찾은 것', team: '팀이 일하다 떠올린 것', scout: '비서가 찾아온 것' };
  const words = kinds.map((k) => short[k]);
  return words.length === 2 ? `${words[0]}과 ${words[1]}이에요.` : `${words.join(', ')}이에요.`;
}
