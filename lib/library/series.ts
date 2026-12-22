import { hammingDistance } from "@/lib/library/imageProcessing";

/**
 * A series is a run of photos taken minutes apart: the same subject, light, and moment.
 * The planner uses it to build carousels and reels, and to avoid spending near-identical
 * frames as separate posts.
 */

/** Photos at most this far apart (chained) belong to one series. */
export const SERIES_GAP_MINUTES = 15;
/** A photo with no capture time joins a series when it looks this close to a member. */
export const SERIES_HASH_DISTANCE = 10;

export interface SeriesInput {
  id: string;
  capturedAt: string | null;
  phash: string | null;
}

const minutes = (value: string) => Date.parse(`${value}Z`) / 60_000;

/** Series id for each photo; null for a photo that is on its own. */
export function groupSeries(photos: SeriesInput[]): Map<string, string | null> {
  const parent = new Map(photos.map((photo) => [photo.id, photo.id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  const join = (a: string, b: string) => parent.set(find(a), find(b));

  const timed = photos
    .filter((photo) => photo.capturedAt && Number.isFinite(minutes(photo.capturedAt)))
    .sort((a, b) => a.capturedAt!.localeCompare(b.capturedAt!) || a.id.localeCompare(b.id));
  for (let i = 1; i < timed.length; i += 1) {
    if (minutes(timed[i]!.capturedAt!) - minutes(timed[i - 1]!.capturedAt!) <= SERIES_GAP_MINUTES) {
      join(timed[i]!.id, timed[i - 1]!.id);
    }
  }

  const timedIds = new Set(timed.map((photo) => photo.id));
  for (const photo of photos) {
    if (timedIds.has(photo.id) || !photo.phash) continue;
    for (const other of photos) {
      if (other.id !== photo.id && other.phash && hammingDistance(photo.phash, other.phash) <= SERIES_HASH_DISTANCE) {
        join(photo.id, other.id);
      }
    }
  }

  const members = new Map<string, SeriesInput[]>();
  for (const photo of photos) {
    const root = find(photo.id);
    members.set(root, [...(members.get(root) ?? []), photo]);
  }
  const result = new Map<string, string | null>();
  for (const group of members.values()) {
    const first = [...group].sort(
      (a, b) => (a.capturedAt ?? "9999").localeCompare(b.capturedAt ?? "9999") || a.id.localeCompare(b.id),
    )[0]!;
    for (const photo of group) result.set(photo.id, group.length > 1 ? `series-${first.id}` : null);
  }
  return result;
}
