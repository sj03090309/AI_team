import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { QUESTION_ANSWER_MAX_CHARS } from '@aiteam/shared';
import { listQuestionsByRun } from '../../db/questions.js';
import { getRun } from '../../db/runs.js';
import { answerQuestion, listOpenQuestions } from '../../engine/ask-owner.js';

const answerBodySchema = z.object({ answer: z.string().trim().min(1).max(QUESTION_ANSWER_MAX_CHARS) });

/**
 * M59 질문 카드: what the team asked the owner, and the owner's answer.
 * Same global loopback/origin guards as every other route.
 */
export function registerQuestionRoutes(app: FastifyInstance): void {
  /** Questions a teammate is waiting on right now, oldest first. */
  app.get('/api/questions', async () => ({ questions: listOpenQuestions() }));

  /** Everything this run asked — answered, gone on with the default (가정), or withdrawn. */
  app.get('/api/runs/:id/questions', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!getRun(id)) return reply.code(404).send({ error: `Run "${id}" not found` });
    return { questions: listQuestionsByRun(id) };
  });

  /**
   * The owner's answer. Only a question a teammate still waits on takes one —
   * once the wait ran out the teammate already went on with its default.
   */
  app.post('/api/questions/:id/answer', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = answerBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: `답은 1자 이상 ${QUESTION_ANSWER_MAX_CHARS}자 이하로 적어주세요` });
    }
    const result = answerQuestion(id, parsed.data.answer);
    if (result.ok) return { question: result.question };
    if (result.reason === 'unknown') return reply.code(404).send({ error: '그 질문을 찾지 못했어요' });
    const { question } = result;
    const error =
      question.status === 'assumed'
        ? `답을 기다리는 시간이 지나서 팀이 「${question.answer ?? question.defaultAnswer}」(으)로 진행했어요`
        : question.status === 'answered'
          ? '이미 답한 질문이에요'
          : '팀이 이 질문을 거뒀어요 — 단계가 끝났거나 멈췄어요';
    return reply.code(409).send({ error, question });
  });
}
