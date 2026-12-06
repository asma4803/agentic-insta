import { agentErrorResponse } from "@/lib/http";
import { listRuns } from "@/lib/runs/store";

export const runtime = "nodejs";

/** Recent runs (plans, ingests, copy rewrites), newest first, with call counts and tokens. */
export async function GET(request: Request) {
  try {
    const limit = Number(new URL(request.url).searchParams.get("limit") ?? 20);
    return Response.json({ runs: listRuns(Number.isFinite(limit) ? limit : 20) });
  } catch (error) {
    return agentErrorResponse(error, "The run log could not be read.");
  }
}
