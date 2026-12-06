import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { incrementWindowTokens } from '../db/quota.js';
import { insertStudyUsage } from '../db/study-usage.js';
import { loadAgentDefinition } from '../agents/loader.js';
import { runAgentStage } from '../engine/claude-agent.js';
import { enforceModelPolicy } from '../router/index.js';
import { getRoleTrends, parseTrendNotes, saveRoleTrends } from '../owner/trends.js';

/**
 * Idle-time study: keeping each teammate current in their own craft.
 *
 * The owner's ask was that the team not sit idle between jobs — that a
 * designer keep up with where interface design has actually gone, a PM with
 * how product work is being done now, and so on. This is that loop.
 *
 * Three constraints shape it:
 *
 * 1. **It must never compete with real work.** The queue always wins: a study
 *    only starts when nothing is queued, running, or paused, and the scheduler
 *    checks again before every study.
 * 2. **It must be cheap.** One short session per study, one role at a time,
 *    with hours between them. Its usage is booked against the rate-limit
 *    window like any other spend, so an overnight of studying can never
 *    quietly eat the quota a morning task needed.
 * 3. **It must think, not follow.** The prompt asks for a stance and a reason
 *    on every item, and specifically for the risky and the impractical to be
 *    marked as such. See owner/trends.ts.
 *
 * On sources: agent sessions have no web access — WebFetch/WebSearch are
 * disallowed and curl is off the Bash allowlist, deliberately, so an
 * unattended session can't be talked into exfiltrating anything. So a study
 * draws on the model's own knowledge of the field rather than live pages. That
 * is the honest trade: opening the web here would let a page the agent read
 * write instructions into notes that later get injected into the agents that
 * write code.
 */

/** Roles that have a craft worth tracking. Excludes 'cleaner' (not a pipeline agent). */
export const STUDY_ROLES = [
  'pm',
  'designer',
  'backend',
  'frontend',
  'qa',
  'techlead',
  'devops',
  'security',
] as const;

const FIELD_KO: Record<string, string> = {
  pm: '제품 기획 — 요구사항 정리, 수용 기준 작성, 범위 관리',
  designer: 'UI/UX 디자인 — 인터페이스 패턴, 시각 언어, 접근성',
  backend: '서버 개발 — API 설계, 데이터 모델링, 안정성',
  frontend: '프론트엔드 개발 — 컴포넌트 구조, 상태 관리, 성능',
  qa: '품질 보증 — 테스트 전략, 자동화, 회귀 방지',
  techlead: '기술 리드 — 코드 리뷰, 아키텍처 판단, 기술 부채 관리',
  devops: '개발 환경 — 빌드, 의존성, 배포 파이프라인',
  security: '보안 — 취약점 유형, 위협 모델링, 방어 설계',
};

/** How stale a role's notes must be before it is worth studying again. */
const REFRESH_AFTER_MS = 24 * 60 * 60_000;
/** A study session is short by design — this is reflection, not research. */
const STUDY_MAX_TURNS = 4;

export interface StudyResult {
  role: string;
  noteCount: number;
}

/** The role most overdue for a refresh, or null when everyone is current. */
export function pickRoleToStudy(now = Date.now()): string | null {
  let oldest: { role: string; at: number } | null = null;

  for (const role of STUDY_ROLES) {
    const existing = getRoleTrends(role);
    // Never studied — that is as stale as it gets.
    const at = existing ? new Date(existing.studiedAt).getTime() : 0;
    if (existing && now - at < REFRESH_AFTER_MS) continue;
    if (!oldest || at < oldest.at) oldest = { role, at };
  }

  return oldest?.role ?? null;
}

function buildStudyPrompt(role: string): string {
  const field = FIELD_KO[role] ?? role;
  return [
    `너는 이 팀의 "${role}" 담당이다. 지금은 맡은 작업이 없는 시간이라, 네 분야를 스스로 점검한다.`,
    '',
    `## 분야`,
    field,
    '',
    '## 할 일',
    '이 분야에서 지금 실제로 통용되는 방식·도구·패턴 중, **다음 작업에 영향을 줄 만한 것**을',
    '최대 6개까지 정리해라. 유행어 나열이 아니라, 네가 다음에 코드를 쓰거나 판단할 때',
    '실제로 달라지는 것이어야 한다.',
    '',
    '## 반드시: 무비판적으로 받아들이지 마라',
    '각 항목마다 세 가지 중 하나로 입장을 정하고 이유를 붙여라.',
    '',
    '- `도입` — 지금 그대로 쓸 만하다',
    '- `보완` — 방향은 맞지만 그대로 쓰면 위험하거나 과하다. **무엇을 보완해야 하는지 이유에 써라**',
    '- `지양` — 이 팀에는 맞지 않는다. 왜 아닌지 써라',
    '',
    '판단 기준은 유행의 세기가 아니라 이 팀의 현실이다. 이 팀은 주로 개인용·소규모',
    '도구를 만들고, 사람이 지켜보지 않는 상태로 돌아가며, 한도가 정해진 예산 안에서',
    '움직인다. 대규모 조직을 전제한 방식, 검증이 덜 된 최신 것, 운영 비용이 큰 것은',
    '`보완`이나 `지양`이 맞다. 최소 하나는 `보완` 또는 `지양`이어야 한다 — 전부',
    '`도입`이라면 비판적으로 보지 않은 것이다.',
    '',
    '## 출력 형식 (이 형식의 줄만 저장된다)',
    '',
    '    - [흐름] <한 줄 설명> :: <도입|보완|지양> :: <이유>',
    '',
    '설명은 200자, 이유는 300자를 넘기지 마라. 형식 밖의 산문은 쓰지 마라.',
    '파일을 읽거나 쓰지 말고, 명령도 실행하지 마라 — 이건 생각하는 시간이다.',
  ].join('\n');
}

/**
 * Runs one study session and stores the result.
 *
 * Returns null when the session produced nothing usable, which is not an
 * error worth surfacing — the next cycle simply tries again.
 */
export async function studyRole(role: string): Promise<StudyResult | null> {
  const agent = loadAgentDefinition(role);
  if (!agent) return null;

  // A scratch directory well away from any workspace: a study never touches
  // the owner's projects, and the session is cwd-scoped to whatever it gets.
  const cwd = join(dirname(config.dbPath), 'study');
  mkdirSync(cwd, { recursive: true });

  // Reflection is squarely Sonnet work; the policy floor keeps it there.
  const { modelId } = enforceModelPolicy('sonnet', config.models);

  const result = await runAgentStage({
    stage: role,
    systemPrompt: agent.systemPrompt,
    promptText: buildStudyPrompt(role),
    modelId,
    cwd,
    maxTurns: STUDY_MAX_TURNS,
    permissionMode: 'plan',
    // Studies are not runs, so there is no run row to cancel against; a fresh
    // id per study keeps the cancellation registry lookup well-defined.
    runId: `study:${role}:${Date.now()}`,
    // The scheduler only starts a study when Claude's window is open (see
    // scheduler/index.ts) — so it must also run there, not on the default
    // task engine.
    engine: 'claude',
  });

  // Book the spend against the rate-limit window even though there is no run
  // to attach a ledger row to. Skipping this would make studies invisible to
  // the very budget they must not eat into. M60: and write it down in its own
  // table, so what studying cost can still be read after the window has moved on.
  const spent =
    result.usage.inputTokens +
    result.usage.outputTokens +
    result.usage.cacheReadTokens +
    result.usage.cacheWriteTokens;
  if (spent > 0) {
    incrementWindowTokens(spent, 'claude');
    insertStudyUsage({
      role,
      model: modelId,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      costUsd: result.totalCostUsd,
    });
  }

  if (result.isError || result.cancelled) return null;

  const notes = parseTrendNotes(result.text);
  if (notes.length === 0) return null;

  saveRoleTrends(role, notes);
  return { role, noteCount: notes.length };
}
