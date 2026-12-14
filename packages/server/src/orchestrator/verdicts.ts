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

/** The lines `read` understands, in the order they were written. */
function matches<T>(text: string, read: (plain: string) => T | null): Found<T>[] {
  const found: Found<T>[] = [];
  for (const line of text.split(/\r?\n/)) {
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
const REVIEW_LABEL = /^(?:(?:최종|종합)\s*)?판정(?:\s*결과)?\s*[:：\-–—]\s*[\[(「'"“‘]*/;
const LABELLED_CHANGES = new RegExp(`^(?:${CHANGE_WORD}|${REFUSAL})`);
const BARE_CHANGES = new RegExp(`^(?:${CHANGE_WORD}${ENDS}|${REFUSAL})`);
const APPROVE = new RegExp(`^승인${ENDS}`);
/** The server's own stand-in for a session it skipped (test-gate.autoSkipSummary). */
const AUTO_APPROVED = /^\s*자동\s*(?:승인|통과)/;
/** No verdict line at all: a complaint near the top still counts as one. */
const PROSE_CHANGES = /반려|조건부\s*승인|승인\s*(?:불가|보류|거절|거부)/;
const PROSE_HEAD_CHARS = 600;

function labelledReview(plain: string): ReviewVerdict | null {
  const label = REVIEW_LABEL.exec(plain);
  if (!label) return null;
  const rest = plain.slice(label[0].length);
  if (LABELLED_CHANGES.test(rest)) return 'needs-changes';
  return APPROVE.test(rest) ? 'approved' : null;
}

function bareReview(plain: string): ReviewVerdict | null {
  if (BARE_CHANGES.test(plain)) return 'needs-changes';
  return APPROVE.test(plain) ? 'approved' : null;
}

/** A "판정:" line beats a bare word, the last one winning; among bare words the strictest does. */
function reviewLine(text: string): Found<ReviewVerdict> | null {
  const labelled = matches(text, labelledReview).at(-1);
  if (labelled) return labelled;
  const bare = matches(text, bareReview);
  return bare.find((f) => f.value === 'needs-changes') ?? bare[0] ?? null;
}

/** A summary the server wrote for a session it skipped — nobody actually looked. */
export function isAutoSkipped(text: string): boolean {
  return AUTO_APPROVED.test(text);
}

export function parseReviewVerdict(text: string): ReviewVerdict {
  if (AUTO_APPROVED.test(text)) return 'approved';
  const found = reviewLine(text);
  if (found) return found.value;
  const head = text.slice(0, PROSE_HEAD_CHARS).replace(/\*\*|`/g, '');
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

/** The last "QA 판정:" line; failing that, the last line in the old format. */
function qaLine(text: string): Found<QaVerdict> | null {
  return matches(text, labelledQa).at(-1) ?? matches(text, oldQa).at(-1) ?? null;
}

export function parseQaVerdict(text: string): QaVerdict {
  return qaLine(text)?.value ?? 'unknown';
}

/* ---------------------------------- blocked ---------------------------------- */

function blockedReason(plain: string): string | null {
  const reason = /^막힘\s*[:：]\s*(\S.*)$/.exec(plain)?.[1];
  return !reason || /^(?:없음|없어요|없습니다|해당\s*없음)\.?$/.test(reason) ? null : reason;
}

function blockedLine(text: string): Found<string> | null {
  return matches(text, blockedReason).at(-1) ?? null;
}

/** The reason on the last "막힘: …" line — the agent saying it could not do what was asked. */
export function parseBlocked(text: string): string | null {
  return blockedLine(text)?.value ?? null;
}

/* -------------------------------- truncation -------------------------------- */

/**
 * A cut summary that still says what the full report said: whichever deciding
 * line (review verdict, QA verdict, 막힘) the cut lost is put back in front.
 * Lines left in the body that would now outvote it are dropped.
 */
export function keepVerdictLines(full: string, truncated: string): string {
  const kept: string[] = [];
  let body = truncated.split(/\r?\n/);
  const finders: Array<(text: string) => Found<string> | null> = [reviewLine, qaLine, blockedLine];
  for (const find of finders) {
    const want = find(full);
    if (!want) continue;
    const agrees = find([...kept, ...body].join('\n'))?.value === want.value;
    if (agrees && body.some((l) => l.trim() === want.line)) continue;
    if (!agrees) body = body.filter((l) => find(l) === null);
    kept.push(want.line);
  }
  return kept.length === 0 ? truncated : [...kept, ...body].join('\n');
}
