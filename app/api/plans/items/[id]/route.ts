import { agentErrorResponse, jsonError } from "@/lib/http";
import { patchItem } from "@/lib/workflows/planItems";

export const runtime = "nodejs";

/**
 * Body: {action: "approve" | "reject" | "reopen" | "posted"} or edits {copy, day, time}.
 * A reject may carry {reason: "photo" | "topic" | "caption" | "time" | "other", note}; it is kept as feedback.
 */
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError("The change was not valid JSON.", 400);
  }
  try {
    const { id } = await context.params;
    return Response.json({ item: patchItem(id, body) });
  } catch (error) {
    return agentErrorResponse(error, "The plan item could not be updated.");
  }
}
