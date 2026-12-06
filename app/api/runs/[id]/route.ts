import { agentErrorResponse, jsonError } from "@/lib/http";
import { getRun } from "@/lib/runs/store";

export const runtime = "nodejs";

/** One run with every call in it, including the full request and response of each model call. */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const run = getRun(id);
    return run ? Response.json({ run }) : jsonError("That run is not in the log.", 404);
  } catch (error) {
    return agentErrorResponse(error, "The run could not be read.");
  }
}
