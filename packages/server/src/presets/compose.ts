import type { MissionPreset, StageDefinition } from './feature-dev.js';

/**
 * What the task is about — decides WHICH specialists are involved.
 * 'fullstack' means a single task needs both server logic and UI (a calendar
 * site, a dashboard), which used to force the operator to file two tasks.
 */
export type TaskKind = 'ui' | 'backend' | 'fullstack' | 'build';

/**
 * How big the job is — decides HOW MANY stages run. This is the token dial:
 * a one-line fix that goes through PM → engineer → QA → tech lead costs ~4x
 * what the same fix costs in plain Claude Code, which defeats the point of a
 * quota-saving runner. Small work gets one engineer and nothing else.
 */
export type TaskSize = 'small' | 'medium' | 'large';

export interface TaskPlan {
  kind: TaskKind;
  size: TaskSize;
  preset: MissionPreset;
  /** Human-readable reason, surfaced in the UI so the choice isn't a black box. */
  reason: string;
}

const UI_HINT =
  /\bui\b|\bux\b|화면|디자인|레이아웃|버튼|색상|스타일|css|tailwind|컴포넌트|페이지|반응형|모달|폼\b|애니메이션|다크\s?모드|component|layout|styling|responsive/i;
/**
 * Split by strength on purpose. "로그인 화면 레이아웃을 반응형으로" is a pure UI
 * job, but the word 로그인 alone used to drag it into a fullstack pipeline and
 * hand it to a backend engineer. Only an unmistakable server signal — or two
 * weak ones — counts as "this needs backend work too".
 */
const BACKEND_STRONG =
  /\bapi\b|서버|백엔드|\bdb\b|데이터베이스|스키마|쿼리|엔드포인트|마이그레이션|backend|server|endpoint|database|sql/i;
const BACKEND_WEAK = /인증|로그인|회원가입|라우트|모델|캐시|큐\b|세션|토큰|auth|login|session/gi;
const BUILD_HINT =
  /빌드|번들|의존성|패키지|설정 파일|tsconfig|eslint|prettier|ci\b|배포 설정|스크립트 오류|install|dependency|build (error|fail)|lint|webpack|vite 설정/i;
/**
 * The 'build' preset is for FIXING build/config/tooling, not for building
 * software. A real task — "memory-keeper 플러그인을 만들어줘" — was misrouted
 * to devops (no QA, wrong persona) because it mentioned "패키지/의존성".
 * So build only wins when a repair signal is present too; a creation verb
 * ("만들어/구현/추가") means it's real development, not a tooling fix.
 */
const REPAIR_HINT =
  /고쳐|고치|수리|실패|에러|안\s?(돼|됨|나와|열려)|깨졌|충돌|문제(야|가|다|없)|error|fail|broken|fix|issue|conflict/i;
const CREATE_HINT =
  /만들|구현|추가|작성|생성|플러그인|플러그 ?인|plugin|implement|create|add|build a/i;

function isBuildTask(prompt: string): boolean {
  if (!BUILD_HINT.test(prompt)) return false;
  if (CREATE_HINT.test(prompt)) return false; // creating something → real dev, not a fix
  return REPAIR_HINT.test(prompt); // a build keyword alone isn't enough — need a repair signal
}
const APP_HINT =
  /사이트|웹\s?사이트|웹\s?앱|앱을 만들|서비스|플랫폼|대시보드|website|web app|dashboard|full[- ]?stack/i;

/**
 * Work that earns a security review (M16).
 *
 * Everything here is a place where getting it wrong hands someone else's data
 * or someone else's machine to an attacker: anything handling credentials,
 * money, personal data, uploads, or untrusted input that reaches a shell, a
 * query, or the filesystem. A 큰 작업 also qualifies regardless of wording —
 * at that size the surface is wide enough that nobody can eyeball it.
 */
const SECURITY_HINT =
  /로그인|회원가입|인증|권한|비밀번호|비번|암호화|토큰|세션|쿠키|결제|카드|구매|주문|개인정보|주민|계정|관리자|어드민|업로드|다운로드|파일\s?저장|외부\s?api|웹훅|크롤|스크래핑|공개|배포|보안|취약|해킹|auth|login|signup|password|credential|token|session|cookie|payment|checkout|billing|personal data|admin|upload|oauth|jwt|encrypt|webhook|public|deploy|security|vulnerab/i;

/**
 * Whether this task's pipeline should include the security engineer.
 *
 * Small tasks are included when the wording earns it, which looks like it
 * breaks the "small = one specialist" rule but doesn't cost what it appears
 * to: a review stage whose diff comes in under SMALL_DIFF_AUTO_APPROVE_LINES
 * is skipped without opening a session at all (see pipeline.ts). So "로그인
 * 버튼 색만 바꿔줘" pays nothing, while "로그인 기능 추가해줘" — short to type,
 * but exactly the code nobody should ship unreviewed — gets a real look.
 */
export function needsSecurityReview(prompt: string, size: TaskSize): boolean {
  return size === 'large' || SECURITY_HINT.test(prompt);
}

/** Work that is genuinely architecture-sized regardless of how briefly it's phrased. */
const LARGE_HINT =
  /리팩터|리팩토링|아키텍처|재설계|전면|전체 구조|마이그레이션|대규모|처음부터|새로 만들|구축|refactor|architect|redesign|migration|from scratch|rewrite|build a/i;
/** Unmistakably tiny edits — never worth a four-person pipeline. */
const SMALL_HINT =
  /오타|typo|색만|이름만|문구|텍스트만|주석|한 줄|살짝|간단히|바꿔만|rename|tweak|small fix/i;

/** Classifies what kind of work the prompt describes. */
export function classifyKind(prompt: string): TaskKind {
  if (isBuildTask(prompt) && !APP_HINT.test(prompt)) return 'build';

  // "캘린더 웹사이트를 만들어줘" names neither layer explicitly but obviously
  // needs both — an app-shaped ask is fullstack regardless of keywords.
  if (APP_HINT.test(prompt)) return 'fullstack';

  const ui = UI_HINT.test(prompt);
  const weakHits = prompt.match(BACKEND_WEAK)?.length ?? 0;
  const backend = BACKEND_STRONG.test(prompt) || weakHits >= 2;

  if (ui && backend) return 'fullstack';
  if (ui) return 'ui';
  if (backend || weakHits > 0) return 'backend';
  return 'backend';
}

/** Deliverables that are inherently multi-file, so never a one-engineer job. */
const MULTIFILE_DELIVERABLE = /플러그인|plugin|익스텐션|extension|라이브러리|library|\bcli\b|패키지를 만들|npm 패키지/i;

/** Estimates how much work the prompt implies. */
export function classifySize(prompt: string): TaskSize {
  if (SMALL_HINT.test(prompt) && prompt.length < 160) return 'small';
  // A plugin/library/CLI means manifest + code + commands + tests even when
  // phrased in one line — it must get the full team, not a lone engineer.
  if (
    LARGE_HINT.test(prompt) ||
    APP_HINT.test(prompt) ||
    MULTIFILE_DELIVERABLE.test(prompt) ||
    prompt.length > 600
  ) {
    return 'large';
  }
  if (prompt.length < 120) return 'small';
  return 'medium';
}

/* ----------------------------- stage builders ---------------------------- */

const pm = (turns = 16): StageDefinition => ({
  stage: 'pm',
  consumes: [],
  produces: 'plan',
  permissionMode: 'plan',
  maxTurns: turns,
});

const designer = (): StageDefinition => ({
  stage: 'designer',
  consumes: ['plan'],
  produces: 'design',
  permissionMode: 'plan',
  maxTurns: 14,
});

const backend = (consumes: StageDefinition['consumes'], turns: number): StageDefinition => ({
  stage: 'backend',
  consumes,
  produces: 'diff',
  permissionMode: 'acceptEdits',
  maxTurns: turns,
});

const frontend = (consumes: StageDefinition['consumes'], turns: number): StageDefinition => ({
  stage: 'frontend',
  consumes,
  // A distinct type so a fullstack run can carry BOTH a backend and a
  // frontend code artifact; keying both as 'diff' would make the resume path
  // treat the second one as already done.
  produces: 'ui-diff',
  permissionMode: 'acceptEdits',
  maxTurns: turns,
});

const devops = (consumes: StageDefinition['consumes'], turns: number): StageDefinition => ({
  stage: 'devops',
  consumes,
  produces: 'diff',
  permissionMode: 'acceptEdits',
  maxTurns: turns,
});

const qa = (consumes: StageDefinition['consumes']): StageDefinition => ({
  stage: 'qa',
  consumes,
  produces: 'test-result',
  permissionMode: 'acceptEdits',
  maxTurns: 26,
});

/**
 * Direction check, large tasks only. Correctness is already covered by QA and
 * the tech lead; this asks the question none of them do — "is this what the
 * owner actually wanted?" — and files improvement items. Kept off small and
 * medium work because a verdict session on a two-file change costs more than
 * the change did, which would violate the owner's own first principle.
 */
const ceo = (consumes: StageDefinition['consumes']): StageDefinition => ({
  stage: 'ceo',
  consumes,
  produces: 'direction',
  permissionMode: 'plan',
  maxTurns: 14,
});

const techlead = (consumes: StageDefinition['consumes']): StageDefinition => ({
  stage: 'techlead',
  consumes,
  produces: 'review',
  permissionMode: 'plan',
  maxTurns: 20,
});

/**
 * Security review (M16). Read-only, and runs BEFORE the tech lead so its
 * findings become part of the final verdict rather than a separate opinion
 * nobody reconciles.
 *
 * Deliberately not on every run: a security session on "버튼 색 바꿔줘" costs
 * more than the change and would break the token thrift this whole planner
 * exists for. See SECURITY_HINT for what earns one.
 */
const security = (consumes: StageDefinition['consumes']): StageDefinition => ({
  stage: 'security',
  consumes,
  produces: 'security-review',
  permissionMode: 'plan',
  maxTurns: 16,
});

/**
 * Builds the cheapest pipeline that still fits the job.
 *
 * The savings ladder, measured against a real 4-stage run that spent ~42k
 * output tokens on a task plain Claude Code would do in ~12k:
 *
 * - small  → one engineer, nothing else. Same shape as using Claude Code
 *   directly, minus the human sitting there.
 * - medium → engineer + tech lead. Review is the cheapest quality stage and
 *   the one that actually caught a bug in the real run.
 * - large  → the full team, because that is where spec + tests earn back
 *   their cost.
 */
export function composePipeline(
  kind: TaskKind,
  size: TaskSize,
  withSecurity = false,
): MissionPreset {
  const stages: StageDefinition[] = [];
  /** Adds the security stage (if earned) and hands its findings to the lead. */
  const reviewChain = (code: StageDefinition['consumes'], leadExtra: StageDefinition['consumes']) => {
    if (withSecurity) {
      stages.push(security(code));
      stages.push(techlead([...code, ...leadExtra, 'security-review']));
    } else {
      stages.push(techlead([...code, ...leadExtra]));
    }
  };

  if (kind === 'build') {
    // Build fixes prove themselves by the command exiting 0 — devops runs it,
    // tech lead re-runs it. A QA session on top would be paying twice.
    if (size !== 'small') stages.push(pm(12));
    stages.push(devops(size === 'small' ? [] : ['plan'], 30));
    if (size !== 'small') reviewChain(['diff'], []);
    return { name: `auto-build-${size}`, stages };
  }

  if (size === 'small') {
    // One specialist, straight to work. No spec, no tests, no review — this
    // is the shape that has to beat plain Claude Code on tokens.
    // 'fullstack' lands here too when the ask is tiny; a small job doesn't
    // warrant two engineers, so it goes to whichever layer it leans toward.
    const ui = kind === 'ui';
    const stages: StageDefinition[] = [ui ? frontend([], 24) : backend([], 24)];
    // The one exception to "no review on small work": security-sensitive
    // wording. A tiny diff still skips the session for free, so this only
    // actually costs anything when the change is real.
    if (withSecurity) stages.push(security([ui ? 'ui-diff' : 'diff']));
    return { name: ui ? 'auto-ui-small' : 'auto-backend-small', stages };
  }

  const large = size === 'large';
  if (large) stages.push(pm(18));
  else stages.push(pm(12));

  if (kind === 'fullstack') {
    if (large) stages.push(designer());
    stages.push(backend(['plan'], large ? 34 : 26));
    stages.push(frontend(large ? ['plan', 'design'] : ['plan'], large ? 34 : 26));
    if (large) stages.push(qa(['plan', 'diff', 'ui-diff']));
    reviewChain(['diff', 'ui-diff'], large ? ['test-result'] : []);
    if (large) stages.push(ceo(['plan', 'review']));
    return { name: `auto-fullstack-${size}`, stages };
  }

  if (kind === 'ui') {
    if (large) stages.push(designer());
    stages.push(frontend(large ? ['plan', 'design'] : ['plan'], large ? 34 : 26));
    if (large) stages.push(qa(['plan', 'ui-diff']));
    reviewChain(['ui-diff'], large ? ['test-result'] : []);
    if (large) stages.push(ceo(['plan', 'review']));
    return { name: `auto-ui-${size}`, stages };
  }

  stages.push(backend(['plan'], large ? 34 : 26));
  if (large) stages.push(qa(['plan', 'diff']));
  reviewChain(['diff'], large ? ['test-result'] : []);
  if (large) stages.push(ceo(['plan', 'review']));
  return { name: `auto-backend-${size}`, stages };
}

const KIND_KO: Record<TaskKind, string> = {
  ui: 'UI 작업',
  backend: '기능 개발',
  fullstack: '풀스택 (백엔드+UI)',
  build: '빌드/설정',
};
const SIZE_KO: Record<TaskSize, string> = {
  small: 'small',
  medium: '보통',
  large: '큰 작업',
};

/**
 * Classifies a task and builds its pipeline in one call.
 *
 * `planFirst` (M55-④): the owner asked to read a plan before any code is
 * written, so a job that would otherwise go straight to one engineer is sized
 * up to 'medium' — the smallest shape with a planner. Without this the plan
 * gate has no plan stage to stop after and the option silently does nothing.
 */
export function planTask(prompt: string, opts: { planFirst?: boolean } = {}): TaskPlan {
  const kind = classifyKind(prompt);
  const classified = classifySize(prompt);
  const size: TaskSize = opts.planFirst && classified === 'small' ? 'medium' : classified;
  const preset = composePipeline(kind, size, needsSecurityReview(prompt, size));
  const who = preset.stages.map((s) => s.stage).join(' → ');
  const sizeLabel = size === 'small' ? '작은 작업' : SIZE_KO[size];
  return { kind, size, preset, reason: `${KIND_KO[kind]} · ${sizeLabel} → ${who}` };
}
