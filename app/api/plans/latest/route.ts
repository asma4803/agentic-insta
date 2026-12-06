import { agentErrorResponse } from "@/lib/http";
import { getLatestPlan, listApprovedItems } from "@/lib/planner/store";

export const runtime = "nodejs";

/** The current plan, plus approved items from earlier plans that are still waiting to be posted. */
export async function GET() {
  try {
    const plan = getLatestPlan();
    return Response.json({ plan, approvedElsewhere: listApprovedItems(plan?.id) });
  } catch (error) {
    return agentErrorResponse(error, "The plan could not be read.");
  }
}
