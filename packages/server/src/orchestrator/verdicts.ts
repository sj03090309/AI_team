/**
 * M62: reading the verdict out of what an agent wrote.
 *
 * "Is this approved?" used to mean "are 반려/조건부 승인 absent from the first
 * 600 characters". A lead who narrated for a while before the verdict was read
 * as approving, and so was one who wrote no verdict at all. The verdict is now
 * read from its own line, wherever it is, and no verdict is not an approval.
 *
 * Pure functions — no model call, no I/O.
 */

export type ReviewVerdict = 'approved' | 'needs-changes' | 'unknown';
export type QaVerdict = 'passed' | 'failed' | 'unknown';

/** A deciding line: what it says, and the line as it was written. */
interface Found<T> {
  value: T;
  line: string;
}

/** A line with its markdown taken off, so "### **반려** — …" reads "반려 — …". */
function plainLine(line: string): string {
  const text = line.replace(/\*\*|`|\p{Extended_Pictographic}|️/gu, '').replace(/^[\s#>*_+\-–—•]+/, '');
  // By hand: a `[\s*_]+$` regex re-scans a long run from every position in it.
  let end = text.length;
  while (end > 0 && /[\s*_]/.test(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

/**
 * The lines an agent said in its own words: not inside a code block and not a
 * quoted (`>`) line. A verdict shown from a file or a document is not theirs.
 */
function ownLines(text: string): string[] {
  const own: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const t = line.trim();
      if (t.startsWith(fence) && [...t].every((c) => c === t[0])) fence = null;
      continue;
    }
    const open = /^\s*(`{3,}|~{3,})[^`]*$/.exec(line);
    if (open) fence = open[1];
    else if (!/^\s*>/.test(line)) own.push(line);
  }
  return own;
}

/** The first non-blank line, when the agent itself said it — where the personas put the verdict. */
function firstOwnLine(text: string): string | undefined {
  return ownLines(text.split(/\r?\n/).find((l) => l.trim() !== '') ?? '')[0];
}

/** The lines `read` understands, in the order they were written. */
function matches<T>(lines: readonly string[], read: (plain: string) => T | null): Found<T>[] {
  const found: Found<T>[] = [];
  for (const line of lines) {
    const value = read(plainLine(line));
    if (value !== null) found.push({ value, line: line.trim() });
  }
  return found;
}

/* ------------------------------ tech-lead review ------------------------------ */

/** Refusals that are a whole sentence by themselves, however they end. */
const REFUSAL = String.raw`승인(?:하지\s*(?:않|못|마)|할\s*수\s*없|\s*(?:안|못)\s*(?:함|해|됨|돼)|\s*\(\s*조건부)`;
/** Words that ask for changes — bare, they must end the phrase ("승인 거부 버튼" is a feature). */
const CHANGE_WORD = String.raw`(?:조건부\s*승인|반려|승인\s*(?:불가능?|보류|거절|거부))`;
/**
 * What may follow a verdict word for it to BE the verdict — "승인 기준을 확인했어요"
 * is not one. "…" is left out on purpose: truncate() leaves it behind, and
 * "승인 불가" cut after its first word must not read as an approval.
 */
const ENDS = String.raw`(?=\s*(?:(?:입니다|합니다|함|됨)\s*)?(?:$|[.,!:;()\[\]*_\-–—]))`;

/** "판정: …", "## 최종 판정 — …" (the markdown is already gone). */
const REVIEW_LABEL = /^(?:(?:최종|종합)\s*)?판정(?:\s*결과)?\s*([:：\-–—])\s*[\[(「'"“‘]*/;
const LABELLED_CHANGES = new RegExp(`^(?:${CHANGE_WORD}|${REFUSAL})`);
/** "반려였던", "반려 사유였던 …: 해결" — about an earlier verdict, not one. */
const PAST_VERDICT = /^(?:조건부\s*승인|반려)\s*[가-힣]{0,4}?(?:였|이었|했|됐|되었)던/;
/** After a dash these make a heading about a verdict ("판정 — 반려 사유 정리"). */
const VERDICT_TOPIC = /^(?:조건부\s*승인|반려)\s*(?:사유|이유|지적|항목)/;
const BARE_CHANGES = new RegExp(`^(?:${CHANGE_WORD}${ENDS}|${REFUSAL})`);
const APPROVE = new RegExp(`^승인${ENDS}`);
/**
 * The exact wording of test-gate.autoSkipSummary — how stand-ins saved before
 * they carried `autoSkipped` are still known. A report that merely opens with
 * "자동 승인" ("자동 승인 로직을 확인했어요 …") is a report.
 */
const SERVER_SKIP =
  /^(?:자동 통과: 바뀐 코드가 없어 (?:리뷰|보안 점검|QA) 세션을 생략했어요 \(토큰 절약\)\.|자동 승인: (?:서버가 돌린 테스트\(`[^]*?`\)가 통과했고 )?변경이 \d+줄로 작아 (?:리뷰|보안 점검|QA) 세션을 생략했어요 \(토큰 절약\)\. git 커밋에서 직접 확인 가능\.)$/;
/** No verdict line at all: a complaint near the top still counts as one. */
const PROSE_CHANGES = /반려|조건부\s*승인|승인\s*(?:불가|보류|거절|거부)/;
const PROSE_HEAD_CHARS = 600;

function labelledReview(plain: string): ReviewVerdict | null {
  const label = REVIEW_LABEL.exec(plain);
  if (!label) return null;
  const rest = plain.slice(label[0].length);
  const dashed = label[1] !== ':' && label[1] !== '：';
  if (LABELLED_CHANGES.test(rest) && !PAST_VERDICT.test(rest) && !(dashed && VERDICT_TOPIC.test(rest))) {
    return 'needs-changes';
  }
  return APPROVE.test(rest) ? 'approved' : null;
}

function bareReview(plain: string): ReviewVerdict | null {
  if (BARE_CHANGES.test(plain)) return 'needs-changes';
  return APPROVE.test(plain) ? 'approved' : null;
}

/** The strictest of what was found: `worst` when any line says it, else the first. */
function strictest<T>(found: Found<T>[], worst: T): Found<T> | null {
  return found.find((f) => f.value === worst) ?? found[0] ?? null;
}

/** A first line that decides by itself: any "판정:" line, or a bare refusal. */
function leadingReview(plain: string): ReviewVerdict | null {
  return labelledReview(plain) ?? (BARE_CHANGES.test(plain) ? 'needs-changes' : null);
}

/**
 * The first line decides. Otherwise a "판정:" line beats a bare word, and among
 * several the strictest wins — "last one wins" let a quoted `판정: 승인` under a
 * refusal turn it into an approval.
 */
function reviewLine(text: string): Found<ReviewVerdict> | null {
  const first = firstOwnLine(text);
  const lead = first === undefined ? null : matches([first], leadingReview)[0];
  if (lead) return lead;
  const own = ownLines(text);
  return (
    strictest(matches(own, labelledReview), 'needs-changes') ?? strictest(matches(own, bareReview), 'needs-changes')
  );
}

/** Whether `text` is, word for word, a stand-in the server writes for a skipped session. */
export function isServerSkipText(text: string): boolean {
  return SERVER_SKIP.test(text.trim());
}

/** What a read-only stage's artifact holds, as far as these readers care. */
export type SummaryPayload = { summary?: string; autoSkipped?: boolean } | null | undefined;

/** An artifact the server wrote for a session it skipped — nobody actually looked. */
export function isAutoSkipped(payload: SummaryPayload): boolean {
  return payload?.autoSkipped === true || isServerSkipText(payload?.summary ?? '');
}

export function parseReviewVerdict(text: string): ReviewVerdict {
  if (isServerSkipText(text)) return 'approved';
  const found = reviewLine(text);
  if (found) return found.value;
  const head = ownLines(text).join('\n').slice(0, PROSE_HEAD_CHARS).replace(/\*\*|`/g, '');
  return PROSE_CHANGES.test(head) ? 'needs-changes' : 'unknown';
}

/* ------------------------------------ QA ------------------------------------ */

const QA_LABEL = /^QA\s*판정\s*[:：]\s*/i;
/** qa.md before M62 ended with "전체 판정 (전부 통과 / N건 실패)" — with or without the words in front. */
const OLD_QA_LABEL = /^(?:(?:전체|최종|종합)\s*)?(?:(판정(?:\s*결과)?|결과)?\s*[:：\-–—]\s*)?/;
/** Without "판정" in front, only these shapes count — a lone "통과" is a table cell. */
const OLD_QA_BARE =
  /^(?:(?:전부|모두)\s*통과|(?:\d+\s*(?:건|개)\s*(?:중\s*)?)?(?:\d+\s*(?:건|개)\s*통과\s*(?:[,/·]\s*)?)?\d+\s*(?:건|개)\s*실패)(?=\s*(?:$|[.,!:()\[\]/\-–—]))/;
const FAIL_COUNT = /^(?:\d+\s*(?:건|개)\s*(?:중\s*)?)?(?:\d+\s*(?:건|개)\s*통과\s*(?:[,/·]\s*)?)?(\d+)\s*(?:건|개)\s*실패/;

function qaOutcome(rest: string): QaVerdict | null {
  const counted = FAIL_COUNT.exec(rest);
  if (counted) return Number(counted[1]) > 0 ? 'failed' : 'passed';
  if (rest.startsWith('실패')) return 'failed';
  const pass = /^(?:(?:전부|모두|전체)\s*)?통과/.exec(rest);
  if (!pass) return null;
  const tail = rest.slice(pass[0].length);
  const takenBack = /^\s*(?:하지\s*(?:못|않)|못|실패|불가|아님|안\s)/.test(tail) || /[1-9]\d*\s*(?:건|개)\s*실패/.test(tail);
  return takenBack ? 'failed' : 'passed';
}

function labelledQa(plain: string): QaVerdict | null {
  const label = QA_LABEL.exec(plain);
  return label ? qaOutcome(plain.slice(label[0].length)) : null;
}

function oldQa(plain: string): QaVerdict | null {
  const label = OLD_QA_LABEL.exec(plain);
  const rest = plain.slice(label?.[0].length ?? 0);
  return label?.[1] || OLD_QA_BARE.test(rest) ? qaOutcome(rest) : null;
}

/**
 * A "QA 판정:" first line decides. Otherwise the strictest "QA 판정:" line;
 * failing that, the strictest line in the old format.
 */
function qaLine(text: string): Found<QaVerdict> | null {
  const first = firstOwnLine(text);
  const lead = first === undefined ? null : matches([first], labelledQa)[0];
  if (lead) return lead;
  const own = ownLines(text);
  return strictest(matches(own, labelledQa), 'failed') ?? strictest(matches(own, oldQa), 'failed');
}

export function parseQaVerdict(text: string): QaVerdict {
  return qaLine(text)?.value ?? 'unknown';
}

/* ---------------------------------- blocked ---------------------------------- */

/** "없음", also when something follows the punctuation: "없음 — 전부 완료", "없음 (모두 처리)". */
const NOTHING_BLOCKED = /^(?:없음|없었음|없어요|없었어요|없습니다|해당\s*없음)(?=\s*(?:$|[.,!;:~·/()\[\]\-–—]))/;

function blockedReason(plain: string): string | null {
  const reason = /^막힘\s*[:：]\s*(\S.*)$/.exec(plain)?.[1];
  return !reason || NOTHING_BLOCKED.test(reason) ? null : reason;
}

function blockedLine(text: string): Found<string> | null {
  return matches(ownLines(text), blockedReason).at(-1) ?? null;
}

/** The reason on the last "막힘: …" line — the agent saying it could not do what was asked. */
export function parseBlocked(text: string): string | null {
  return blockedLine(text)?.value ?? null;
}

/* --------------------------------- security --------------------------------- */

export type SecurityLabel = 'clean' | 'flagged';

/** The security engineer's three one-line summaries (.claude/agents/security.md). */
const SECURITY_LABEL = /보안\s*이상\s*(?:은\s*)?없|보완\s*필요|치명적\s*결함/;
/**
 * "보안 이상 없음" said as the statement itself, wherever it sits in the line —
 * not "…없음이라고 할 수 없어요" or "…없음은 아닙니다".
 */
const SECURITY_CLEAN =
  /보안\s*이상\s*(?:은\s*)?없(?:음|다|어요|습니다|었어요|었습니다)(?=\s*(?:$|[.,;:!(\[)\]」'"”’·—–-]))/;

function securityLabel(plain: string): SecurityLabel | null {
  if (!SECURITY_LABEL.test(plain)) return null;
  return SECURITY_CLEAN.test(plain) && !/보완\s*필요/.test(plain) ? 'clean' : 'flagged';
}

/** The first line with one of the labels, anywhere in the report. */
function securityLine(text: string): Found<SecurityLabel> | null {
  return matches(text.split(/\r?\n/), securityLabel)[0] ?? null;
}

/** What that line says; null = the report used none of the labels. */
export function parseSecurityLabel(text: string): SecurityLabel | null {
  return securityLine(text)?.value ?? null;
}

/* -------------------------------- truncation -------------------------------- */

/**
 * A cut summary that still says what the full report said: whichever deciding
 * line (review verdict, QA verdict, 막힘 — and, for a security report, its
 * summary line) the cut lost is put back in front. Lines left in the body that
 * would now outvote it are dropped.
 */
export function keepVerdictLines(full: string, truncated: string, security = false): string {
  const kept: string[] = [];
  let body = truncated.split(/\r?\n/);
  const finders: Array<(text: string) => Found<string> | null> = [reviewLine, qaLine, blockedLine];
  if (security) finders.push(securityLine);
  for (const find of finders) {
    const want = find(full);
    if (!want) continue;
    const agrees = find([...kept, ...body].join('\n'))?.value === want.value;
    if (agrees && body.some((l) => l.trim() === want.line)) continue;
    if (!agrees) body = body.filter((l) => find(l) === null);
    kept.push(want.line);
  }
  if (kept.length === 0) return truncated;
  // A verdict on the report's first line decides it, so it has to stay first.
  const first = firstOwnLine(full)?.trim();
  if (first !== undefined && (matches([first], leadingReview).length > 0 || matches([first], labelledQa).length > 0)) {
    const drop = (lines: string[]) => {
      const at = lines.findIndex((l) => l.trim() === first);
      if (at >= 0) lines.splice(at, 1);
    };
    drop(kept);
    drop(body);
    kept.unshift(first);
  }
  return [...kept, ...body].join('\n');
}
