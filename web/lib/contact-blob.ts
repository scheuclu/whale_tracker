import { BlobPreconditionFailedError, del, get, list, put } from "@vercel/blob";

import { contactIpSalt } from "./contact-ip";
import { createMemoryContactBackend, type BlobBackend, type ListedBlob } from "./contact-store";
import { blobStoreConfigured, memoryStoreEnabled, vercelSubscriptionBackend } from "./subscription-blob";

/**
 * The contact store on the site's **private** Vercel Blob store: the one
 * that already holds accounts (lib/subscription-blob.ts), under its own
 * `contact/` prefix, so the feature needs no second store. Server-only.
 *
 * Credentials are the SDK's own resolution: on Vercel, the connected store's
 * `BLOB_STORE_ID` plus the deployment's rotating OIDC token; elsewhere a
 * `BLOB_READ_WRITE_TOKEN`. Every call is `access: "private"`: nothing in the
 * store has a public URL, and the URLs `list` returns stay on the server.
 *
 * Under the e2e suite's `WHALE_TEST_MEMORY_STORE=1` (refused whenever
 * `VERCEL` is set: `memoryStoreEnabled`) messages live in this process's
 * memory instead, as the accounts do.
 */

type Env = Record<string, string | undefined>;

// On globalThis: the pages and their server actions may be bundled apart,
// and each bundle would otherwise hold its own empty map.
const MEMORY_KEY = Symbol.for("whale.memoryContactBackend");
type WithMemory = typeof globalThis & { [MEMORY_KEY]?: BlobBackend };

/**
 * The form is offered only when it can work: a store to write to and a key
 * for the IP hash (without one the rate limit would be skipped or store a
 * reversible hash). Otherwise the page says it is temporarily unavailable
 * rather than accepting a message it would lose.
 */
export function contactConfigured(env: Env = process.env): boolean {
  return blobStoreConfigured(env) && contactIpSalt(env) !== null;
}

const ACCESS = "private" as const;

export const vercelBlobBackend: BlobBackend = {
  async list(prefix) {
    const out: ListedBlob[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix, cursor, limit: 1000 });
      for (const b of page.blobs) out.push({ pathname: b.pathname, url: b.url });
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return out;
  },

  async read(blob) {
    // useCache: false — a read right after a write must see that write.
    const res = await get(blob.url, { access: ACCESS, useCache: false });
    if (!res || res.statusCode !== 200) return null;
    return { body: await new Response(res.stream).text() };
  },

  // The accounts' own read-modify-write read: its ETag comes from head(),
  // the value ifMatch is compared with, not from the download response.
  readForUpdate: (pathname) => vercelSubscriptionBackend.readByPath(pathname),

  async create(pathname, body) {
    await put(pathname, body, {
      access: ACCESS,
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: false,
    });
  },

  async replace(pathname, body, ifMatch) {
    try {
      await put(pathname, body, { access: ACCESS, contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, ifMatch });
      return "ok";
    } catch (err) {
      if (err instanceof BlobPreconditionFailedError) return "conflict";
      throw err;
    }
  },

  async del(pathname) {
    await del(pathname);
  },
};

/** The backend, or null when no store is connected. */
export function contactBackend(env: Env = process.env): BlobBackend | null {
  if (memoryStoreEnabled(env)) return ((globalThis as WithMemory)[MEMORY_KEY] ??= createMemoryContactBackend());
  return blobStoreConfigured(env) ? vercelBlobBackend : null;
}
