"use client";

import { Analytics } from "@vercel/analytics/next";
import { analyticsBeforeSend } from "@/lib/analytics-filter";

/**
 * Vercel Web Analytics with automated browsers filtered out in the browser
 * (lib/analytics-filter.ts). A client component because `beforeSend` is a
 * function, which a server component cannot pass as a prop.
 */
export function SiteAnalytics() {
  return <Analytics beforeSend={analyticsBeforeSend} />;
}
