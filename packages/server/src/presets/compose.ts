import type { MissionPreset, StageDefinition } from './feature-dev.js';
import { resolvePreset } from './index.js';
import { findCodeRefs, isPinpointRequest, layersOfFiles, stripCodeRefs } from './signals.js';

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
  /**
   * Why this team, in one plain sentence for the owner (M59) — surfaced in
   * the UI so the choice isn't a black box.
   */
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
  // Names are not the request (M59): a file called session-end.js or a
  // public/ folder says nothing about what the change does.
  return size === 'large' || SECURITY_HINT.test(stripCodeRefs(prompt));
}

/** Wording that changes the structure of what exists — one of the signals of a large job. */
const ARCHITECTURE_HINT =
  /리팩터|리팩토링|아키텍처|재설계|전면|전체 구조|마이그레이션|대규모|refactor|architect|redesign|migration|rewrite/i;
/**
 * Wording that makes something new from nothing. Counted with the app and
 * deliverable shapes as ONE signal (M60): "새로 만들어줘" and "사이트를 만들어줘"
 * say the same thing twice, not two things.
 */
const FROM_SCRATCH_HINT = /처음부터|새로 만들|구축|from scratch|build a\b/i;
/** Unmistakably tiny edits — never worth a four-person pipeline. */
const SMALL_HINT =
  /오타|typo|색만|이름만|문구|텍스트만|주석|한 줄|살짝|간단히|바꿔만|rename|tweak|small fix/i;
/**
 * A request that also adds behaviour is not a tiny edit, whatever wording it
 * uses (M62): "버튼 문구를 바꾸고 저장 기능을 넣어줘" was sized on "문구" alone
 * and went out with nobody reviewing it. Only an adding verb right after a
 * thing that does something counts — "주석 추가", "문구를 넣어" stay tiny.
 * Any "…창" (검색창, 댓글창, 입력창) is such a thing.
 */
const FEATURE_ADD = new RegExp(
  [
    String.raw`(?:기능|페이지|화면|버튼|탭|모달|팝업|폼|창|입력\s?칸|모드|필터|검색|정렬|저장|삭제|업로드|다운로드|로그인|회원가입|알림|연동|API|엔드포인트)(?:을|를|도|이|가)?\s*(?:(?:하나|한\s?개|새로|더|간단히|살짝|같이|함께)\s*)*(?:넣|추가|만들|만드|구현|붙여|붙이|달아)(?!\S{0,3}?\s*(?:지\s*[마말]|하지\s*[마말]|없이|말고))`,
    String.raw`(?:저장|삭제|검색|정렬|업로드|다운로드|공유|복사|편집|등록|전송|로그인|결제)(?:(?:할|될)\s*수\s*있(?:게|도록)|되게|되도록)`,
    String.raw`\b(?:add|implement)\s+(?:(?:a|an|the|new)\s+)?(?:[\w-]+\s+)?(?:feature|button|page|screen|endpoint|form|modal|functionality)\b`,
  ].join('|'),
  'i',
);
/** A short quoted label ("'저장 기능 추가'로 문구를 바꿔줘") is wording, not the request. */
const QUOTED_LABEL = /["'“‘「][^"'“”‘’「」\n]{1,40}["'”’」]/g;

/** Classifies what kind of work the prompt describes. */
export function classifyKind(prompt: string): TaskKind {
  if (isBuildTask(prompt) && !APP_HINT.test(stripCodeRefs(prompt))) return 'build';

  const plain = stripCodeRefs(prompt);
  const weakHits = plain.match(BACKEND_WEAK)?.length ?? 0;
  const backendWords = BACKEND_STRONG.test(plain) || weakHits >= 2;

  // Named files say which side of the app the work is on more reliably than
  // any keyword (M59): "Header.tsx 12행" is screen work even when the sentence
  // around it mentions the dashboard.
  const layers = layersOfFiles(findCodeRefs(prompt).files);
  if (layers) {
    const ui = layers.ui || UI_HINT.test(plain);
    const backend = layers.backend || backendWords;
    if (ui && backend) return 'fullstack';
    return ui ? 'ui' : 'backend';
  }

  // "캘린더 웹사이트를 만들어줘" names neither layer explicitly but obviously
  // needs both — an app-shaped ask is fullstack regardless of keywords.
  if (APP_HINT.test(plain)) return 'fullstack';

  const ui = UI_HINT.test(plain);
  if (ui && backendWords) return 'fullstack';
  if (ui) return 'ui';
  return 'backend';
}

/**
 * Deliverables that are inherently multi-file, so never a one-engineer job —
 * but only when the request MAKES one. Mentioning an existing plugin ("…플러그인
 * 연결해서 커밋해줘") is not building one; that wording alone used to send a
 * 78-character follow-up through the seven-stage pipeline (M59).
 */
const DELIVERABLE_NOUN = String.raw`(?:플러그인|플러그\s?인|익스텐션|확장\s?프로그램|라이브러리|\bcli\b|npm\s?패키지|패키지)`;
const MULTIFILE_DELIVERABLE = new RegExp(
  [
    String.raw`${DELIVERABLE_NOUN}(?:\s*(?:도구|툴|tool))?(?:\s|을|를|도|으로|로|하나|한\s?개|새로|새)*(?:만들|개발|구현|작성|생성|제작)`,
    String.raw`(?:새|새로운)\s*${DELIVERABLE_NOUN}`,
    String.raw`\b(?:create|build|make|write|implement|develop)\s+(?:(?:a|an|the|new|my|our|small|simple)\s+){0,3}(?:[\w-]+\s+)?(?:plugin|extension|library|cli|package)\b`,
  ].join('|'),
  'i',
);

/**
 * One independent reason to think a job is large (M60):
 * - 'architecture': it restructures what exists (refactor, redesign, migration)
 * - 'new-build': it makes a new multi-part thing — a site/app, a plugin or
 *   library, or "from scratch" wording (one signal, however it is said)
 * - 'long': the request itself runs long (lots of requirements)
 */
type LargeSignal = 'architecture' | 'new-build' | 'long';

/** How many independent signals it takes to bring in the whole team (M60). */
const LARGE_SIGNALS_NEEDED = 2;

function largeSignals(prompt: string, plain: string): LargeSignal[] {
  const signals: LargeSignal[] = [];
  if (ARCHITECTURE_HINT.test(plain)) signals.push('architecture');
  if (MULTIFILE_DELIVERABLE.test(plain) || APP_HINT.test(plain) || FROM_SCRATCH_HINT.test(plain)) {
    signals.push('new-build');
  }
  if (prompt.length > 600) signals.push('long');
  return signals;
}

/** Why a request got its size — turned into the owner-facing reason. */
type SizeWhy =
  | { kind: 'tiny' | 'pinpoint' | 'short' | 'medium' }
  | { kind: 'large'; signals: LargeSignal[] }
  | { kind: 'one-signal'; signal: LargeSignal };

/**
 * Sizes a request. 'large' brings in the planner, designer, QA, security, the
 * tech lead and the CEO, so it takes at least two independent signals (M60):
 * one word ("구축", "새로 만들", "build a") or one shape (a site, a plugin) used
 * to be enough, and 96–266 character requests went to the whole team — 6 runs
 * that were 96% of the ledger. One signal is still at least 'medium' (planner,
 * engineer, tech lead): a new plugin is never a lone engineer's job.
 */
function sizeOf(prompt: string): { size: TaskSize; why: SizeWhy } {
  // Keyword checks read the request with file/function names taken out (M59).
  const plain = stripCodeRefs(prompt);
  const tinyWording = SMALL_HINT.test(plain);
  const addsFeature = FEATURE_ADD.test(plain.replace(QUOTED_LABEL, ' '));
  if (tinyWording && !addsFeature && prompt.length < 160) return { size: 'small', why: { kind: 'tiny' } };
  const signals = largeSignals(prompt, plain);
  if (signals.length >= LARGE_SIGNALS_NEEDED) return { size: 'large', why: { kind: 'large', signals } };
  const [signal] = signals;
  // Restructuring, or making a plugin/library or anything "from scratch",
  // outweighs a named place: "X.ts 전체를 리팩터링" is not a one-line fix however
  // precisely it is pointed at. An app word alone does not ("대시보드의
  // Header.tsx 12행" is screen work in an existing app).
  const outweighsPinpoint =
    ARCHITECTURE_HINT.test(plain) || MULTIFILE_DELIVERABLE.test(plain) || FROM_SCRATCH_HINT.test(plain);
  if (signal && outweighsPinpoint) return { size: 'medium', why: { kind: 'one-signal', signal } };
  // The owner named the exact place (a file, a line, a function): one
  // engineer goes straight there, however long the description (M59).
  if (prompt.length <= 600 && isPinpointRequest(prompt)) return { size: 'small', why: { kind: 'pinpoint' } };
  if (signal) return { size: 'medium', why: { kind: 'one-signal', signal } };
  // A small-sounding edit that also adds a feature is planned and reviewed (M62).
  if (prompt.length < 120 && !(tinyWording && addsFeature)) return { size: 'small', why: { kind: 'short' } };
  return { size: 'medium', why: { kind: 'medium' } };
}

/** Estimates how much work the prompt implies. */
export function classifySize(prompt: string): TaskSize {
  return sizeOf(prompt).size;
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
 *
 * Always the last stage: after the final review, and — when the review asks
 * for changes — after the rework and second review too (rework.ts moves it, M60).
 */
const ceo =(consumes: StageDefinition['consumes']): StageDefinition => ({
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
    // With a planner in the team, the lead checks the work against its
    // acceptance criteria, not against the one-line request (M62).
    const spec: StageDefinition['consumes'] = stages.some((s) => s.produces === 'plan') ? ['plan'] : [];
    if (withSecurity) {
      stages.push(security(code));
      stages.push(techlead([...spec, ...code, ...leadExtra, 'security-review']));
    } else {
      stages.push(techlead([...spec, ...code, ...leadExtra]));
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

/**
 * 혼자 빠르게 (M59): the owner's own call that this job needs one engineer and
 * nothing else — no planner, tests, review or security pass. With 계획 먼저
 * on as well, the planner stays (the plan gate needs a plan to stop after)
 * and still nothing comes after the engineer.
 */
export function composeSolo(kind: TaskKind, size: TaskSize, planFirst = false): MissionPreset {
  const consumes: StageDefinition['consumes'] = planFirst ? ['plan'] : [];
  // Room to work in proportion to the job: the owner may well pick this for
  // something the sizer calls medium or large.
  const turns = size === 'small' ? 24 : size === 'medium' ? 30 : 34;
  const engineer =
    kind === 'build' ? devops(consumes, 30) : kind === 'ui' ? frontend(consumes, turns) : backend(consumes, turns);
  const lane = kind === 'build' ? 'build' : kind === 'ui' ? 'ui' : 'backend';
  return {
    name: `auto-${lane}-solo${planFirst ? '-plan' : ''}`,
    stages: planFirst ? [pm(12), engineer] : [engineer],
  };
}

const SIZE_REASON = {
  tiny: '오타·문구처럼 아주 작은 손질이라 한 명이 바로 해요.',
  short: '짧고 간단한 일이라 한 명이 바로 해요.',
  pinpoint: '고칠 곳(파일·줄·함수)을 콕 집어 주셔서 한 명이 바로 해요.',
  medium: '보통 크기의 일이라 계획, 만들기, 검토 순서로 해요.',
} as const;

/** Each large-job signal in the owner's words. */
const SIGNAL_WORDS: Record<LargeSignal, string> = {
  architecture: '구조를 크게 바꾸는 일',
  'new-build': '사이트·앱·플러그인처럼 새로 만드는 일',
  long: '요청이 길고 할 일이 많은 일',
};

function sizeReason(why: SizeWhy): string {
  switch (why.kind) {
    case 'large':
      return `${why.signals.map((s) => SIGNAL_WORDS[s]).join('이고, ')}이라 팀 전체가 붙어요.`;
    case 'one-signal':
      return `${SIGNAL_WORDS[why.signal]}이지만 큰 일의 신호가 하나뿐이라 계획, 만들기, 검토 순서로 해요.`;
    default:
      return SIZE_REASON[why.kind];
  }
}

export interface PlanOptions {
  /** M55-④ 계획 먼저: stop after the plan for the owner's OK. */
  planFirst?: boolean;
  /** M59 혼자 빠르게: one engineer only (plus the planner when planFirst is on). */
  solo?: boolean;
  /**
   * M59: the text judged is only the owner's new words of a longer prompt (a
   * follow-up carries the earlier request, files and review) — said in the
   * reason so the owner knows the earlier context did not count.
   */
  followUp?: boolean;
}

/** What 혼자 빠르게 does, in the owner's words — also shown next to the switch. */
export const SOLO_REASON = '혼자 빠르게를 켜서 한 명만 일해요. 기획·테스트·검토는 건너뛰어요.';
export const SOLO_WITH_PLAN_REASON =
  '혼자 빠르게와 계획 먼저 확인을 같이 켜서, 기획자가 계획을 보여드리고 괜찮다고 하시면 한 명이 바로 만들어요. 테스트·검토는 건너뛰어요.';

/**
 * Classifies a request and builds its pipeline in one call.
 *
 * `request` is what the owner asked for in their own words — for a follow-up,
 * the new request alone, never the context prepended to it (M59): a
 * 78-character "…커밋해줘" used to be judged on its long preamble and got the
 * whole team.
 *
 * `planFirst` (M55-④): the owner asked to read a plan before any code is
 * written, so a job that would otherwise go straight to one engineer is sized
 * up to 'medium' — the smallest shape with a planner. Without this the plan
 * gate has no plan stage to stop after and the option silently does nothing.
 */
export function planTask(request: string, opts: PlanOptions = {}): TaskPlan {
  const kind = classifyKind(request);
  const { size: classified, why } = sizeOf(request);
  const lead = opts.followUp ? '이어서 하는 일이라 새로 적은 요청만 보고 정했어요. ' : '';

  if (opts.solo) {
    const preset = composeSolo(kind, classified, opts.planFirst === true);
    return { kind, size: classified, preset, reason: lead + (opts.planFirst ? SOLO_WITH_PLAN_REASON : SOLO_REASON) };
  }

  const bumped = opts.planFirst === true && classified === 'small';
  const size: TaskSize = bumped ? 'medium' : classified;
  const withSecurity = needsSecurityReview(request, size);
  const preset = composePipeline(kind, size, withSecurity);
  const main = bumped
    ? '계획 먼저 확인을 켜서 기획자가 먼저 계획을 세우고, 만든 뒤 팀장이 검토해요.'
    : kind === 'build' && size === 'small'
      ? '빌드·설정을 고치는 작은 일이라 환경 담당이 바로 해요.'
      : sizeReason(why);
  const securityNote = withSecurity && size !== 'large' ? ' 로그인·결제처럼 조심할 내용이 있어 보안 점검도 붙여요.' : '';
  return { kind, size, preset, reason: lead + main + securityNote };
}

/** What the planner needs to know about a task. */
export interface PlannableTask {
  prompt: string;
  /** The owner's own words when `prompt` carries more (a follow-up's context). */
  request?: string | null;
  preset: string;
  planFirst?: boolean;
  solo?: boolean;
}

/**
 * The plan for an 'auto' task — THE one place a task's team is decided (M59).
 * The scheduler, the stage list on screen and the composer's preview all come
 * through here, so what the owner is shown is what actually runs.
 */
export function planForTask(task: PlannableTask): TaskPlan {
  const own = task.request?.trim();
  return planTask(own || task.prompt, {
    planFirst: task.planFirst === true,
    solo: task.solo === true,
    followUp: Boolean(own),
  });
}

/**
 * The pipeline a task runs: composed for 'auto', looked up for a named preset
 * (which the owner picked on purpose, so 혼자 빠르게 does not change it).
 * Undefined when a named preset no longer exists.
 */
export function presetForTask(task: PlannableTask): MissionPreset | undefined {
  return task.preset === 'auto' ? planForTask(task).preset : resolvePreset(task.preset);
}
