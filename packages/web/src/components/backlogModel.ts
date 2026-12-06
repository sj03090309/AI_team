import { FOLDER_HEALTH_SOURCE } from '@aiteam/shared';
import { roleKo } from '../agents';

/*
 * The suggestions panel's parts that are not React (see Backlog.tsx), so they
 * can be tested without a browser.
 */

export interface BacklogGroups<T> {
  /** What the idle-time folder health check found broken (M59) — shown first. */
  health: T[];
  /** What the team suggested while working. */
  team: T[];
}

export function groupBacklog<T extends { source: string }>(items: readonly T[]): BacklogGroups<T> {
  const groups: BacklogGroups<T> = { health: [], team: [] };
  for (const item of items) {
    if (item.source === FOLDER_HEALTH_SOURCE) groups.health.push(item);
    else groups.team.push(item);
  }
  return groups;
}

/** Who a row came from, in the caption under its title. */
export function backlogSourceLabel(source: string): string {
  if (source === FOLDER_HEALTH_SOURCE) return '건강검진';
  return `${roleKo(source)} 제안`;
}

/** The line under the panel title: where these suggestions came from. */
export function backlogSubtitle(counts: { health: number; team: number }): string {
  if (counts.health > 0 && counts.team > 0) return '건강검진에서 찾은 것과 팀이 일하다 떠올린 것이에요.';
  if (counts.health > 0) return '할 일이 없을 때 폴더를 건강검진해서 찾은 것이에요.';
  if (counts.team > 0) return '팀이 일하다 떠올린 것이에요.';
  return '';
}
