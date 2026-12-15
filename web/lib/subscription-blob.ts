import { BlobNotFoundError, BlobPreconditionFailedError, del, get, head, list, put } from "@vercel/blob";
import { alertsSecret } from "./subscription-token";
import {
  createMemorySubscriptionBackend,
  type ListedSubscriptionBlob,
  type SubscriptionBlobBackend,
} from "./subscription-store";

type Env = Record<string, string | undefined>;

/**
 * The e2e suite's account store: in this process's memory, so the sign-in
 * and dashboard tests run against `next start` with no Blob token. Switched
 * on only by `WHALE_TEST_MEMORY_STORE=1`, and never on Vercel, where `VERCEL`
 * is always set — a stray variable there cannot swap real accounts for an
 * empty map.
 */
export function memoryStoreEnabled(env: Env = process.env): boolean {
  return env.WHALE_TEST_MEMORY_STORE === "1" && !env.VERCEL;
}

// On globalThis, not in a module variable: Next bundles route handlers and
// pages separately, and each bundle would otherwise hold its own empty map.
const MEMORY_KEY = Symbol.for("whale.memorySubscriptionBackend");
type WithMemory = typeof globalThis & { [MEMORY_KEY]?: SubscriptionBlobBackend };

export function blobStoreConfigured(env: Env = process.env): boolean {
  return memoryStoreEnabled(env) || Boolean(env.BLOB_STORE_ID?.trim() || env.BLOB_READ_WRITE_TOKEN?.trim());
}

export function subscriptionsConfigured(env: Env = process.env): boolean {
  return blobStoreConfigured(env) && alertsSecret(env) !== null;
}

const ACCESS = "private" as const;

export const vercelSubscriptionBackend: SubscriptionBlobBackend = {
  async list(prefix) {
    const out: ListedSubscriptionBlob[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix, cursor, limit: 1000 });
      for (const b of page.blobs) out.push({ pathname: b.pathname, url: b.url });
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return out;
  },

  async read(blob) {
    const res = await get(blob.url, { access: ACCESS, useCache: false });
    if (!res || res.statusCode !== 200) return null;
    return { body: await new Response(res.stream).text(), etag: res.blob.etag };
  },

  async readByPath(pathname) {
    // Every read-modify-write starts here, so the ETag is the store's own,
    // from head(): the one `put`'s ifMatch is compared with, and the one
    // Vercel's docs pass to it. The download response carries its own ETag
    // header, which is not guaranteed to be that value: on 2026-12-15 the
    // reply scout's update of accounts.json (several KB) failed eight
    // attempts in a row on a precondition nothing else was writing, and the
    // run was lost. head() before get(): if the blob changes in between,
    // the body is newer than the ETag and the write is refused and retried,
    // never applied over a version it did not read.
    let etag: string;
    try {
      etag = (await head(pathname)).etag;
    } catch (err) {
      if (err instanceof BlobNotFoundError) return null;
      throw err;
    }
    const res = await get(pathname, { access: ACCESS, useCache: false });
    if (!res || res.statusCode !== 200) return null;
    return { body: await new Response(res.stream).text(), etag };
  },

  async write(pathname, body, ifMatch) {
    try {
      await put(pathname, body, {
        access: ACCESS,
        contentType: "application/json",
        addRandomSuffix: false,
        allowOverwrite: true,
        ...(ifMatch ? { ifMatch } : {}),
      });
      return "ok";
    } catch (err) {
      if (err instanceof BlobPreconditionFailedError) return "conflict";
      throw err;
    }
  },

  async del(pathname) {
    try {
      await del(pathname);
    } catch {
      /* already absent */
    }
  },
};

export function subscriptionBackend(env: Env = process.env): SubscriptionBlobBackend | null {
  if (memoryStoreEnabled(env)) return ((globalThis as WithMemory)[MEMORY_KEY] ??= createMemorySubscriptionBackend());
  return blobStoreConfigured(env) ? vercelSubscriptionBackend : null;
}
