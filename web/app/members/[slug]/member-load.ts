import { cache } from "react";
import { resolveMemberSlug } from "@/lib/entities";
import { getPoliticianDetail } from "@/lib/queries";

/**
 * Slug → member → whole record, once per request. Shared by the member page
 * (`/members/<slug>`, metadata and body) and its embed
 * (`/embed/members/<slug>`), so both resolve a slug the same way.
 */

export function decodeSlug(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export const loadMember = cache(async (slug: string) => {
  const ref = await resolveMemberSlug(decodeSlug(slug));
  if (!ref) return null;
  const detail = await getPoliticianDetail(ref.name);
  // The aggregate picks the id from an arbitrary row of the group; the
  // resolved one is the id the URL is built on.
  return { ref, detail: detail && { ...detail, bioguide_id: ref.bioguideId ?? detail.bioguide_id } };
});
