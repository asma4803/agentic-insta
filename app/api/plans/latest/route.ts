import { agentErrorResponse } from "@/lib/http";
import { getLatestPlan, listApprovedItems } from "@/lib/planner/store";
import { listPlanTopics } from "@/lib/planner/topics";

export const runtime = "nodejs";

/** The current plan, plus approved items from earlier plans that are still waiting to be posted. */
export async function GET() {
  try {
    const plan = getLatestPlan();
    return Response.json({
      plan,
      approvedElsewhere: listApprovedItems(plan?.id),
      // Topics the planner proposed for this plan, for the photographer to keep or discard.
      topics: plan ? listPlanTopics(plan.id) : [],
    });
  } catch (error) {
    return agentErrorResponse(error, "The plan could not be read.");
  }
}
