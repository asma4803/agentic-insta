import { agentErrorResponse } from "@/lib/http";
import { regenerateCopy } from "@/lib/workflows/planItems";
import { AIProviderError } from "@/lib/ai/provider";
import { AgentError } from "@/types/agent";

export const runtime = "nodejs";
export const maxDuration = 120;

/** Rewrite the copy for one item, optionally with a note such as "more poetic". */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  let note = "";
  try {
    const body = (await request.json()) as { note?: unknown };
    if (typeof body.note === "string") note = body.note;
  } catch {
    // An empty body just means no note.
  }
  try {
    const { id } = await context.params;
    return Response.json({ item: await regenerateCopy(id, note) });
  } catch (error) {
    if (error instanceof AIProviderError) {
      return agentErrorResponse(new AgentError(error.message, 502), "");
    }
    return agentErrorResponse(error, "New copy could not be written.");
  }
}
