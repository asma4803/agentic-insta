export const CAPTION_STYLES = [
  "Minimal",
  "Poetic",
  "Emotional",
  "Aesthetic",
  "Personal",
  "Urdu-English",
] as const;

export type CaptionStyle = (typeof CAPTION_STYLES)[number];

export const MOODS = [
  "inspirational",
  "funny",
  "reflective",
  "motivational",
  "casual",
] as const;

export type Mood = (typeof MOODS)[number];

export type ResolvedFormat = "single" | "carousel";

export interface InstagramPage {
  handle: string;
  displayName: string;
  niche: string;
  audience: string;
  voice: string;
  language: string;
  themes: string[];
  captionLength: "short" | "medium";
  alwaysHashtags: string[];
  neverHashtags: string[];
  avoid: string[];
  /** IANA zone used for posting times, e.g. "Asia/Karachi". */
  timezone: string;
  /** Local times to offer for posting; general defaults until the page has its own data. */
  postingWindows: { weekday: string[]; weekend: string[] };
}

export interface Topic {
  id: string;
  theme: string;
  title: string;
  idea: string;
  moods: Mood[];
  hooks: string[];
  avoid: string[];
  /** "document" for one read from content/library/topics.md; "agent" for one the planner proposed. */
  source?: "document" | "agent";
  /**
   * draft (an agent topic used only by its own plan), kept (offered to every plan), discarded,
   * or removed (a document topic no longer in the file).
   */
  status?: "draft" | "kept" | "discarded" | "removed";
  /** Concrete details from the photographer, such as "grows outside my house"; for captions. */
  facts?: string[];
  /** Agent topics only: why the planner proposed it. */
  reason?: string;
}

/**
 * available: can be picked for a new draft.
 * locked: in use by a draft, approved, publishing, or failed post.
 * posted: published (by this app, or found on Instagram by sync).
 * rejected: kept on disk but never picked.
 */
export const IMAGE_STATUSES = ["available", "locked", "posted", "rejected"] as const;

export type ImageStatus = (typeof IMAGE_STATUSES)[number];

export interface ImageRecord {
  id: string;
  file: string;
  description: string;
  themes: string[];
  moods: Mood[];
  subjects: string[];
  status: ImageStatus;
  lockedBy?: string;
  /** Instagram post this photo was found in by the sync. */
  instagramMediaId?: string;
  /** Free tags from the vision model: subject, setting, light, colour. */
  tags: string[];
  /** 1-10: how well the photo stands alone as a feed post; null until tagged. */
  strength: number | null;
  /** Local capture time "YYYY-MM-DDTHH:MM:SS" from EXIF or the file name; null if unknown. */
  capturedAt: string | null;
  /** Photos taken minutes apart share a series; null for a photo on its own. */
  seriesId: string | null;
}

export interface LibraryStats {
  images: Record<ImageStatus, number>;
  inboxPending: number;
  /** Photos not yet tagged with tags and strength; "Retag library" fills them in. */
  untagged: number;
  /** Groups of photos taken minutes apart. */
  series: number;
}

export type IngestOutcome =
  | { file: string; status: "ingested"; imageId: string; notes: string[] }
  | { file: string; status: "duplicate"; duplicateOf: string; reason: string }
  | { file: string; status: "failed"; reason: string };

export interface InstagramSyncReport {
  syncedAt: string;
  posts: number;
  newPosts: number;
  removedPosts: number;
  photosHashed: number;
  unreadablePhotos: number;
  /** Library photos found on Instagram, in total. */
  matchedPhotos: number;
  /** Unused photos this sync marked as posted. */
  markedPosted: string[];
  /** Photos held by a plan item or post that are already on Instagram. */
  conflicts: Array<{ imageId: string; lockedBy: string; mediaId: string }>;
}

export interface ReviewGroup {
  name: string;
  posts: number;
  medianEngagement: number;
  /** False when the group has too few posts to compare with others. */
  enoughData: boolean;
}

export interface ReviewPost {
  when: string;
  format: "single" | "carousel" | "reel";
  caption: string;
  likes: number | null;
  comments: number | null;
  /** Themes of the library photos this post matched; empty when none matched. */
  themes: string[];
  permalink: string | null;
}

export interface InstagramEngagement {
  metric: string;
  includesReachAndSaves: boolean;
  windowDays: number;
  posts: number;
  median: number;
  byFormat: ReviewGroup[];
  byWeekday: ReviewGroup[];
  byTimeOfDay: ReviewGroup[];
  minGroupSize: number;
}

export interface InstagramReview {
  syncedAt: string;
  totalPosts: number;
  firstPost: string | null;
  lastPost: string | null;
  daysSinceLastPost: number | null;
  cadence: { last30Days: number; last90Days: number; perWeekLast12Weeks: number };
  formatsLast90Days: Record<string, number>;
  engagement: InstagramEngagement;
  topPosts: ReviewPost[];
  recent: ReviewPost[];
  captions: { medianWords: number; topHashtags: Array<{ tag: string; uses: number }> };
}

export interface IngestReport {
  outcomes: IngestOutcome[];
  backfilled: number;
}

export interface SlideDraft {
  imageId: string;
  text: string;
}

export interface TraceStep {
  tool: string;
  summary: string;
}

export interface PostDraft {
  pageHandle: string;
  displayName: string;
  mood: Mood;
  format: ResolvedFormat;
  theme: string;
  topicTitle: string;
  formatReason: string;
  caption: string;
  hashtags: string[];
  slides: SlideDraft[];
  issues: string[];
  trace: TraceStep[];
}

export const POST_STATUSES = [
  "draft",
  "approved",
  "publishing",
  "published",
  "failed",
] as const;

export type PostStatus = (typeof POST_STATUSES)[number];

export interface StoredPost {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: PostStatus;
  approvedAt?: string;
  publishedAt?: string;
  instagramMediaId?: string;
  permalink?: string;
  error?: string;
  draft: PostDraft;
  approvedSnapshot?: PostDraft;
}

export interface PostEdits {
  caption: string;
  hashtags: string[];
  slides: SlideDraft[];
}

export interface InstagramQuota {
  usage: number;
  total: number;
}

export interface InstagramConnection {
  /** The account can be read: IG_USER_ID and IG_ACCESS_TOKEN are set. */
  ready: boolean;
  missing: string[];
  /** Publishing is also possible: PUBLIC_BASE_URL is a public https origin. */
  publishReady: boolean;
  publishMissing: string[];
  quota: InstagramQuota | null;
  quotaError?: string;
}

export interface PageSummary {
  handle: string;
  displayName: string;
  niche: string;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type CallStatus = "in_progress" | "completed" | "failed";

export interface CallEvent {
  type: "call";
  id: string;
  status: CallStatus;
  model: string;
  purpose: string;
  inputSummary: string;
  outputSummary?: string;
  durationMs?: number;
  usage?: TokenUsage | null;
  /**
   * Server-only: the full request and response, kept in the run log.
   * The run recorder removes it before an event is streamed to the browser.
   */
  detail?: CallDetail;
}

export interface CallDetail {
  request?: unknown;
  response?: unknown;
  error?: string;
  /** HTTP attempts made, including retries. */
  attempts?: number;
}

export class AgentError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = "AgentError";
    this.status = status;
  }
}
