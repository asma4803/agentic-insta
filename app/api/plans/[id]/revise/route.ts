import { revisePlan } from "@/lib/workflows/createPlan";
import { AgentError, type CallEvent } from "@/types/agent";
import type { Plan } from "@/types/plan";

export const runtime = "nodejs";
export const maxDuration = 300;

type PlanStreamEvent = CallEvent | { type: "plan"; plan: Plan } | { type: "error"; message: string };

/**
 * Revise the current plan by instruction. Body: {instruction}. Streams agent activity like
 * POST /api/plans, then the revised plan. Approved and posted items are never changed.
 */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "The request was not valid JSON." }, { status: 400 });
  }
  const { id } = await context.params;
  const instruction = typeof body === "object" && body !== null ? (body as Record<string, unknown>).instruction : undefined;

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: PlanStreamEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      try {
        send({ type: "plan", plan: await revisePlan(id, instruction, send) });
      } catch (error) {
        send({
          type: "error",
          message:
            error instanceof AgentError || (error instanceof Error && error.name === "AIProviderError")
              ? error.message
              : "Something went wrong while revising. Please try again.",
        });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" },
  });
}
