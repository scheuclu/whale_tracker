import { BIOGUIDE, SYMBOL } from "./api-format";
import type { SubscriptionBlobBackend } from "./subscription-store";

/**
 * What the reader chat looked up (/admin): per UTC day and across every
 * reader together, how many messages made lookups, how often each data tool
 * ran, and which public members (bioguide id) and tickers those lookups
 * named. In the private Blob store beside the usage counters
 * (lib/chat-usage.ts). Server-only.
 *
 * What is never written, here or anywhere: the question, the answer, who
 * asked (no account key: one file per day for everyone), and any free text
 * the model passed to a tool — `search_site`'s query and `list_trades`'s
 * member name are the reader's words, rephrased, so only the tool's use is
 * counted. An identifier is kept only when it already names a public record
 * by its pattern (`BIOGUIDE`, `SYMBOL`); anything else is dropped, never
 * stored "to be safe". `/privacy#chat` says so; change them together.
 *
 * Files: `chat-topics/<YYYY-MM-DD>.json`, `{ v, day, messages, tools,
 * members, tickers, issuers }`, read-modify-write under the ETag like the
 * usage counters. Files older than `TOPICS_KEEP_DAYS` are deleted by the
 * first write of each day.
 */

export const CHAT_TOPICS_PREFIX = "chat-topics/";
/** About a year, as /privacy says. */
export const TOPICS_KEEP_DAYS = 400;
/** Distinct keys kept per map per day: a bound on the file, not a sample. */
export const TOPICS_MAX_KEYS = 500;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PATH_RE = /^chat-topics\/(\d{4}-\d{2}-\d{2})\.json$/;
const ATTEMPTS = 8;

export type TopicCounts = Record<string, number>;

export type ChatTopicsDay = {
  v: 1;
  day: string;
  /** Messages that made at least one lookup. */
  messages: number;
  /** Tool name → calls. */
  tools: TopicCounts;
  /** Bioguide id → lookups naming that member. */
  members: TopicCounts;
  /** Ticker → congressional lookups naming it. */
  tickers: TopicCounts;
  /** Ticker → Form 4 (insider) lookups naming the issuer: a separate dataset, counted apart. */
  issuers: TopicCounts;
};

export type ToolCall = { name: string; args: Record<string, unknown> };

/** What one message looked up, without a word of what the reader wrote. */
export type MessageTopics = { tools: string[]; members: string[]; tickers: string[]; issuers: string[] };

function id(value: unknown, re: RegExp): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toUpperCase();
  return re.test(v) ? v : null;
}

/**
 * The public identifiers a message's tool calls named. Only arguments that
 * are identifiers by construction are read; free-text arguments are never
 * looked at. Tool names are kept only for the tools the chat offers.
 */
export function topicsOf(calls: ToolCall[], known: ReadonlySet<string>): MessageTopics {
  const out: MessageTopics = { tools: [], members: [], tickers: [], issuers: [] };
  for (const { name, args } of calls) {
    if (!known.has(name)) continue;
    out.tools.push(name);
    const member = id(args.bioguide_id ?? args.member_id, BIOGUIDE);
    if (member && (name === "get_member" || name === "list_trades")) out.members.push(member);
    const symbol = id(args.symbol ?? args.ticker, SYMBOL);
    if (symbol && (name === "get_ticker" || name === "list_trades")) out.tickers.push(symbol);
    if (symbol && name === "get_insider_activity") out.issuers.push(symbol);
  }
  return out;
}

function counts(v: unknown): TopicCounts {
  const out: TopicCounts = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, n] of Object.entries(v as Record<string, unknown>)) {
    if (typeof n === "number" && Number.isFinite(n) && n > 0) out[k] = Math.floor(n);
  }
  return out;
}

export function emptyDay(day: string): ChatTopicsDay {
  return { v: 1, day, messages: 0, tools: {}, members: {}, tickers: {}, issuers: {} };
}

export function parseTopicsDay(body: string | undefined, day: string): ChatTopicsDay {
  if (!body) return emptyDay(day);
  try {
    const r = JSON.parse(body) as Record<string, unknown>;
    if (r.day !== day) return emptyDay(day);
    return {
      v: 1,
      day,
      messages: typeof r.messages === "number" && r.messages > 0 ? Math.floor(r.messages) : 0,
      tools: counts(r.tools),
      members: counts(r.members),
      tickers: counts(r.tickers),
      issuers: counts(r.issuers),
    };
  } catch {
    return emptyDay(day);
  }
}

function bump(map: TopicCounts, keys: string[]): TopicCounts {
  const next = { ...map };
  for (const k of keys) {
    if (k in next) next[k] += 1;
    else if (Object.keys(next).length < TOPICS_MAX_KEYS) next[k] = 1;
  }
  return next;
}

/** One message's lookups added to a day. Pure, for the tests. */
export function addTopics(day: ChatTopicsDay, t: MessageTopics): ChatTopicsDay {
  if (!t.tools.length) return day;
  return {
    ...day,
    messages: day.messages + 1,
    tools: bump(day.tools, t.tools),
    members: bump(day.members, t.members),
    tickers: bump(day.tickers, t.tickers),
    issuers: bump(day.issuers, t.issuers),
  };
}

export function topicsPathname(day: string): string {
  if (!DAY_RE.test(day)) throw new Error("Invalid day");
  return `${CHAT_TOPICS_PREFIX}${day}.json`;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Adds one message's lookups to today's file. Best effort: the caller does
 * not wait on it for the answer, and a collision that outlasts the retries
 * loses that message's count, never the reader's answer.
 */
export async function recordChatTopics(
  backend: SubscriptionBlobBackend,
  topics: MessageTopics,
  now: Date = new Date()
): Promise<void> {
  if (!topics.tools.length) return;
  const day = now.toISOString().slice(0, 10);
  const pathname = topicsPathname(day);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const current = await backend.readByPath(pathname);
    const next = addTopics(parseTopicsDay(current?.body, day), topics);
    if ((await backend.write(pathname, JSON.stringify(next), current?.etag)) === "ok") {
      if (!current) await pruneTopics(backend, now).catch(() => null);
      return;
    }
    await pause(5 + Math.random() * 20 * (attempt + 1));
  }
}

function cutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

/** Deletes the files older than TOPICS_KEEP_DAYS (run by each day's first write). */
export async function pruneTopics(backend: SubscriptionBlobBackend, now: Date = new Date()): Promise<number> {
  const oldest = cutoff(now, TOPICS_KEEP_DAYS);
  let removed = 0;
  for (const blob of await backend.list(CHAT_TOPICS_PREFIX)) {
    const day = PATH_RE.exec(blob.pathname)?.[1];
    if (day && day < oldest) {
      await backend.del(blob.pathname);
      removed++;
    }
  }
  return removed;
}

export type TopicsSummary = {
  days: number;
  from: string;
  messages: number;
  tools: [string, number][];
  members: [string, number][];
  tickers: [string, number][];
  issuers: [string, number][];
};

function top(maps: TopicCounts[], n: number): [string, number][] {
  const sum = new Map<string, number>();
  for (const m of maps) for (const [k, v] of Object.entries(m)) sum.set(k, (sum.get(k) ?? 0) + v);
  return [...sum.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);
}

/** The last `days` UTC days summed, the most looked-up first. Pure, for the tests. */
export function summarizeTopics(files: ChatTopicsDay[], days: number, now: Date, n = 10): TopicsSummary {
  const from = cutoff(now, days - 1);
  const inRange = files.filter((f) => f.day >= from);
  return {
    days,
    from,
    messages: inRange.reduce((s, f) => s + f.messages, 0),
    tools: top(inRange.map((f) => f.tools), 20),
    members: top(inRange.map((f) => f.members), n),
    tickers: top(inRange.map((f) => f.tickers), n),
    issuers: top(inRange.map((f) => f.issuers), n),
  };
}

/** The admin page's read: the last `days` files, summed. */
export async function readChatTopics(
  backend: SubscriptionBlobBackend,
  days = 30,
  now: Date = new Date()
): Promise<TopicsSummary> {
  const from = cutoff(now, days - 1);
  const listed = (await backend.list(CHAT_TOPICS_PREFIX)).filter((b) => {
    const day = PATH_RE.exec(b.pathname)?.[1];
    return !!day && day >= from;
  });
  const files = await Promise.all(
    listed.map(async (b) => {
      const day = PATH_RE.exec(b.pathname)![1];
      const read = await backend.read(b).catch(() => null);
      return parseTopicsDay(read?.body, day);
    })
  );
  return summarizeTopics(files, days, now);
}
