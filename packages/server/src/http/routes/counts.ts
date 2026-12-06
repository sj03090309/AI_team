import type { FastifyInstance } from 'fastify';
import { listBacklog } from '../../db/backlog.js';
import { getLessons } from '../../owner/lessons.js';
import { listAllTrends } from '../../owner/trends.js';

/**
 * The numbers beside 할 일 제안 / 팀이 배운 것 / 요즘 흐름 공부 (M60). Null
 * when that one could not be read — the screen then shows no number rather
 * than a wrong 0, and one broken list does not take the other two with it.
 */
export interface MoreCounts {
  backlog: number | null;
  lessons: number | null;
  study: number | null;
}

function countOrNull(count: () => number): number | null {
  try {
    return count();
  } catch {
    return null;
  }
}

/** Same lists the pages show, counted here so the screen does not download three whole lists for three numbers. */
export function readMoreCounts(): MoreCounts {
  return {
    backlog: countOrNull(() => listBacklog().length),
    lessons: countOrNull(() => getLessons().length),
    study: countOrNull(() => listAllTrends().reduce((n, r) => n + r.notes.length, 0)),
  };
}

export function registerCountsRoutes(app: FastifyInstance): void {
  app.get('/api/counts', async () => readMoreCounts());
}
