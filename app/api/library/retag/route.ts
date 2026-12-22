import { AIProviderError } from "@/lib/ai/provider";
import { agentErrorResponse } from "@/lib/http";
import { loadPageSummary } from "@/lib/library/content";
import { libraryStats, retagLibrary } from "@/lib/workflows/ingestLibrary";
import { AgentError } from "@/types/agent";

export const runtime = "nodejs";
// One vision call per photo.
export const maxDuration = 300;

/** Tag photos with tags, strength and capture time, then regroup series. Body: {all?: boolean}. */
export async function POST(request: Request) {
  let all = false;
  try {
    const body = (await request.json()) as { all?: unknown };
    all = body.all === true;
  } catch {
    // No body: only photos that were never tagged this way.
  }
  try {
    // Leave a minute of the 300 s limit for the photo in progress; the client calls again for the rest.
    const report = await retagLibrary(all, undefined, 240_000);
    const { libraryProblem } = loadPageSummary();
    return Response.json({ report, stats: { ...libraryStats(), libraryProblem } });
  } catch (error) {
    if (error instanceof AIProviderError) return agentErrorResponse(new AgentError(error.message, 502), "");
    return agentErrorResponse(error, "The library could not be retagged.");
  }
}
