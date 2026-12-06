import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getOwnerPrinciples, saveOwnerPrinciples } from '../../owner/profile.js';
import { getLessons } from '../../owner/lessons.js';
import { listAllTrends } from '../../owner/trends.js';
import { studyUsageSummary } from '../../db/study-usage.js';
import { buildBriefing } from '../../briefing/index.js';
import { askAssistant } from '../../assistant/index.js';

const ownerProfileSchema = z.object({
  principles: z
    .array(
      z.object({
        title: z.string().min(1),
        rule: z.string().min(1),
        evidence: z.string().default(''),
      }),
    )
    .min(1, '원칙은 최소 1개 필요해요'),
});

/**
 * One question for the assistant, plus enough thread to follow along.
 *
 * Every field is bounded, including each turn of the thread (M22). The count
 * was capped but the size was not, and the thread is replayed into the prompt
 * on every turn — so twenty unbounded strings meant one client could make a
 * single question cost arbitrarily much of the window the queue runs on.
 */
const askBodySchema = z.object({
  message: z.string().min(1, '무엇을 물어볼지 적어주세요').max(2000),
  history: z
    .array(z.object({ role: z.enum(['you', 'assistant']), text: z.string().max(2000) }))
    .max(20)
    .optional(),
});

export function registerAssistantRoutes(app: FastifyInstance): void {
  /**
   * What the team has learned so far, newest-and-most-repeated first.
   *
   * The self-growth loop had no window into it at all — lessons went into the
   * DB and silently into later prompts, so the one thing that makes this more
   * than a wrapper around Claude Code was invisible. The dashboard reads this.
   */
  /**
   * What each teammate concluded about their own field during idle time
   * (M16). Grouped by role, newest study first — see owner/trends.ts.
   */
  /**
   * "없는 동안 이런 일이 있었습니다" (M18). `since` is when the owner last
   * looked — the client keeps it, because "last looked" is a property of the
   * browser someone left open, not of the server.
   */
  app.get('/api/briefing', async (request) => {
    const { since } = request.query as { since?: string };
    const from = since && !Number.isNaN(Date.parse(since)) ? since : null;
    return buildBriefing(from);
  });

  /**
   * Ask the assistant something (M19). It answers from stored state and may
   * propose actions, but never performs them — the returned `actions` become
   * buttons the owner clicks, which then hit the ordinary write endpoints.
   */
  app.post('/api/ask', async (request, reply) => {
    const parsed = askBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }
    try {
      return await askAssistant(parsed.data.message, parsed.data.history ?? []);
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/trends', async () => {
    return { trends: listAllTrends(), usage: studyUsageSummary() };
  });

  app.get('/api/lessons', async () => {
    const lessons = [...getLessons()].sort(
      (a, b) => b.hits - a.hits || b.at.localeCompare(a.at),
    );
    return { lessons };
  });

  // --- owner profile: what the CEO judges against ---

  app.get('/api/owner/profile', async () => {
    return { principles: getOwnerPrinciples() };
  });

  app.put('/api/owner/profile', async (request, reply) => {
    const parsed = ownerProfileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }
    saveOwnerPrinciples(parsed.data.principles);
    return { principles: getOwnerPrinciples() };
  });
}
