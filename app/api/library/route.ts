import { agentErrorResponse } from "@/lib/http";
import { loadPageSummary } from "@/lib/library/content";
import { libraryStats } from "@/lib/workflows/ingestLibrary";

export const runtime = "nodejs";

/** Photo counts by status, photos waiting in the inbox, and why drafting is blocked (if it is). */
export async function GET() {
  try {
    const { libraryProblem } = loadPageSummary();
    return Response.json({ ...libraryStats(), libraryProblem });
  } catch (error) {
    return agentErrorResponse(error, "The library could not be read.");
  }
}
