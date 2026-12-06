import { agentErrorResponse } from "@/lib/http";
import { buildInstagramReview } from "@/lib/instagram/review";
import { loadInstagramPage } from "@/lib/library/content";
import { localDay, localTime, slotLabel } from "@/lib/planner/schedule";
import { getItem } from "@/lib/planner/store";
import { syncInstagram } from "@/lib/workflows/syncInstagram";
import type { PlanItem } from "@/types/plan";

export const runtime = "nodejs";
// The first sync downloads and hashes every photo on the account.
export const maxDuration = 300;

const PLAN_OWNER = "plan-item:";

export async function POST() {
  try {
    const page = loadInstagramPage();
    const report = await syncInstagram();
    const conflictNotes = report.conflicts.map((conflict) => {
      if (conflict.lockedBy.startsWith(PLAN_OWNER)) {
        let item: PlanItem | null = null;
        try {
          item = getItem(conflict.lockedBy.slice(PLAN_OWNER.length));
        } catch {
          item = null;
        }
        if (item) {
          const at = new Date(item.scheduledAt);
          return `${conflict.imageId} is already on Instagram but is in your ${item.status} ${item.format} for ${slotLabel(localDay(at, page.timezone), localTime(at, page.timezone))}. Reject or edit that item.`;
        }
      }
      return `${conflict.imageId} is already on Instagram but is held by ${conflict.lockedBy}.`;
    });
    return Response.json({ report, conflictNotes, review: buildInstagramReview(page.timezone) });
  } catch (error) {
    return agentErrorResponse(error, "Instagram could not be synced.");
  }
}
