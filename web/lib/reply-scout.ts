import { X_LIMIT, xLength } from "./reply-drafts";
import { siteUrl } from "./site";
import { memoryStoreEnabled } from "./subscription-blob";
import type { SubscriptionBlobBackend } from "./subscription-store";

/**
 * The reply scout (/admin, `.github/workflows/reply-scout.yml`): every other
 * day a CI job reads recent X posts about congressional and insider trading,
 * grounds each in the site's own figures (`replyDrafts`, the drafts the
 * /admin box writes), asks Gemini which posts a reply would add something to
 * and to write that reply, and stores the suggestions for the operator, who
 * posts by hand or not at all. Nothing here posts to X: its API refuses
 * programmatic replies to posts that did not mention the account, and its
 * automation rules forbid keyword-triggered replies (CLAUDE.md, "Public X
 * posts").
 *
 * This module is the part both sides share: the store (private Blob store,
 * beside the accounts), the X search response, the queries, which posts are
 * worth a look, and the checks a model-written reply must pass before it is
 * shown. The run itself is `reply-scout-run.ts`, the model call
 * `reply-scout-model.ts`, the CLI `scripts/reply-scout.ts`.
 *
 * Files:
 * - `reply-scout/accounts.json`: the accounts the scout checks on every run,
 *   kept until the operator removes one (`removed` stops the scout adding it
 *   back). Written by the run and by /admin, under the ETag.
 * - `reply-scout/runs/<at>.json`: one per run, its suggestions and what it
 *   read; the last `KEEP_RUNS` are kept. /admin marks a suggestion dismissed.
 * - `reply-scout/authors.json`: the authors of posts it read, so a profile
 *   is paid for once in `AUTHOR_KEEP_DAYS`, not once a day.
 *
 * Everything stored is public on X (posts, handles, follower counts) and
 * nothing is about the site's readers. The CI log is public (the repository
 * is), so the run prints counts only, never a post or a handle.
 */

export const SCOUT_PREFIX = "reply-scout/";
export const ACCOUNTS_PATH = `${SCOUT_PREFIX}accounts.json`;
export const RUNS_PREFIX = `${SCOUT_PREFIX}runs/`;
export const AUTHORS_PATH = `${SCOUT_PREFIX}authors.json`;
/**
 * How long a looked-up author is used before X is asked again. X bills a
 * profile $0.01, twice a post, and the same accounts write most of what the
 * scout reads: from 2026-12-17 to 27 profiles were 63% of its X cost. A
 * follower count a month old still says whether an account is popular.
 */
export const AUTHOR_KEEP_DAYS = 30;
/** The remembered authors stop growing here; the longest known go first. */
export const MAX_KNOWN_AUTHORS = 3_000;
/** About ten days of runs at one a day. */
export const KEEP_RUNS = 10;
/**
 * The workflow is scheduled daily (every day since 2026-12-19, every other
 * day before). A run less than this after the last one does nothing: it
 * keeps a forced run and the scheduled one apart, and a schedule GitHub
 * runs hours late (18:21 instead of 13:40) does not cost the next day's.
 */
export const MIN_HOURS_BETWEEN_RUNS = 12;
/** Posts older than this are past replying to. Also how far back a run reads at most. */
export const MAX_POST_AGE_HOURS = 48;
/** The scout's account list stops growing here (each account costs reads on every run). */
export const MAX_ACCOUNTS = 60;
/**
 * A popular account: replies go under their posts, where people read them
 * (asked for on 2026-12-17: "reply on the posts of popular accounts"). A
 * post by an author with fewer followers is no candidate unless the operator
 * put the author on the list by hand.
 */
export const MIN_FOLLOWERS = 10_000;
/** The scout adds an account to the list only when its posts could be suggested. */
export const MIN_FOLLOWERS_TO_TRACK = MIN_FOLLOWERS;
export const MAX_SUGGESTIONS = 6;
/** Posts handed to the model per run, after the engagement ranking. */
export const MAX_CANDIDATES = 20;
/** The account replies come from; its own posts are never candidates. */
export const OWN_USERNAME = "fatcatwatching";
/** X's pay-per-use prices (docs.x.com, 2026-12): a post read, a user read. Each resource once per UTC day. */
export const X_PRICE = { post: 0.005, user: 0.01 } as const;
/** X's self-serve search query limit. */
export const QUERY_LIMIT = 512;

const USERNAME_RE = /^[A-Za-z0-9_]{1,15}$/;
const POST_ID_RE = /^\d{5,25}$/;
const ATTEMPTS = 8;

/* ------------------------------------------------------------------ types */

export type ScoutAccount = {
  /** As X spells it, without the @. Compared case-insensitively. */
  username: string;
  /** X's user id, once a run has seen the account. */
  id: string | null;
  name: string | null;
  followers: number | null;
  addedAt: string;
  addedBy: "scout" | "admin";
  /** Why it is on the list: the model's line, or "added by hand". */
  reason: string;
  /** The last run that read a post of theirs. */
  lastSeenAt: string | null;
  /** Replies suggested to their posts so far. */
  suggestions: number;
};

export type ScoutAccounts = { v: 1; accounts: ScoutAccount[]; removed: string[] };

export type ScoutAuthor = {
  id: string;
  username: string;
  name: string;
  followers: number;
  description: string;
  protected: boolean;
};

/** An author as X last described them, and when. */
export type KnownAuthor = ScoutAuthor & { at: string };

export type ScoutPost = {
  id: string;
  text: string;
  createdAt: string;
  authorId: string;
  lang: string | null;
  /** "everyone", "following", "mentionedUsers", …: only "everyone" can be answered. */
  replySettings: string | null;
  likes: number;
  reposts: number;
  replies: number;
  quotes: number;
  impressions: number | null;
  /** The query that found it. */
  source: string;
};

export type ScoutDraft = {
  kind: string;
  subject: string;
  text: string;
  url: string;
  length: number;
  /** X's compose link, a reply to the post. */
  intent: string;
};

export type ScoutSuggestion = {
  postId: string;
  postUrl: string;
  postText: string;
  postedAt: string;
  author: { username: string; name: string; followers: number };
  metrics: { likes: number; reposts: number; replies: number; impressions: number | null };
  /** The tickers and members the post was found to name. */
  found: string[];
  /** One line for the operator: why this post. */
  why: string;
  reply: ScoutDraft & { by: "model" | "data" };
  /** Set when the model's text failed a check and the data draft stands in. */
  note: string | null;
  /** The other drafts from the data for the same post. */
  alternatives: ScoutDraft[];
  dismissed: boolean;
};

export type ScoutRun = {
  v: 1;
  at: string;
  /** The model that picked and wrote, or null for a data-only run (no key). */
  model: string | null;
  postsRead: number;
  /** Author profiles X was asked for (and billed); remembered ones are not in it. */
  usersRead: number;
  modelTokens: { input: number; output: number } | null;
  estCostUsd: number;
  queries: { label: string; returned: number }[];
  candidates: number;
  suggestions: ScoutSuggestion[];
  accountsAdded: string[];
  notes: string[];
};

/* ------------------------------------------------------------- the store */

export function normUsername(input: string): string | null {
  const u = input
    .trim()
    .replace(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//i, "")
    .replace(/^@/, "")
    .replace(/[/?#].*$/, "");
  return USERNAME_RE.test(u) ? u : null;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function emptyAccounts(): ScoutAccounts {
  return { v: 1, accounts: [], removed: [] };
}

export function parseAccounts(body: string | undefined): ScoutAccounts {
  if (!body) return emptyAccounts();
  try {
    const r = JSON.parse(body) as Record<string, unknown>;
    const accounts: ScoutAccount[] = [];
    for (const a of Array.isArray(r.accounts) ? r.accounts : []) {
      const o = a as Record<string, unknown>;
      const username = normUsername(str(o.username) ?? "");
      if (!username || accounts.some((x) => same(x.username, username))) continue;
      accounts.push({
        username,
        id: str(o.id),
        name: str(o.name),
        followers: num(o.followers),
        addedAt: str(o.addedAt) ?? new Date(0).toISOString(),
        addedBy: o.addedBy === "admin" ? "admin" : "scout",
        reason: str(o.reason) ?? "",
        lastSeenAt: str(o.lastSeenAt),
        suggestions: Math.max(0, Math.floor(num(o.suggestions) ?? 0)),
      });
    }
    const removed = (Array.isArray(r.removed) ? r.removed : [])
      .map((u) => (typeof u === "string" ? normUsername(u) : null))
      .filter((u): u is string => u !== null)
      .map((u) => u.toLowerCase());
    return { v: 1, accounts, removed: [...new Set(removed)] };
  } catch {
    return emptyAccounts();
  }
}

export function parseRun(body: string | undefined): ScoutRun | null {
  if (!body) return null;
  try {
    const r = JSON.parse(body) as ScoutRun;
    if (r?.v !== 1 || typeof r.at !== "string" || !Array.isArray(r.suggestions)) return null;
    return {
      ...r,
      suggestions: r.suggestions.filter((s) => s && typeof s.postId === "string" && s.reply && typeof s.reply.text === "string"),
      queries: Array.isArray(r.queries) ? r.queries : [],
      notes: Array.isArray(r.notes) ? r.notes : [],
      accountsAdded: Array.isArray(r.accountsAdded) ? r.accountsAdded : [],
    };
  } catch {
    return null;
  }
}

export function runPathname(at: string): string {
  return `${RUNS_PREFIX}${at.replace(/[:.]/g, "-")}.json`;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Read-modify-write of one JSON file under its ETag, retried on a collision. */
async function update<T>(
  backend: SubscriptionBlobBackend,
  pathname: string,
  parse: (body: string | undefined) => T,
  mutate: (current: T) => T
): Promise<T> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const current = await backend.readByPath(pathname);
    const next = mutate(parse(current?.body));
    if ((await backend.write(pathname, JSON.stringify(next), current?.etag)) === "ok") return next;
    await pause(10 + Math.random() * 40 * (attempt + 1));
  }
  throw new Error(`Could not update ${pathname}: kept colliding.`);
}

export async function readAccounts(backend: SubscriptionBlobBackend): Promise<ScoutAccounts> {
  return parseAccounts((await backend.readByPath(ACCOUNTS_PATH))?.body);
}

export function updateAccounts(
  backend: SubscriptionBlobBackend,
  mutate: (s: ScoutAccounts) => ScoutAccounts
): Promise<ScoutAccounts> {
  return update(backend, ACCOUNTS_PATH, parseAccounts, mutate);
}

export function parseKnownAuthors(body: string | undefined): KnownAuthor[] {
  if (!body) return [];
  try {
    const r = JSON.parse(body) as { authors?: unknown };
    const out = new Map<string, KnownAuthor>();
    for (const raw of Array.isArray(r?.authors) ? r.authors : []) {
      const o = (raw ?? {}) as Record<string, unknown>;
      const id = str(o.id);
      const username = normUsername(str(o.username) ?? "");
      const followers = num(o.followers);
      const at = str(o.at);
      if (!id || !username || followers === null || !at || !Number.isFinite(Date.parse(at))) continue;
      out.set(id, { id, username, name: str(o.name) ?? username, followers, description: str(o.description) ?? "", protected: o.protected === true, at });
    }
    return [...out.values()];
  } catch {
    return [];
  }
}

/** The remembered authors still recent enough to use. */
export async function readKnownAuthors(backend: SubscriptionBlobBackend, now: Date): Promise<KnownAuthor[]> {
  const oldest = now.getTime() - AUTHOR_KEEP_DAYS * 86_400_000;
  return parseKnownAuthors((await backend.readByPath(AUTHORS_PATH))?.body).filter((a) => Date.parse(a.at) > oldest);
}

/** Adds the authors a run looked up, and drops the ones past `AUTHOR_KEEP_DAYS`. */
export async function rememberAuthors(backend: SubscriptionBlobBackend, authors: ScoutAuthor[], now: Date): Promise<void> {
  const oldest = now.getTime() - AUTHOR_KEEP_DAYS * 86_400_000;
  const at = now.toISOString();
  await update(
    backend,
    AUTHORS_PATH,
    (body) => ({ v: 1, authors: parseKnownAuthors(body) }),
    (known) => {
      const fresh = new Set(authors.map((a) => a.id));
      const kept = known.authors.filter((a) => !fresh.has(a.id) && Date.parse(a.at) > oldest);
      const next = [...authors.map((a) => ({ ...a, at })), ...kept].sort((a, b) => b.at.localeCompare(a.at));
      return { v: 1, authors: next.slice(0, MAX_KNOWN_AUTHORS) };
    }
  );
}

/** The run files, newest first. */
export async function listRuns(backend: SubscriptionBlobBackend): Promise<string[]> {
  return (await backend.list(RUNS_PREFIX))
    .map((b) => b.pathname)
    .filter((p) => p.startsWith(RUNS_PREFIX) && p.endsWith(".json"))
    .sort()
    .reverse();
}

export async function readRun(backend: SubscriptionBlobBackend, pathname: string): Promise<ScoutRun | null> {
  return parseRun((await backend.readByPath(pathname))?.body);
}

/** Stores a run and deletes the ones past `KEEP_RUNS`. Returns its pathname. */
export async function writeRun(backend: SubscriptionBlobBackend, run: ScoutRun): Promise<string> {
  const pathname = runPathname(run.at);
  if ((await backend.write(pathname, JSON.stringify(run))) !== "ok") throw new Error("Could not store the run.");
  for (const old of (await listRuns(backend)).slice(KEEP_RUNS)) await backend.del(old);
  return pathname;
}

/** /admin's "dismiss": hides a suggestion from the list, keeps it in the run. */
export async function setDismissed(
  backend: SubscriptionBlobBackend,
  pathname: string,
  postId: string,
  dismissed: boolean
): Promise<boolean> {
  if (!pathname.startsWith(RUNS_PREFIX) || !POST_ID_RE.test(postId)) return false;
  let found = false;
  await update(backend, pathname, (b) => parseRun(b), (run) => {
    if (!run) throw new Error("No such run.");
    return {
      ...run,
      suggestions: run.suggestions.map((s) => {
        if (s.postId !== postId) return s;
        found = true;
        return { ...s, dismissed };
      }),
    };
  });
  return found;
}

export function addAccount(
  store: ScoutAccounts,
  username: string,
  now: Date,
  by: "scout" | "admin",
  reason: string,
  author?: ScoutAuthor
): ScoutAccounts {
  const u = normUsername(username);
  if (!u || same(u, OWN_USERNAME) || store.accounts.some((a) => same(a.username, u))) return store;
  const account: ScoutAccount = {
    username: author?.username ?? u,
    id: author?.id ?? null,
    name: author?.name ?? null,
    followers: author?.followers ?? null,
    addedAt: now.toISOString(),
    addedBy: by,
    reason: reason.slice(0, 200),
    lastSeenAt: null,
    suggestions: 0,
  };
  return {
    ...store,
    accounts: [...store.accounts, account],
    // Adding by hand undoes an earlier removal.
    removed: by === "admin" ? store.removed.filter((r) => !same(r, u)) : store.removed,
  };
}

export function removeAccount(store: ScoutAccounts, username: string): ScoutAccounts {
  const u = normUsername(username);
  if (!u) return store;
  return {
    ...store,
    accounts: store.accounts.filter((a) => !same(a.username, u)),
    removed: [...new Set([...store.removed, u.toLowerCase()])],
  };
}

export type AccountVerdict = { username: string; track: boolean; reason: string };

/**
 * The model's verdicts applied: an author it would keep checking joins the
 * list if they are big enough, not removed by the operator, not already on
 * it and the list has room. Returns the usernames added.
 */
export function applyVerdicts(
  store: ScoutAccounts,
  verdicts: AccountVerdict[],
  authors: ScoutAuthor[],
  now: Date,
  opts: { minFollowers?: number; max?: number } = {}
): { store: ScoutAccounts; added: string[] } {
  const minFollowers = opts.minFollowers ?? MIN_FOLLOWERS_TO_TRACK;
  const max = opts.max ?? MAX_ACCOUNTS;
  let next = store;
  const added: string[] = [];
  for (const v of verdicts) {
    if (!v.track) continue;
    const author = authors.find((a) => same(a.username, v.username));
    if (!author || author.protected || author.followers < minFollowers) continue;
    if (next.removed.some((r) => same(r, author.username))) continue;
    if (next.accounts.length >= max) break;
    const before = next.accounts.length;
    next = addAccount(next, author.username, now, "scout", v.reason, author);
    if (next.accounts.length > before) added.push(author.username);
  }
  return { store: next, added };
}

/** What a run learned about accounts already on the list: name, followers, when seen, replies suggested. */
export function touchAccounts(
  store: ScoutAccounts,
  authors: ScoutAuthor[],
  posts: ScoutPost[],
  suggested: string[],
  now: Date
): ScoutAccounts {
  return {
    ...store,
    accounts: store.accounts.map((a) => {
      const author = authors.find((x) => (a.id && x.id === a.id) || same(x.username, a.username));
      if (!author) return a;
      const posted = posts.some((p) => p.authorId === author.id);
      return {
        ...a,
        username: author.username,
        id: author.id,
        name: author.name,
        followers: author.followers,
        lastSeenAt: posted ? now.toISOString() : a.lastSeenAt,
        suggestions: a.suggestions + suggested.filter((u) => same(u, author.username)).length,
      };
    }),
  };
}

/** True when the last run is old enough for another (or there was none). */
export function due(lastRunAt: string | null, now: Date, minHours = MIN_HOURS_BETWEEN_RUNS): boolean {
  if (!lastRunAt) return true;
  const t = Date.parse(lastRunAt);
  return !Number.isFinite(t) || now.getTime() - t >= minHours * 3_600_000;
}

/* ----------------------------------------------------- X search, queries */

/** One page of `GET /2/tweets/search/recent`, read defensively. Posts carry their author's id only. */
export function parseSearch(body: unknown, source: string): ScoutPost[] {
  const b = (body ?? {}) as { data?: unknown };
  const posts: ScoutPost[] = [];
  for (const raw of Array.isArray(b.data) ? b.data : []) {
    const p = raw as Record<string, unknown>;
    const m = (p.public_metrics ?? {}) as Record<string, unknown>;
    const note = (p.note_tweet ?? {}) as Record<string, unknown>;
    const id = str(p.id);
    const authorId = str(p.author_id);
    if (!id || !POST_ID_RE.test(id) || !authorId) continue;
    posts.push({
      id,
      // A long post's `text` is cut at 280; the whole of it is `note_tweet.text`.
      text: str(note.text) ?? str(p.text) ?? "",
      createdAt: str(p.created_at) ?? "",
      authorId,
      lang: str(p.lang),
      replySettings: str(p.reply_settings),
      likes: num(m.like_count) ?? 0,
      reposts: num(m.retweet_count) ?? 0,
      replies: num(m.reply_count) ?? 0,
      quotes: num(m.quote_count) ?? 0,
      impressions: num(m.impression_count),
      source,
    });
  }
  return posts;
}

/** The authors in a `GET /2/users` response, read defensively; an id X no longer has is not in it. */
export function parseUsers(body: unknown): ScoutAuthor[] {
  const b = (body ?? {}) as { data?: unknown };
  const authors: ScoutAuthor[] = [];
  for (const raw of Array.isArray(b.data) ? b.data : []) {
    const u = raw as Record<string, unknown>;
    const id = str(u.id);
    const username = normUsername(str(u.username) ?? "");
    if (!id || !username) continue;
    authors.push({
      id,
      username,
      name: str(u.name) ?? username,
      followers: num((u.public_metrics as Record<string, unknown> | undefined)?.followers_count) ?? 0,
      description: (str(u.description) ?? "").slice(0, 300),
      protected: u.protected === true,
    });
  }
  return authors;
}

export type ScoutQuery = { label: string; query: string; sort: "recency" | "relevancy" };

const BASE = "-is:retweet -is:reply";
const ABOUT_TRADING =
  '(congress OR congressman OR congresswoman OR senator OR lawmakers OR politicians OR "STOCK Act" OR insider OR insiders OR "Form 4")';

/**
 * The accounts on the list, as few `from:` queries as fit X's 512
 * characters, filtered to posts on the subject: those accounts post about
 * many things, and every post returned is paid for.
 */
export function trackedQueries(accounts: ScoutAccount[]): ScoutQuery[] {
  const out: ScoutQuery[] = [];
  const tail = ` ${ABOUT_TRADING} ${BASE}`;
  let batch: string[] = [];
  const flush = () => {
    if (batch.length) out.push({ label: `accounts ${out.length + 1}`, query: `(${batch.join(" OR ")})${tail}`, sort: "recency" });
    batch = [];
  };
  for (const a of accounts) {
    const clause = `from:${a.username}`;
    const candidate = `(${[...batch, clause].join(" OR ")})${tail}`;
    if (candidate.length > QUERY_LIMIT) flush();
    batch.push(clause);
  }
  flush();
  return out;
}

export type ScoutTopics = {
  /** Search terms for members: `Pelosi`, or a quoted full name for a common surname. */
  members: string[];
  /** Tickers members traded most in recent filings. */
  tickers: string[];
};

/** Adds `terms` joined by OR to `head`/`tail` until X's limit. */
function fill(head: string, terms: string[], tail: string): string | null {
  const used: string[] = [];
  for (const t of terms) {
    const q = `${head}(${[...used, t].join(" OR ")})${tail}`;
    if (q.length > QUERY_LIMIT) break;
    used.push(t);
  }
  return used.length ? `${head}(${used.join(" OR ")})${tail}` : null;
}

/** Topic searches for posts by anyone, with enough engagement to be worth a reply. */
export function discoveryQueries(topics: ScoutTopics, minLikes: number): ScoutQuery[] {
  const likes = Math.max(1, Math.floor(minLikes));
  const out: ScoutQuery[] = [
    {
      label: "congress trading",
      query:
        '("stock trades" OR "stock trade" OR "stock trading" OR "STOCK Act" OR "trading ban" OR "periodic transaction" OR "disclosed") ' +
        `(congress OR congressman OR congresswoman OR senator OR lawmakers OR politicians) lang:en ${BASE} min_likes:${likes}`,
      sort: "relevancy",
    },
  ];
  const members = fill("", topics.members, ` (stock OR stocks OR shares OR bought OR sold OR trade OR trades OR trading) lang:en ${BASE} min_likes:${likes}`);
  if (members) out.push({ label: "members", query: members, sort: "relevancy" });
  const tickers = fill(
    "",
    topics.tickers.filter((t) => /^[A-Z]{1,6}$/.test(t)).map((t) => `$${t}`),
    ` (congress OR congressman OR congresswoman OR senator OR lawmakers OR politicians OR Pelosi) lang:en ${BASE} min_likes:${Math.max(1, Math.floor(likes / 2))}`
  );
  if (tickers) out.push({ label: "tickers", query: tickers, sort: "relevancy" });
  out.push({
    label: "insiders",
    query:
      '("insider buying" OR "insiders bought" OR "insider purchase" OR "insider selling" OR "Form 4" OR "CEO bought" OR "director bought") ' +
      `lang:en ${BASE} min_likes:${likes}`,
    sort: "relevancy",
  });
  return out.filter((q) => q.query.length <= QUERY_LIMIT);
}

/* -------------------------------------------------------- the candidates */

export type Candidate = { post: ScoutPost; author: ScoutAuthor; score: number; tracked: boolean };

/**
 * What a post says about itself: unseen, open to replies, in English, recent
 * and not empty. Checked before its author is looked up, so no profile is
 * paid for on a post that could not be suggested anyway.
 */
export function answerable(post: ScoutPost, opts: { now: Date; seen: Set<string>; maxAgeHours?: number }): boolean {
  if (opts.seen.has(post.id)) return false;
  if (post.replySettings && post.replySettings !== "everyone") return false;
  if (post.lang && post.lang !== "en") return false;
  const age = opts.now.getTime() - Date.parse(post.createdAt);
  if (!Number.isFinite(age) || age > (opts.maxAgeHours ?? MAX_POST_AGE_HOURS) * 3_600_000 || age < -3_600_000) return false;
  return post.text.trim() !== "";
}

/**
 * Which posts are worth the model's look: by a popular account (at least
 * `MIN_FOLLOWERS`, or put on the list by hand), unseen, not ours, open to
 * replies, recent, in English, at most two per author, the most engaged
 * first (a listed account's posts count half again).
 */
export function pickCandidates(
  posts: ScoutPost[],
  authors: ScoutAuthor[],
  opts: {
    now: Date;
    seen: Set<string>;
    tracked: ScoutAccount[];
    limit?: number;
    maxAgeHours?: number;
    perAuthor?: number;
    minFollowers?: number;
  }
): Candidate[] {
  const perAuthor = opts.perAuthor ?? 2;
  const minFollowers = opts.minFollowers ?? MIN_FOLLOWERS;
  const byId = new Map<string, ScoutPost>();
  for (const p of posts) if (!byId.has(p.id)) byId.set(p.id, p);
  const out: Candidate[] = [];
  for (const post of byId.values()) {
    const author = authors.find((a) => a.id === post.authorId);
    if (!author || author.protected || same(author.username, OWN_USERNAME)) continue;
    if (!answerable(post, opts)) continue;
    const listed = opts.tracked.find((a) => (a.id && a.id === author.id) || same(a.username, author.username));
    const tracked = listed !== undefined;
    if (author.followers < minFollowers && listed?.addedBy !== "admin") continue;
    const engagement = post.likes + 2 * post.reposts + 3 * post.quotes + post.replies;
    out.push({ post, author, tracked, score: Math.round(engagement * (tracked ? 1.5 : 1)) });
  }
  out.sort((a, b) => b.score - a.score || a.post.id.localeCompare(b.post.id));
  const perCount = new Map<string, number>();
  const kept: Candidate[] = [];
  for (const c of out) {
    const n = perCount.get(c.author.id) ?? 0;
    if (n >= perAuthor) continue;
    perCount.set(c.author.id, n + 1);
    kept.push(c);
    if (kept.length >= (opts.limit ?? MAX_CANDIDATES)) break;
  }
  return kept;
}

export function postUrl(username: string, id: string): string {
  return `https://x.com/${username}/status/${id}`;
}

/** The note of a run whose author lookup X refused. */
export const LOOKUP_FAILED = /^Looking up \d+ authors? failed:/;

/* ----------------------------------------------------- the daily Telegram */

/** Telegram's limit is 4,096 characters a message; a little room under it. */
const TELEGRAM_MESSAGE_LIMIT = 4000;

function html(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function compact(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n);
}

/**
 * A run's suggestions as the operator's Telegram messages (HTML), ready to
 * post by hand: each post with its author, a few lines of it and why, the
 * reply in a block to copy, and X's compose link that opens the reply. A run
 * that read nothing because X refused says so (spent credits are otherwise
 * silent), and one that found nothing worth a reply says that, so a quiet
 * day is not mistaken for a broken scout. Split between suggestions under
 * Telegram's limit.
 */
export function telegramMessages(run: ScoutRun, adminUrl: string): string[] {
  const day = new Date(run.at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const refused = run.postsRead === 0 ? run.notes.find((n) => /^Search “.*” failed:/.test(n)) : undefined;
  if (refused) {
    return [`⚠️ <b>Reply scout, ${day}</b>: X refused the search, so there are no suggestions today.\n${html(refused)}`];
  }
  const n = run.suggestions.length;
  const lookup = run.notes.find((x) => LOOKUP_FAILED.test(x));
  if (!n && lookup) {
    return [`⚠️ <b>Reply scout, ${day}</b>: read ${run.postsRead} posts but could not look up who wrote them, so there are no suggestions today.\n${html(lookup)}`];
  }
  if (!n) {
    return [`🗨 <b>Reply scout, ${day}</b>: read ${run.postsRead} posts, none worth a reply today.`];
  }
  const blocks = [
    `🗨 <b>Reply scout, ${day}</b>: ${n} ${n === 1 ? "post" : "posts"} to reply to by hand ` +
      `(read ${run.postsRead}). Also on <a href="${html(adminUrl)}">/admin</a>.`,
  ];
  run.suggestions.forEach((s, i) => {
    const text = s.postText.replace(/\s+/g, " ").trim();
    const quote = text.length > 220 ? `${text.slice(0, 219).trimEnd()}…` : text;
    const lines = [
      `<b>${i + 1}. @${html(s.author.username)}</b> (${compact(s.author.followers)} followers, ` +
        `${compact(s.metrics.likes)} likes) · <a href="${html(s.postUrl)}">the post</a>`,
      `<i>${html(quote)}</i>`,
      `Why: ${html(s.why)}`,
      `<pre>${html(s.reply.text)}</pre>`,
      `<a href="${html(s.reply.intent)}">Reply on X</a>` +
        (s.reply.by === "data" ? " · a data draft" + (s.note ? ` (${html(s.note)})` : "") : ""),
    ];
    blocks.push(lines.join("\n"));
  });
  const messages: string[] = [];
  let current = "";
  for (const block of blocks) {
    if (current && current.length + 2 + block.length > TELEGRAM_MESSAGE_LIMIT) {
      messages.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${block}` : block;
  }
  if (current) messages.push(current);
  return messages;
}

/* --------------------------------------------- checking a written reply */

/**
 * What a reply may never say (CLAUDE.md): a stock's move is never a profit,
 * a return or alpha; a disclosure is never an accusation; nothing is advice.
 */
export const FORBIDDEN =
  /\b(profit\w*|returns?|returned|alpha|best trader\w*|outperform\w*|beat(?:s|ing)? the market|insider trading|corrupt\w*|crook\w*|illegal\w*|crimes?|criminal\w*|fraud\w*|scam\w*|rigged|grift\w*|should (?:buy|sell)|buy now)\b/i;

/** Phrases whose digits are names, not figures. */
const NAMES_WITH_DIGITS = /S&P 500|Form 4|\bQ[1-4]\b/gi;
const URLS = /https?:\/\/\S+/g;

/** The figures in a text, as digits only: "$1,001–$15,000" → ["1001", "15000"]. */
export function figures(text: string): string[] {
  return (text.replace(URLS, " ").replace(NAMES_WITH_DIGITS, " ").match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) =>
    n.replace(/,/g, "")
  );
}

/**
 * Why a model-written reply cannot be shown, or null when it passes: one
 * of the post's own links, no link/mention/hashtag of its own, at most one
 * cashtag and only for a ticker the facts name, none of the forbidden
 * words, every figure found in the facts as written (so a range stays a
 * range and nothing is rounded or remembered), and X's 280 with the link.
 */
export function checkReply(
  text: string,
  link: string,
  facts: { links: string[]; texts: string[]; tickers: string[] }
): string | null {
  const t = text.trim();
  if (!t) return "it is empty";
  if (/https?:\/\/|www\.|\.com\b/i.test(t)) return "it has a link of its own";
  if (/(^|[^\w])@\w/.test(t)) return "it mentions an account";
  if (/(^|\s)#\w/.test(t)) return "it has a hashtag";
  if (!facts.links.includes(link)) return "its link is not one of the data drafts'";
  const tags = [...t.matchAll(/(?<![\w$])\$([A-Za-z][A-Za-z.]{0,7})/g)].map((m) => m[1].toUpperCase());
  if (tags.length > 1) return "it has more than one cashtag";
  if (tags.length && !facts.tickers.includes(tags[0])) return `$${tags[0]} is not a ticker in the facts`;
  const word = FORBIDDEN.exec(t);
  if (word) return `it says “${word[0]}”`;
  const known = new Set(facts.texts.flatMap(figures));
  const unknown = figures(t).find((n) => !known.has(n));
  if (unknown) return `“${unknown}” is not a figure in the data`;
  const length = xLength(`${t}\n${link}`);
  if (length > X_LIMIT) return `it is ${length} characters with the link`;
  return null;
}

/* --------------------------------------------------------- the estimate */

/** Gemini Flash, roughly: the chat's budget puts 2M tokens at ~$1.50–2 (CLAUDE.md). An estimate, labelled as one. */
const MODEL_USD_PER_MTOK = 1;

export function estimateCost(postsRead: number, usersRead: number, tokens: { input: number; output: number } | null): number {
  const model = tokens ? ((tokens.input + tokens.output) * MODEL_USD_PER_MTOK) / 1_000_000 : 0;
  return Math.round((postsRead * X_PRICE.post + usersRead * X_PRICE.user + model) * 100) / 100;
}

/* ------------------------------------------------------ /admin's reading */

export type ScoutView = {
  accounts: ScoutAccount[];
  latest: { pathname: string; run: ScoutRun } | null;
  runs: number;
};

/** The e2e suite's scout: `WHALE_TEST_FAKE_SCOUT=1` with the in-memory store, never on Vercel. */
export function fakeScoutEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHALE_TEST_FAKE_SCOUT === "1" && memoryStoreEnabled(env);
}

/** What /admin shows: the list and the newest run. */
export async function readScoutView(
  backend: SubscriptionBlobBackend,
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env
): Promise<ScoutView> {
  let runs = await listRuns(backend);
  if (!runs.length && fakeScoutEnabled(env)) {
    const fake = fakeScout(now, siteUrl(env));
    await backend.write(ACCOUNTS_PATH, JSON.stringify(fake.accounts));
    await writeRun(backend, fake.run);
    runs = await listRuns(backend);
  }
  const [store, run] = await Promise.all([readAccounts(backend), runs[0] ? readRun(backend, runs[0]) : null]);
  return {
    accounts: [...store.accounts].sort((a, b) => (b.followers ?? 0) - (a.followers ?? 0)),
    latest: run && runs[0] ? { pathname: runs[0], run } : null,
    runs: runs.length,
  };
}

/* --------------------------------------------------- the e2e suite's run */

/**
 * A finished run and two listed accounts for the e2e suite, which has no
 * Blob token, no X and no model: seeded into the in-memory store when
 * `WHALE_TEST_FAKE_SCOUT=1` (refused on Vercel, like the memory store).
 * Fake accounts and an invented post id only.
 */
export function fakeScout(now: Date, siteOrigin: string): { accounts: ScoutAccounts; run: ScoutRun } {
  const at = new Date(now.getTime() - 3 * 3_600_000).toISOString();
  const url = `${siteOrigin}/tickers/MSFT?utm_source=x_reply`;
  const draft = (text: string, kind: string): ScoutDraft => {
    const full = `${text}\n${url}`;
    return {
      kind,
      subject: "$MSFT",
      text: full,
      url,
      length: xLength(full),
      intent: `https://x.com/intent/post?${new URLSearchParams({ text: full, in_reply_to: "1867000000000000002" })}`,
    };
  };
  const reply = draft("Members of Congress have filed $MSFT trades in the last 90 days, every one as filed:", "activity");
  return {
    accounts: {
      v: 1,
      accounts: [
        {
          username: "example_markets",
          id: "1000000001",
          name: "Example Markets",
          followers: 120_000,
          addedAt: at,
          addedBy: "scout",
          reason: "Posts about congressional trades most weeks.",
          lastSeenAt: at,
          suggestions: 1,
        },
      ],
      removed: [],
    },
    run: {
      v: 1,
      at,
      model: "gemini-3.8-flash",
      postsRead: 42,
      usersRead: 17,
      modelTokens: { input: 21_000, output: 3_000 },
      estCostUsd: estimateCost(42, 17, { input: 21_000, output: 3_000 }),
      queries: [{ label: "congress trading", returned: 42 }],
      candidates: 12,
      suggestions: [
        {
          postId: "1867000000000000002",
          postUrl: postUrl("example_markets", "1867000000000000002"),
          postText: "Members of Congress keep buying $MSFT. Who's next?",
          postedAt: new Date(now.getTime() - 6 * 3_600_000).toISOString(),
          author: { username: "example_markets", name: "Example Markets", followers: 120_000 },
          metrics: { likes: 850, reposts: 120, replies: 64, impressions: 91_000 },
          found: ["$MSFT"],
          why: "A large account asking exactly what the ticker page answers.",
          reply: { ...reply, by: "model" },
          note: null,
          alternatives: [draft("The latest disclosed $MSFT trade in Congress, as filed:", "latest")],
          dismissed: false,
        },
      ],
      accountsAdded: ["example_markets"],
      notes: [],
    },
  };
}
