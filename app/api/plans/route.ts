import { createPlan } from "@/lib/workflows/createPlan";
import { AgentError, type CallEvent } from "@/types/agent";
import type { Plan } from "@/types/plan";

export const runtime = "nodejs";
export const maxDuration = 300;

type PlanStreamEvent = CallEvent | { type: "plan"; plan: Plan } | { type: "error"; message: string };

/** Build a new plan. Streams agent activity, then the saved plan. Nothing is published. */
export async function POST(request: Request) {
  let settings: unknown;
  try {
    settings = await request.json();
  } catch {
    return Response.json({ error: "The plan settings were not valid JSON." }, { status: 400 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: PlanStreamEvent) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      try {
        const plan = await createPlan(settings, send);
        send({ type: "plan", plan });
      } catch (error) {
        send({
          type: "error",
          message:
            error instanceof AgentError
              ? error.message
              : error instanceof Error && error.name === "AIProviderError"
                ? error.message
                : "Something went wrong while planning. Please try again.",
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
