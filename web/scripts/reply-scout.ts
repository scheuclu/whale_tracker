/**
 * The reply scout's CLI (lib/reply-scout.ts), run by
 * `.github/workflows/reply-scout.yml`:
 *
 *   cd web && node --experimental-strip-types --import ./lib/resolve-ts.mjs scripts/reply-scout.ts [flags]
 *
 *   --dry-run       read and write nothing to the store; print the run
 *   --force         run even if the last run was under 12 hours ago
 *   --verbose       print the suggestions in full (never in CI: its log is public)
 *   --max-posts N   posts read at most (default 40; X bills each)
 *   --min-likes N   the topic searches' min_likes (default 25)
 *   --fixture F     answer every search with the X response in file F (no X call):
 *                   its `data` are the posts, its `includes.users` the authors
 *   --no-model      skip the model even with a key (the data drafts only)
 *
 * Env: X_API_KEY / X_API_SECRET (app-only bearer token for search),
 * GEMINI_API_KEY (the pipeline's key; optional: without it the data drafts only),
 * BLOB_READ_WRITE_TOKEN (the store; optional only with --dry-run),
 * NEXT_PUBLIC_SITE_URL (the links in the replies), TELEGRAM_BOT_TOKEN /
 * TELEGRAM_CHAT_ID (optional: each run's drafts go to the operator's chat).
 * Prints counts only unless --verbose.
 */

import { readFileSync } from "node:fs";
import { telegramMessages, type ScoutQuery } from "../lib/reply-scout";
import { geminiScoutModel, SCOUT_MODEL } from "../lib/reply-scout-model";
import { DEFAULT_MAX_POSTS, DEFAULT_MIN_LIKES, runScout, SearchStop, type LookupFn, type SearchFn } from "../lib/reply-scout-run";
import { siteUrl } from "../lib/site";
import { vercelSubscriptionBackend } from "../lib/subscription-blob";

const SEARCH_URL = "https://api.x.com/2/tweets/search/recent";
const USERS_URL = "https://api.x.com/2/users";
const TOKEN_URL = "https://api.x.com/oauth2/token";
const UA = "FatCatWatch-reply-scout/1.0";

type Flags = {
  dryRun: boolean;
  force: boolean;
  verbose: boolean;
  noModel: boolean;
  maxPosts: number;
  minLikes: number;
  fixture: string | null;
};

function flags(argv: string[]): Flags {
  const f: Flags = {
    dryRun: false,
    force: false,
    verbose: false,
    noModel: false,
    maxPosts: DEFAULT_MAX_POSTS,
    minLikes: DEFAULT_MIN_LIKES,
    fixture: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--dry-run") f.dryRun = true;
    else if (a === "--force") f.force = true;
    else if (a === "--verbose") f.verbose = true;
    else if (a === "--no-model") f.noModel = true;
    else if (a === "--max-posts") f.maxPosts = Number(value());
    else if (a === "--min-likes") f.minLikes = Number(value());
    else if (a === "--fixture") f.fixture = value();
    else throw new Error(`Unknown flag ${a}`);
  }
  if (!Number.isInteger(f.maxPosts) || f.maxPosts < 10 || f.maxPosts > 1000) throw new Error("--max-posts must be 10–1000");
  if (!Number.isInteger(f.minLikes) || f.minLikes < 1) throw new Error("--min-likes must be a positive integer");
  return f;
}

const env = (name: string) => process.env[name]?.trim() || null;

/** X's app-only bearer token, from the app's consumer key and secret. */
async function bearer(key: string, secret: string): Promise<string> {
  const basic = Buffer.from(`${encodeURIComponent(key)}:${encodeURIComponent(secret)}`).toString("base64");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      "User-Agent": UA,
    },
    body: "grant_type=client_credentials",
  });
  const body = (await res.json().catch(() => null)) as { token_type?: string; access_token?: string } | null;
  if (!res.ok || body?.token_type?.toLowerCase() !== "bearer" || !body.access_token) {
    throw new Error(`X refused the app token (HTTP ${res.status}).`);
  }
  return body.access_token;
}

/**
 * One GET. An error names the status and X's title only: its detail can
 * quote the query, which holds the listed handles, and the CI log is public.
 */
async function xGet(token: string, url: string, params: URLSearchParams): Promise<unknown> {
  const res = await fetch(`${url}?${params}`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": UA } });
  if ([401, 402, 403, 429].includes(res.status)) throw new SearchStop(`HTTP ${res.status}`);
  if (!res.ok) {
    const b = (await res.json().catch(() => null)) as { title?: unknown } | null;
    throw new Error(`HTTP ${res.status}${typeof b?.title === "string" ? ` (${b.title.slice(0, 80)})` : ""}`);
  }
  return res.json();
}

/** One page of recent search: the posts only. Their authors would come back with `expansions`, all of them, every time. */
function xSearch(token: string): SearchFn {
  return async (q: ScoutQuery, { maxResults, startTime }) => {
    const params = new URLSearchParams({
      query: q.query,
      max_results: String(maxResults),
      start_time: startTime,
      sort_order: q.sort,
      "tweet.fields": "created_at,public_metrics,lang,reply_settings,author_id,note_tweet",
    });
    return xGet(token, SEARCH_URL, params);
  };
}

/** The profiles of the authors the scout does not remember. */
function xLookup(token: string): LookupFn {
  return (ids) =>
    xGet(token, USERS_URL, new URLSearchParams({ ids: ids.join(","), "user.fields": "username,name,public_metrics,description,protected" }));
}

async function telegram(text: string): Promise<boolean> {
  const token = env("TELEGRAM_BOT_TOKEN");
  const chat = env("TELEGRAM_CHAT_ID");
  if (!token || !chat) return false;
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  if (!res.ok) console.log(`::warning::Telegram did not take a message (HTTP ${res.status}).`);
  return res.ok;
}

async function main() {
  const f = flags(process.argv.slice(2));
  const log = (line: string) => console.log(line);

  const blob = env("BLOB_READ_WRITE_TOKEN");
  if (!blob && !f.dryRun) throw new Error("BLOB_READ_WRITE_TOKEN is not set: the scout has nowhere to keep its list and runs.");
  if (!f.dryRun && siteUrl().startsWith("http://localhost")) {
    throw new Error("NEXT_PUBLIC_SITE_URL is not set: the replies would link to localhost.");
  }

  let search: SearchFn;
  let lookup: LookupFn;
  if (f.fixture) {
    const fixture = JSON.parse(readFileSync(f.fixture, "utf8")) as { includes?: { users?: { id?: string }[] } };
    search = async () => fixture;
    lookup = async (ids) => ({ data: (fixture.includes?.users ?? []).filter((u) => u.id && ids.includes(u.id)) });
  } else {
    const key = env("X_API_KEY");
    const secret = env("X_API_SECRET");
    if (!key || !secret) throw new Error("X_API_KEY / X_API_SECRET are not set.");
    const token = await bearer(key, secret);
    search = xSearch(token);
    lookup = xLookup(token);
  }

  const geminiKey = env("GEMINI_API_KEY");
  const useModel = !f.noModel && geminiKey !== null;
  if (!useModel && !f.noModel) console.log("::warning::GEMINI_API_KEY is not set: the data drafts only, and no new accounts.");

  const result = await runScout({
    backend: blob ? vercelSubscriptionBackend : null,
    search,
    lookup,
    model: useModel ? geminiScoutModel({ apiKey: geminiKey! }) : null,
    modelName: useModel ? SCOUT_MODEL : null,
    now: new Date(),
    log,
    dryRun: f.dryRun,
    force: f.force,
    maxPosts: f.maxPosts,
    minLikes: f.minLikes,
  });

  if (result.skipped) {
    log(`Not due: ${result.skipped}. Use --force to run anyway.`);
    return;
  }
  const run = result.run!;
  for (const note of run.notes) log(`note: ${note}`);
  if (f.verbose) {
    for (const s of run.suggestions) {
      log("");
      log(`@${s.author.username} (${s.author.followers} followers) ${s.postUrl}`);
      log(`  post: ${s.postText.replace(/\s+/g, " ").slice(0, 200)}`);
      log(`  why: ${s.why}`);
      log(`  reply (${s.reply.by}, ${s.reply.length}/280): ${s.reply.text.replace(/\n/g, " ⏎ ")}`);
      if (s.note) log(`  note: ${s.note}`);
    }
    if (run.accountsAdded.length) log(`\naccounts ${f.dryRun ? "it would add" : "added"}: ${run.accountsAdded.join(", ")}`);
  }
  if (!f.dryRun) {
    // The day's drafts in the operator's chat, every run (an empty or refused
    // run says so). Only counts go to this log: it is public.
    const messages = telegramMessages(run, `${siteUrl()}/admin#reply-scout`);
    let sent = 0;
    for (const message of messages) {
      if (await telegram(message).catch(() => false)) sent++;
    }
    log(`telegram: ${sent} of ${messages.length} messages sent`);
  }
}

main().catch((e) => {
  console.error(`reply-scout: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
