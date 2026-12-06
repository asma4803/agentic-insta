import { agentErrorResponse } from "@/lib/http";
import { loadPageSummary } from "@/lib/library/content";
import { ingestLibrary, libraryStats } from "@/lib/workflows/ingestLibrary";

export const runtime = "nodejs";
// One vision call per new photo; a large inbox takes a while.
export const maxDuration = 300;

export async function POST() {
  try {
    const report = await ingestLibrary();
    const { libraryProblem } = loadPageSummary();
    return Response.json({ report, stats: { ...libraryStats(), libraryProblem } });
  } catch (error) {
    return agentErrorResponse(error, "The inbox could not be ingested.");
  }
}
