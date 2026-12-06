import {
  DEFAULT_TASK_ENGINE,
  type PrecheckWarning,
  type TaskEngine,
  type TaskPrecheck,
  type TaskPrecheckRequest,
} from '@aiteam/shared';
import { guardBashCommand } from '../engine/claude-agent.js';
import { githubEnabled } from '../git/github.js';
import { planForTask } from './compose.js';
import { resolvePreset } from './index.js';
import { stripCodeRefs } from './signals.js';

/**
 * M59 제출 순간 점검: what the team cannot do, checked by plain rules the
 * moment a task is handed over — no model call, it runs on every pause in
 * typing. A real follow-up asked to "커밋 푸시해줘" and spent its whole run
 * on work whose last step was refused from the start; saying so up front lets
 * the owner reword it, do that part by hand, or hand it over anyway.
 *
 * Warnings only. Nothing here stops a task — the owner (or, for a schedule,
 * the record on the task) has the last word.
 */

/**
 * Asking for it to be done: the word is followed by a verb (해, 하고, 올려…),
 * maybe through a particle (를, 도, 까지), or ends the sentence. That is what
 * tells "커밋 푸시해줘" apart from "hooks의 git push에 -u 추가해" — the second
 * one is code to edit, which the team can do.
 */
const DO_IT = String.raw`\s*(?:(?:를|을|도|까지|만|좀)\s*)*(?:해|하고|하면|하기|할|올려|it\b|to\b|[.!]|$)`;

/** "커밋 푸시해줘", "git push 해줘", "깃허브에 올려줘" — not push notifications, a push button or `array.push()`. */
const PUSH = new RegExp(
  String.raw`(?:\bgit\s+push\b|(?<![\w.-])(?:푸시|push)(?![\w-]))(?!\s*(?:알림|알람|notification|메시지|message|서버|구독|토큰|버튼|이벤트|방식|api|기능))${DO_IT}` +
    String.raw`|깃\s?허브에\s*(?:올려|반영)|github에\s*(?:올려|반영)|원격(?:\s*저장소)?에\s*(?:올려|반영)`,
  'im',
);

/** Deploying or releasing — not "배포 설정/스크립트 고쳐줘" (config files are ordinary work). */
const DEPLOY = new RegExp(
  String.raw`(?:배포|디플로이|릴리스|출시|(?<![\w-])(?:deploy|release)(?![\w-]))(?!\s*(?:설정|스크립트|파이프라인|환경|용|파일|방법|문서|가이드|노트|script|config|pipeline|notes?))${DO_IT}` +
    String.raw`|\bnpm\s+publish\b|(?:vercel|netlify|heroku|앱\s?스토어|플레이\s?스토어|app\s?store|play\s?store)(?:에|로|에다)?\s*(?:올려|배포|출시|deploy|publish)`,
  'im',
);

/** Secrets the team would have to read or fill in. `.env.example` is an ordinary file. */
const SECRET =
  /api\s*(?:키|key)|api[_-]key|액세스\s*토큰|access\s*token|시크릿|\bsecret\b|비밀\s*(?:키|값)|(?<![\w.])\.env(?!\.(?:example|sample|template))\b|client[_\s]?secret|private\s*key|개인\s*키|인증서|비밀번호를?\s*(?:넣|입력|알려|설정)/i;

/** Looking things up on the open web — sessions have no browser and no web search. */
const INTERNET =
  /(?:인터넷|웹|구글|네이버|온라인)(?:에서|으로|을|를)?\s*(?:검색|찾아|조사)|웹\s*서핑|(?:사이트|홈페이지)에?\s*(?:들어가|접속해|방문)|\b(?:search|google)\s+(?:the\s+)?(?:web|online)\b|look\s+(?:it\s+)?up\s+online/i;

/**
 * Command names that are never ordinary words, found in prose ("brew install
 * ffmpeg 해줘"). Lower case only — "SSH 키" or "Flutter 앱" talk ABOUT a tool;
 * "flutter test" is someone asking for it to be run. The allowlist itself
 * decides (guardBashCommand); this list only finds candidates to ask it about.
 */
const COMMAND_IN_PROSE =
  /(?<![\w./-])(?:sudo|brew|apt-get|curl|wget|ssh|scp|rsync|kubectl|helm|terraform|gcloud|pip3?|pipx|poetry|chmod|chown|launchctl|systemctl|crontab|osascript|pkill|killall|psql|redis-cli|mongosh|gh|bun|deno|dotnet|xcodebuild|flutter)(?![\w-])(?:[ \t]+[A-Za-z0-9_./:=@~+-]+)*/g;

/** `$ cmd` or `cmd` followed by a word asking for it to be run. */
const CODE_SPAN = /`([^`\n]+)`(?=\s*(?:을|를|만|도)?\s*(?:실행|돌려|입력|쳐|run\b|execute\b))|`\$\s+([^`\n]+)`/gi;
const COMMAND_HEAD = /^(?:[a-z][\w+-]*|\.\/[\w.-]+)$/;

const MAX_COMMAND_WARNINGS = 3;

export interface PrecheckOptions {
  /** The engine that will do it — the command allowlist is the Claude engine's (Codex runs in its own OS sandbox). */
  engine?: TaskEngine;
  /** The folder it will run in, so a path in a command can be checked against it. */
  workspacePath?: string;
}

/** Everything in `text` the team cannot do, in a fixed order. Empty when it can all be done. */
export function precheckRequest(text: string, opts: PrecheckOptions = {}): PrecheckWarning[] {
  // File and function names out ("push.ts" is not a push), but what is inside
  // backticks stays: "`git push` 해줘" is still asking for a push.
  const plain = stripCodeRefs(text.replace(/`/g, ' '));
  const warnings: PrecheckWarning[] = [];

  const push = PUSH.test(plain);
  if (push) {
    warnings.push({
      code: 'push',
      message: githubEnabled()
        ? '팀은 커밋까지만 하고 push(깃허브에 올리기)는 못 해요. 팀장 검토를 통과한 일만 aiteam이 PR로 올려 드려요.'
        : '팀은 커밋까지만 하고 push(깃허브에 올리기)는 못 해요. 끝난 뒤 직접 올려 주세요.',
    });
  }
  if (DEPLOY.test(plain)) {
    warnings.push({
      code: 'deploy',
      message: '배포·출시는 팀이 못 해요. 코드는 준비해 둘 테니, 배포는 끝난 뒤 직접 해 주세요.',
    });
  }
  if (SECRET.test(text)) {
    warnings.push({
      code: 'secret',
      message:
        'API 키나 .env 같은 비밀값은 팀이 읽거나 넣을 수 없어요. 키를 쓰는 코드는 만들 수 있지만, 진짜 키를 넣고 확인하는 건 직접 해 주세요.',
    });
  }
  if (INTERNET.test(plain)) {
    warnings.push({
      code: 'internet',
      message: '팀은 인터넷 검색이나 웹사이트 접속을 못 해요. 필요한 자료는 요청에 직접 붙여 주세요.',
    });
  }

  if ((opts.engine ?? DEFAULT_TASK_ENGINE) === 'claude') {
    const cwd = opts.workspacePath?.trim() || '/nonexistent-workspace';
    let count = 0;
    for (const command of commandCandidates(text)) {
      if (count >= MAX_COMMAND_WARNINGS) break;
      const message = commandWarning(cwd, command, push);
      if (!message) continue;
      warnings.push({ code: 'command', message });
      count++;
    }
  }
  return warnings;
}

/**
 * What the new-task card shows before anything is queued: the team (from the
 * same planForTask the scheduler runs) and the warnings. A preset picked by
 * name is used as it is — 혼자 빠르게 only reshapes 'auto'.
 */
export function previewTask(input: TaskPrecheckRequest): TaskPrecheck {
  const warnings = precheckRequest(input.prompt, { engine: input.engine, workspacePath: input.workspacePath });
  const presetName = input.preset?.trim() || 'auto';
  if (presetName === 'auto') {
    const plan = planForTask({ prompt: input.prompt, preset: 'auto', planFirst: input.planFirst, solo: input.solo });
    return {
      kind: plan.kind,
      size: plan.size,
      reason: plan.reason,
      stages: plan.preset.stages.map((s) => s.stage),
      warnings,
    };
  }
  const named = resolvePreset(presetName);
  return {
    kind: null,
    size: null,
    reason: named ? '직접 고른 팀 구성 그대로 해요.' : '고른 팀 구성을 찾을 수 없어요.',
    stages: named?.stages.map((s) => s.stage) ?? [],
    warnings,
  };
}

/**
 * A command named in prose and then called a block / call / line is code to
 * edit ("gh repo sync 블록을 지우고"), not something to run.
 */
const CODE_OBJECT_AFTER = /^\s*(?:블록|호출|부분|코드|구문|줄|행|라인|플래그|옵션|로직|함수|스크립트\s*안)/;

/** Commands the request asks to have run, each split at && ; | so every part is checked on its own. */
function commandCandidates(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(CODE_SPAN)) found.push((m[1] ?? m[2] ?? '').trim());
  for (const m of text.matchAll(COMMAND_IN_PROSE)) {
    if (CODE_OBJECT_AFTER.test(text.slice((m.index ?? 0) + m[0].length))) continue;
    found.push(m[0].trim());
  }
  const parts = found.flatMap((c) => c.split(/\s*(?:&&|\|\||;|\|)\s*/)).map((c) => c.trim());
  return [...new Set(parts.filter((c) => COMMAND_HEAD.test(c.split(/\s+/)[0] ?? '')))];
}

/** The owner-facing sentence for a command the allowlist refuses, or null when the team may run it. */
function commandWarning(cwd: string, command: string, pushAlreadySaid: boolean): string | null {
  const denied = guardBashCommand(cwd, command);
  if (!denied) return null;
  // Sequencing (&&, |, $VAR) is a form an agent works around by running the
  // parts one by one — not something the team cannot do.
  if (denied.startsWith('shell metacharacters')) return null;
  if (pushAlreadySaid && /git push/.test(denied)) return null;
  const head = command.split(/\s+/)[0];
  if (denied.includes('not on the unattended command allowlist')) {
    return `"${head}" 명령은 팀이 쓸 수 없어요 (허용된 명령이 아니에요). 그 부분은 끝난 뒤 직접 실행해 주세요: ${command}`;
  }
  if (denied.startsWith('path is outside the workspace')) {
    return `작업 폴더 밖을 건드리는 명령이라 팀이 실행할 수 없어요: ${command}`;
  }
  return `팀이 실행할 수 없게 막아 둔 명령이에요: ${command}`;
}
