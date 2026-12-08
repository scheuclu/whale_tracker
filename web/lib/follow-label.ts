import { getDb } from "./db";
import { resolveMemberBioguide } from "./entities";
import { getInsiderName } from "./insider-people";
import { CONGRESS_FEED, CONGRESS_FEED_LABEL, type FollowTarget } from "./notify";

/**
 * The name an "Email me" follow goes by in its confirmation email and page,
 * read from the database: a member's name, an insider's filed name, or the
 * symbol of a ticker someone has traded. Null when the site has no page for
 * it, so the form cannot follow, or put in an email, anything made up. The
 * front page's feed has a fixed name.
 */
export async function followLabel(t: FollowTarget): Promise<string | null> {
  if (t.kind === "feed") return t.id === CONGRESS_FEED.id ? CONGRESS_FEED_LABEL : null;
  if (t.kind === "member") return (await resolveMemberBioguide(t.id))?.name ?? null;
  if (t.kind === "insider") return getInsiderName(t.id);
  const db = await getDb();
  const row = db
    .prepare(
      `SELECT 1 FROM transactions WHERE ticker = ?
       UNION ALL SELECT 1 FROM insider_filings WHERE ticker = ?
       LIMIT 1`
    )
    .get(t.id, t.id);
  return row ? t.id : null;
}
