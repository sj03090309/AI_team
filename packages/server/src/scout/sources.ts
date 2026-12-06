/**
 * The only way anything in this program reaches the open internet (M26).
 *
 * The rest of the codebase is built on the opposite rule: agents get no
 * network at all. `WebFetch`/`WebSearch` are on DISALLOWED_TOOLS and
 * `curl`/`wget` are deliberately missing from the Bash allowlist, because an
 * unattended agent reading a repository is one planted sentence away from
 * being told to post that repository somewhere. Nothing here weakens that —
 * **no agent gains network access**. The server itself does the reading, from
 * a list of addresses fixed at compile time, and hands the result to a model
 * as text it is told not to obey.
 *
 * Which is why every constraint below is on the *server's* fetch rather than
 * on any prompt:
 *
 * - The host must be one of three. Checked on the parsed URL, and re-checked
 *   after redirects — a 302 to somewhere else is the obvious way around a
 *   list of URL strings.
 * - GET only, no credentials, no cookies. Nothing here is authenticated, so
 *   there is nothing for a hostile response to steal.
 * - Hard timeout and a response size cap, because a source that hangs or
 *   streams forever would stall the idle loop this runs in.
 *
 * The harvested text is still hostile input — it is, quite literally, whatever
 * strangers posted on the internet today. It never becomes an instruction: the
 * scout puts it inside the same data fence the assistant uses and neutralises
 * the action syntax first (see scout/index.ts).
 */

/**
 * Fixed at compile time. A URL that doesn't parse to one of these is not fetched.
 *
 * Reddit is deliberately absent despite being the obvious candidate: every
 * unauthenticated path to it (`www`/`old`, any user agent, the plain
 * `.json` endpoints) answers 403 now — it requires a registered OAuth app,
 * which would mean asking the owner to hold another secret for a third source
 * that says roughly what the first two already say. Lobsters fills the same
 * slot and needs nothing.
 */
const ALLOWED_HOSTS = new Set(['api.github.com', 'hn.algolia.com', 'lobste.rs']);

/** Long enough for a slow API, short enough that the idle loop never hangs on it. */
const TIMEOUT_MS = 8_000;
/** These endpoints answer in tens of KB; anything near this is not a listing. */
const MAX_BYTES = 512 * 1024;

/**
 * Identifies this program to the services it reads.
 *
 * Not politeness — GitHub rejects requests without one, and Reddit rate-limits
 * anonymous clients into uselessness. A stable, honest agent string is the
 * difference between a source that works and one that quietly returns nothing.
 */
const USER_AGENT = 'aiteam-idea-scout/1.0 (personal dev dashboard; read-only)';

export interface ScoutItem {
  /** Which source it came from, for the owner to trace a suggestion back. */
  source: string;
  title: string;
  /** One-line context. May be empty — plenty of posts are a title and nothing else. */
  summary: string;
  url: string;
  /** Stars / upvotes / points. Only used for ordering. */
  score: number;
}

/**
 * Exported under a deliberately ugly name so the allowlist itself can be
 * tested directly. It is the single chokepoint every outbound request in this
 * program passes through, which makes it the one function here worth pinning
 * down by test rather than by reading.
 */
export const __fetchJsonForTest = (url: string): Promise<unknown> => fetchJson(url);

async function fetchJson(url: string): Promise<unknown> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new Error(`refusing to fetch non-allowlisted URL: ${parsed.origin}`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      redirect: 'follow',
      // No cookies, no auth: these are public listings and this process holds
      // tokens that must never leave it.
      credentials: 'omit',
      signal: controller.signal,
    });

    // A redirect is the cheap way out of a hardcoded URL list, so where we
    // actually ended up is checked, not just where we aimed. `res.url` is
    // empty when there was no network hop to report, in which case the URL we
    // asked for — already checked above — is where we are.
    const finalHost = res.url ? new URL(res.url).hostname : parsed.hostname;
    if (!ALLOWED_HOSTS.has(finalHost)) {
      throw new Error(`redirected off the allowlist: ${finalHost}`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const text = await readCapped(res);
    return JSON.parse(text) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

/** Reads the body but stops at MAX_BYTES rather than trusting content-length. */
async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new Error(`response exceeded ${MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}
function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Repositories that got popular in the last month — what people are actually building. */
async function fromGithub(): Promise<ScoutItem[]> {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
  const body = (await fetchJson(
    `https://api.github.com/search/repositories?q=created:>${since}+stars:>100&sort=stars&order=desc&per_page=20`,
  )) as { items?: unknown[] };

  return (body.items ?? []).slice(0, 20).map((raw) => {
    const r = raw as Record<string, unknown>;
    return {
      source: 'github',
      title: str(r.full_name, 120),
      summary: str(r.description, 300),
      url: str(r.html_url, 300),
      score: num(r.stargazers_count),
    };
  });
}

/**
 * "Show HN" — the section of Hacker News where people post the thing they
 * just built. Closer to the ask than a trending list: these are finished
 * small programs by one person, which is exactly the shape of work this
 * dashboard runs.
 */
async function fromHackerNews(): Promise<ScoutItem[]> {
  const body = (await fetchJson(
    'https://hn.algolia.com/api/v1/search?tags=show_hn&hitsPerPage=25',
  )) as { hits?: unknown[] };

  return (body.hits ?? []).slice(0, 25).map((raw) => {
    const h = raw as Record<string, unknown>;
    return {
      source: 'hackernews',
      title: str(h.title, 200),
      summary: str(h.story_text, 300),
      url: str(h.url, 300) || `https://news.ycombinator.com/item?id=${str(h.objectID, 20)}`,
      score: num(h.points),
    };
  });
}

/**
 * Lobsters — a small, tech-heavy link aggregator. Slower moving than the other
 * two and much less startup-flavoured, which is the point: it keeps a round
 * from being three lists of the same week's AI launches.
 */
async function fromLobsters(): Promise<ScoutItem[]> {
  const body = (await fetchJson('https://lobste.rs/hottest.json')) as unknown[];
  if (!Array.isArray(body)) return [];

  return body.slice(0, 25).map((raw) => {
    const s = raw as Record<string, unknown>;
    return {
      source: 'lobsters',
      title: str(s.title, 200),
      summary: str(s.description_plain, 300),
      url: str(s.short_id_url, 300),
      score: num(s.score),
    };
  });
}

/** Total items handed to the model. Enough to see a pattern, small enough to send. */
const MAX_ITEMS = 36;

export interface HarvestResult {
  items: ScoutItem[];
  /** One short line per source that failed, e.g. "github: fetch failed (ENOTFOUND)". */
  failures: string[];
  /**
   * Every source failed. Almost always this machine being offline (asleep, or
   * just woken and the network not back yet) rather than three sites going
   * down at once — the caller retries later instead of treating it as a round.
   */
  allFailed: boolean;
}

/**
 * A fetch error in one line. Node's `fetch failed` hides the real reason in
 * `cause` (ENOTFOUND, ECONNREFUSED, …), which is the part worth logging.
 */
export function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: unknown }).cause;
  const code =
    cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string'
      ? cause.code
      : null;
  return code ? `${err.message} (${code})` : err.message;
}

/**
 * Reads every source, tolerating the ones that fail.
 *
 * A rate limit or an outage at one site must not cost the whole round —
 * scouting is optional work that runs while the queue is empty, and "two of
 * three answered" is a perfectly good afternoon.
 *
 * Each source keeps its own quota instead of everything being sorted together.
 * Scores are not comparable across sites — GitHub counts stars in the
 * thousands, Lobsters counts upvotes in the dozens — so one global sort put
 * GitHub in every slot and silently deleted the other two, which is the entire
 * reason for having three. Ranking happens *within* a source, where the
 * numbers mean the same thing.
 *
 * Logs nothing itself: when the machine is offline all three fail together,
 * and three identical lines per attempt was most of the scout's log output.
 * The caller decides what is worth one line.
 */
export async function harvest(): Promise<HarvestResult> {
  const sources = [
    ['github', fromGithub],
    ['hackernews', fromHackerNews],
    ['lobsters', fromLobsters],
  ] as const;
  const results = await Promise.allSettled(sources.map(([, read]) => read()));
  const perSource = Math.ceil(MAX_ITEMS / results.length);
  const items: ScoutItem[] = [];
  const failures: string[] = [];

  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      failures.push(`${sources[i][0]}: ${describeFetchError(r.reason)}`);
      return;
    }
    items.push(
      ...r.value
        .filter((it) => it.title.length > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, perSource),
    );
  });

  return {
    items: items.slice(0, MAX_ITEMS),
    failures,
    allFailed: failures.length === sources.length,
  };
}
