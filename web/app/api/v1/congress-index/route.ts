import type { NextRequest } from "next/server";
import { optionsResponse } from "@/lib/api-format";
import { sendJson } from "@/lib/api-route";
import { buildCongressIndex } from "@/lib/api-v1";

export const dynamic = "force-dynamic";

/** Congress vs S&P 500: the stocks members bought and sold, as an index against SPY. */
export async function GET(request: NextRequest) {
  return sendJson(request, buildCongressIndex);
}

export function OPTIONS() {
  return optionsResponse();
}
