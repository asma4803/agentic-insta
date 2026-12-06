import { agentErrorResponse } from "@/lib/http";
import { readInstagramConnection } from "@/lib/instagram/config";
import { buildInstagramReview } from "@/lib/instagram/review";
import { loadInstagramPage } from "@/lib/library/content";

export const runtime = "nodejs";

/** The page review from the last sync (null before the first), and whether a sync is possible. */
export async function GET() {
  try {
    const page = loadInstagramPage();
    const { connection } = readInstagramConnection();
    return Response.json({
      connected: connection.ready,
      missing: connection.missing,
      review: buildInstagramReview(page.timezone),
    });
  } catch (error) {
    return agentErrorResponse(error, "The Instagram review could not be read.");
  }
}
