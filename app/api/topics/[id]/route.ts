import { agentErrorResponse, jsonError } from "@/lib/http";
import { setTopicStatus } from "@/lib/planner/topics";

export const runtime = "nodejs";

/** Keep a topic the planner proposed (every later plan can use it) or discard it. Body: {status}. */
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  let status: unknown;
  try {
    status = ((await request.json()) as { status?: unknown }).status;
  } catch {
    return jsonError("The change was not valid JSON.", 400);
  }
  if (status !== "kept" && status !== "discarded") return jsonError('status must be "kept" or "discarded".', 400);
  try {
    const { id } = await context.params;
    return Response.json({ topic: setTopicStatus(id, status) });
  } catch (error) {
    return agentErrorResponse(error, "The topic could not be updated.");
  }
}
