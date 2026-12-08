export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getAnalyses } from "@/lib/analyses";
import { getAnalysisPage } from "@/lib/server/analyses";

export async function GET(request?: Request) {
  try {
    // Skip during build time
    if (process.env.NEXT_PHASE === 'phase-production-build') {
      return NextResponse.json([]);
    }

    const params = request ? new URL(request.url).searchParams : undefined;
    if (params && (params.has("limit") || params.has("cursor"))) {
      const rawLimit = params.get("limit") ?? "20";
      const rawCursor = params.get("cursor");
      const limit = Number(rawLimit);
      const cursor = rawCursor === null ? undefined : Number(rawCursor);
      if (
        params.getAll("limit").length > 1 || params.getAll("cursor").length > 1 ||
        !/^[1-9]\d{0,1}$/.test(rawLimit) || limit > 50 ||
        (rawCursor !== null && (!/^[1-9]\d{0,9}$/.test(rawCursor) || cursor > 2147483647))
      ) {
        return NextResponse.json({ error: "Invalid limit or cursor" }, { status: 400 });
      }

      return NextResponse.json(await getAnalysisPage(limit, cursor));
    }

    const analyses = await getAnalyses();
    return NextResponse.json(analyses);
  } catch (error) {
    console.error('Analyses API error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
