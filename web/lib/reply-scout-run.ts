import { getDb } from "./db";
import { COUNTED, TRANSCRIBED } from "./queries";
import { AMBIGUOUS_SURNAMES, replyDrafts, replyIntent, xLength } from "./reply-drafts";
import {
  answerable,
  applyVerdicts,
  checkReply,
  discoveryQueries,
  due,
  emptyAccounts,
  estimateCost,
  listRuns,
  LOOKUP_FAILED,
  MAX_POST_AGE_HOURS,
  MAX_SUGGESTIONS,
  parseSearch,
  parseUsers,
  pickCandidates,
  postUrl,
  readAccounts,
  readKnownAuthors,
  readRun,
  rememberAuthors,
  touchAccounts,
  trackedQueries,
  updateAccounts,
  writeRun,
  type AccountVerdict,
  type Candidate,
  type ScoutAuthor,
  type ScoutDraft,
  type ScoutPost,
  type ScoutQuery,
  type ScoutRun,
  type ScoutSuggestion,
  type ScoutTopics,
} from "./reply-scout";
import type { ModelCandidate, ModelPick, ScoutModel } from "./reply-scout-model";
import type { SubscriptionBlobBackend } from "./subscription-store";

/**
 * One run of the reply scout (lib/reply-scout.ts), with every outside
 * service passed in so the tests can run it against a fixture: X search,
 * the model, the Blob store. `scripts/reply-scout.ts` wires the real ones.
 *
 * Bounded on purpose, since X bills every post and every author it returns:
 * at most `maxPosts` posts a run (the listed accounts first, then the topic
 * searches, one page each), only posts since the last run and at most two
 * days old, one model call. A search returns posts only; the authors not
 * looked up in the last `AUTHOR_KEEP_DAYS` are asked for once, together.
 */

/** Thrown by a search to stop the run's other searches (401, 402 credits spent, 429). */
export class SearchStop extends Error {}

/**
 * A run that read nothing because its searches failed (credits spent, a bad
 * key, an outage). It is stored, so /admin says why, but it is not "the last
 * run": neither the 40-hour wait nor the next run's search window starts
 * from it. On 2026-12-17 a scheduled run refused with 402 two hours before
 * the top-up made the forced run after it search two hours of posts (6
 * posts, 1 suggestion) instead of two days. The same goes for a run that
 * could not look up its posts' authors and so suggested nothing.
 */
export function readNothing(run: ScoutRun): boolean {
  if (run.suggestions.length === 0 && run.notes.some((n) => LOOKUP_FAILED.test(n))) return true;
  return run.postsRead === 0 && run.notes.some((n) => /^Search “.*” failed:/.test(n));
}

export type SearchFn = (q: ScoutQuery, opts: { maxResults: number; startTime: string }) => Promise<unknown>;

/** The profiles of up to `LOOKUP_BATCH` authors by id, as X's `GET /2/users` answers. */
export type LookupFn = (ids: string[]) => Promise<unknown>;
/** X's limit on ids in one users request. */
export const LOOKUP_BATCH = 100;

export type ScoutDeps = {
  /** Null only for a dry run without a Blob token: no list, no history. */
  backend: SubscriptionBlobBackend | null;
  search: SearchFn;
  lookup: LookupFn;
  /** Null without GEMINI_API_KEY: the data drafts, ranked by engagement, and no new accounts. */
  model: ScoutModel | null;
  modelName: string | null;
  now: Date;
  log: (line: string) => void;
  dryRun?: boolean;
  /** Run even if the last run was under `MIN_HOURS_BETWEEN_RUNS` ago. */
  force?: boolean;
  /** Posts read per run at most (X bills each). */
  maxPosts?: number;
  /** The topic searches' `min_likes:`. */
  minLikes?: number;
};

/**
 * At most $0.20 of posts a run (X bills $0.005 each), plus $0.01 for each
 * author not looked up in the last `AUTHOR_KEEP_DAYS`: the operator posts
 * by hand since 2026-12-17, and the credits go to reading.
 */
export const DEFAULT_MAX_POSTS = 40;
export const DEFAULT_MIN_LIKES = 25;
/** A filing first seen this many days back still has people posting about it. */
export const FRESH_FILING_DAYS = 3;

function memberTerm(first: string | null, last: string | null): string | null {
  if (!last) return null;
  const l = last.trim();
  if (!/^[A-Za-z' -]{2,}$/.test(l)) return null;
  // An ambiguous surname (lib/reply-drafts.ts) is searched by full name.
  if (l.length >= 5 && !AMBIGUOUS_SURNAMES.has(l.toLowerCase()) && !/\s/.test(l)) return l;
  const f = (first ?? "").trim().split(/\s+/)[0];
  return f ? `"${f} ${l}"` : null;
}

/**
 * What to search for besides the listed accounts: the members whose filings
 * came in since a few days before the last run (what people are posting
 * about now: Pelosi's one-row filing of 2026-12-11 was news and matched no
 * other rule), then those with the most trades in filings of the last three
 * weeks and the last year, and the tickers the most members traded in the
 * last month's filings.
 */
export async function scoutTopics(now: Date): Promise<ScoutTopics> {
  const db = await getDb();
  const since = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const members = (days: number, limit: number) =>
    db
      .prepare(
        `SELECT p.first AS first, p.last AS last, COUNT(*) AS n
         FROM transactions t JOIN filings f ON f.id = t.filing_id JOIN politicians p ON p.id = t.politician_id
         WHERE f.status IN ${COUNTED} AND f.filing_date >= ?
         GROUP BY p.id ORDER BY n DESC LIMIT ?`
      )
      .all(since(days), limit) as { first: string | null; last: string | null }[];
  const fresh = db
    .prepare(
      `SELECT p.first AS first, p.last AS last, MAX(f.first_seen_at) AS seen
       FROM filings f JOIN politicians p ON p.id = f.politician_id
       WHERE f.status IN ${COUNTED} AND f.first_seen_at >= ? AND f.first_seen_at <= ?
       GROUP BY p.id ORDER BY seen DESC LIMIT 10`
    )
    .all(new Date(now.getTime() - FRESH_FILING_DAYS * 86_400_000).toISOString(), now.toISOString()) as {
    first: string | null;
    last: string | null;
  }[];
  const terms: string[] = [];
  for (const m of [...fresh, ...members(21, 10), ...members(365, 10)]) {
    const t = memberTerm(m.first, m.last);
    if (t && !terms.includes(t)) terms.push(t);
  }
  const tickers = (
    db
      .prepare(
        `SELECT t.ticker AS ticker
         FROM transactions t JOIN filings f ON f.id = t.filing_id
         WHERE f.status IN ${COUNTED} AND f.filing_date >= ? AND NOT (${TRANSCRIBED})
           AND t.ticker IS NOT NULL AND t.ticker != '' AND t.asset_type IN ('ST','EF','ET')
         GROUP BY t.ticker ORDER BY COUNT(DISTINCT t.politician_id) DESC, COUNT(*) DESC LIMIT 10`
      )
      .all(since(30)) as { ticker: string }[]
  ).map((r) => r.ticker.toUpperCase());
  return { members: terms, tickers };
}

/** X wants RFC 3339 without milliseconds, within the last 7 days. */
function startTime(lastRunAt: string | null, now: Date): string {
  const floor = now.getTime() - MAX_POST_AGE_HOURS * 3_600_000;
  const last = lastRunAt ? Date.parse(lastRunAt) : NaN;
  const t = Number.isFinite(last) ? Math.max(floor, last) : floor;
  return new Date(Math.min(t, now.getTime() - 60_000)).toISOString().replace(/\.\d{3}Z$/, "Z");
}

type Grounded = { c: Candidate; url: string; found: string[]; drafts: ScoutDraft[] };

function toModel(g: Grounded, now: Date): ModelCandidate {
  return {
    postId: g.c.post.id,
    author: {
      username: g.c.author.username,
      name: g.c.author.name,
      followers: g.c.author.followers,
      description: g.c.author.description,
      tracked: g.c.tracked,
    },
    postedHoursAgo: Math.max(0, Math.round((now.getTime() - Date.parse(g.c.post.createdAt)) / 3_600_000)),
    metrics: { likes: g.c.post.likes, reposts: g.c.post.reposts, replies: g.c.post.replies, impressions: g.c.post.impressions },
    text: g.c.post.text,
    found: g.found,
    facts: g.drafts.map((d) => ({ kind: d.kind, subject: d.subject, text: d.text, url: d.url })),
  };
}

function tickersOf(g: Grounded): string[] {
  const out = new Set<string>();
  for (const f of g.found) if (f.startsWith("$")) out.add(f.slice(1).toUpperCase());
  for (const d of g.drafts) for (const m of d.text.matchAll(/\$([A-Z][A-Z.]{0,7})/g)) out.add(m[1]);
  return [...out];
}

function suggestion(g: Grounded, why: string, reply: ScoutSuggestion["reply"], note: string | null): ScoutSuggestion {
  const p = g.c.post;
  return {
    postId: p.id,
    postUrl: g.url,
    postText: p.text.slice(0, 1200),
    postedAt: p.createdAt,
    author: { username: g.c.author.username, name: g.c.author.name, followers: g.c.author.followers },
    metrics: { likes: p.likes, reposts: p.reposts, replies: p.replies, impressions: p.impressions },
    found: g.found,
    why,
    reply,
    note,
    alternatives: g.drafts.filter((d) => d.text !== reply.text),
    dismissed: false,
  };
}

/** The model's picks, each reply checked; one that fails is replaced by the data draft and the reason kept. */
function fromPicks(picks: ModelPick[], grounded: Grounded[]): ScoutSuggestion[] {
  const out: ScoutSuggestion[] = [];
  const authors = new Set<string>();
  for (const p of picks) {
    if (out.length >= MAX_SUGGESTIONS) break;
    const g = grounded.find((x) => x.c.post.id === p.postId);
    if (!g || authors.has(g.c.author.id) || out.some((s) => s.postId === p.postId)) continue;
    authors.add(g.c.author.id);
    const reason = checkReply(p.reply, p.link, {
      links: g.drafts.map((d) => d.url),
      texts: g.drafts.map((d) => d.text),
      tickers: tickersOf(g),
    });
    if (!reason) {
      const text = `${p.reply.trim()}\n${p.link}`;
      const basis = g.drafts.find((d) => d.url === p.link);
      out.push(
        suggestion(
          g,
          p.why,
          {
            kind: basis?.kind ?? "reply",
            subject: basis?.subject ?? g.found[0] ?? "",
            text,
            url: p.link,
            length: xLength(text),
            intent: replyIntent(text, p.postId),
            by: "model",
          },
          null
        )
      );
    } else {
      const d = g.drafts.find((x) => x.url === p.link) ?? g.drafts[0];
      out.push(suggestion(g, p.why, { ...d, by: "data" }, `The model's draft was set aside (${reason}); this one is from the data.`));
    }
  }
  return out;
}

/** Without a model: the most engaged posts that name something, with their first data draft. */
function fromData(grounded: Grounded[]): ScoutSuggestion[] {
  const named = grounded.filter((g) => g.found.length > 0);
  const pool = named.length ? named : grounded;
  const out: ScoutSuggestion[] = [];
  const authors = new Set<string>();
  const used = new Set<string>();
  for (const g of pool) {
    if (out.length >= MAX_SUGGESTIONS) break;
    if (authors.has(g.c.author.id)) continue;
    // Three posts on one story would get one draft three times: each draft once a run.
    const draft = g.drafts.find((d) => !used.has(d.text));
    if (!draft) continue;
    authors.add(g.c.author.id);
    used.add(draft.text);
    const why = g.found.length
      ? `Among the most engaged posts naming ${g.found.join(", ")}.`
      : "Among the most engaged posts on the subject.";
    out.push(suggestion(g, why, { ...draft, by: "data" }, null));
  }
  return out;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export type ScoutResult = { run: ScoutRun | null; pathname: string | null; skipped: string | null };

export async function runScout(deps: ScoutDeps): Promise<ScoutResult> {
  const { backend, now, log } = deps;
  const maxPosts = Math.max(10, Math.floor(deps.maxPosts ?? DEFAULT_MAX_POSTS));
  const store = backend ? await readAccounts(backend) : emptyAccounts();
  const runPaths = backend ? await listRuns(backend) : [];
  const history = backend
    ? (await Promise.all(runPaths.map((p) => readRun(backend, p)))).filter((r): r is ScoutRun => r !== null)
    : [];
  const last = history.find((r) => !readNothing(r)) ?? null;
  if (!deps.force && last && !due(last.at, now)) {
    return { run: null, pathname: null, skipped: `the last run was at ${last.at}` };
  }
  const seen = new Set(history.flatMap((r) => r.suggestions.map((s) => s.postId)));

  /* Search: the listed accounts first, then the topics, within the budget. */
  const topics = await scoutTopics(now);
  const queries = [...trackedQueries(store.accounts), ...discoveryQueries(topics, deps.minLikes ?? DEFAULT_MIN_LIKES)];
  const since = startTime(last?.at ?? null, now);
  const posts = new Map<string, ScoutPost>();
  const queryLog: ScoutRun["queries"] = [];
  const notes: string[] = [];
  let budget = maxPosts;
  for (let i = 0; i < queries.length; i++) {
    const q = queries[i];
    if (budget < 10) {
      notes.push(`${queries.length - i} of ${queries.length} searches skipped: the run's ${maxPosts}-post budget was spent.`);
      break;
    }
    const maxResults = Math.min(100, Math.max(10, Math.floor(budget / (queries.length - i))));
    try {
      const page = parseSearch(await deps.search(q, { maxResults, startTime: since }), q.label);
      for (const p of page) if (!posts.has(p.id)) posts.set(p.id, p);
      budget -= page.length;
      queryLog.push({ label: q.label, returned: page.length });
    } catch (e) {
      queryLog.push({ label: q.label, returned: 0 });
      notes.push(`Search “${q.label}” failed: ${message(e)}`);
      if (e instanceof SearchStop) break;
    }
  }
  log(`searched: ${queryLog.length} of ${queries.length} queries, ${posts.size} posts`);

  /* Who wrote them: the remembered authors, and X for the rest. */
  const wrote = new Set([...posts.values()].map((p) => p.authorId));
  const authors = new Map<string, ScoutAuthor>();
  try {
    const known = backend ? await readKnownAuthors(backend, now) : [];
    for (const { at: _at, ...a } of known) if (wrote.has(a.id)) authors.set(a.id, a);
  } catch (e) {
    notes.push(`The remembered authors could not be read (${message(e)}); X was asked for all of them.`);
  }
  const remembered = authors.size;
  const unknown = [
    ...new Set([...posts.values()].filter((p) => !authors.has(p.authorId) && answerable(p, { now, seen })).map((p) => p.authorId)),
  ];
  const lookedUp: ScoutAuthor[] = [];
  for (let i = 0; i < unknown.length; i += LOOKUP_BATCH) {
    try {
      lookedUp.push(...parseUsers(await deps.lookup(unknown.slice(i, i + LOOKUP_BATCH))));
    } catch (e) {
      const left = unknown.length - i;
      notes.push(`Looking up ${left} ${left === 1 ? "author" : "authors"} failed: ${message(e)}`);
      break;
    }
  }
  for (const a of lookedUp) authors.set(a.id, a);
  log(`authors: ${remembered} remembered, ${lookedUp.length} looked up`);
  if (backend && !deps.dryRun && lookedUp.length) {
    // Paid for, so kept now: nothing that fails later in the run loses them.
    try {
      await rememberAuthors(backend, lookedUp, now);
    } catch (e) {
      notes.push(`The authors looked up were not remembered (${message(e)}); X is asked again next time.`);
    }
  }

  /* The candidates, each grounded in the site's own figures. */
  const authorList = [...authors.values()];
  const candidates = pickCandidates([...posts.values()], authorList, { now, seen, tracked: store.accounts });
  const grounded: Grounded[] = [];
  for (const c of candidates) {
    const url = postUrl(c.author.username, c.post.id);
    const r = await replyDrafts(`${c.post.text}\n${url}`).catch(() => null);
    if (!r || !r.drafts.length) continue;
    grounded.push({
      c,
      url,
      found: r.found,
      drafts: r.drafts.map((d) => ({ kind: d.kind, subject: d.subject, text: d.text, url: d.url, length: d.length, intent: d.intent })),
    });
  }
  log(`candidates: ${candidates.length}, with drafts from the data: ${grounded.length}`);

  /* The model picks and writes; without it, or if it fails, the data drafts. */
  let suggestions: ScoutSuggestion[] = [];
  let verdicts: AccountVerdict[] = [];
  let tokens: ScoutRun["modelTokens"] = null;
  let modelName: string | null = null;
  if (deps.model && grounded.length) {
    try {
      const out = await deps.model(grounded.map((g) => toModel(g, now)));
      tokens = out.tokens;
      modelName = deps.modelName;
      suggestions = fromPicks(out.picks, grounded);
      const batch = new Set(grounded.map((g) => g.c.author.username.toLowerCase()));
      verdicts = out.accounts.filter((v) => batch.has(v.username.toLowerCase()));
      log(`model: ${out.picks.length} picks, ${suggestions.filter((s) => s.reply.by === "data").length} replaced by the data draft`);
    } catch (e) {
      notes.push(`The model call failed (${message(e)}); these are the data drafts.`);
      suggestions = fromData(grounded);
    }
  } else {
    if (!deps.model) notes.push("No model key: the most engaged posts with their data drafts, and no new accounts.");
    suggestions = fromData(grounded);
  }

  /* The account list: what the run saw, and the authors worth checking again. */
  let added: string[] = [];
  const suggested = suggestions.map((s) => s.author.username);
  const apply = (s: typeof store) => applyVerdicts(touchAccounts(s, authorList, [...posts.values()], suggested, now), verdicts, authorList, now);
  if (backend && !deps.dryRun) {
    // The suggestions are the run's product: a list that cannot be updated
    // is a note on the run, never the reason it is lost (2026-12-15).
    try {
      await updateAccounts(backend, (s) => {
        const r = apply(s);
        added = r.added;
        return r.store;
      });
    } catch (e) {
      added = [];
      notes.push(`The account list was not updated (${message(e)}); the next run tries again.`);
      log(`account list not updated: ${message(e)}`);
    }
  } else {
    // A dry run says whom it would add, and stores nothing.
    added = apply(store).added;
  }

  const run: ScoutRun = {
    v: 1,
    at: now.toISOString(),
    model: modelName,
    postsRead: posts.size,
    usersRead: lookedUp.length,
    modelTokens: tokens,
    estCostUsd: estimateCost(posts.size, lookedUp.length, tokens),
    queries: queryLog,
    candidates: grounded.length,
    suggestions,
    accountsAdded: added,
    notes,
  };
  const pathname = backend && !deps.dryRun ? await writeRun(backend, run) : null;
  log(`suggestions: ${suggestions.length}, accounts ${deps.dryRun ? "it would add" : "added"}: ${added.length}, estimated cost: $${run.estCostUsd.toFixed(2)}`);
  return { run, pathname, skipped: null };
}
