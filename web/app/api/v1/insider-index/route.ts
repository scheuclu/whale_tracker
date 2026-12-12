import type { NextRequest } from "next/server";
import { optionsResponse } from "@/lib/api-format";
import { sendJson } from "@/lib/api-route";
import { buildInsiderIndex } from "@/lib/api-v1";

export const dynamic = "force-dynamic";

/** Insiders vs S&P 500: the stocks Form 4 filers bought and sold, as an index against SPY. */
export async function GET(request: NextRequest) {
  return sendJson(request, buildInsiderIndex);
}

export function OPTIONS() {
  return optionsResponse();
}
