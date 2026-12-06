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
}

export interface LibraryStats {
  images: Record<ImageStatus, number>;
  inboxPending: number;
}

export type IngestOutcome =
  | { file: string; status: "ingested"; imageId: string; notes: string[] }
  | { file: string; status: "duplicate"; duplicateOf: string; reason: string }
  | { file: string; status: "failed"; reason: string };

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
}

export class AgentError extends Error {
  readonly status: number;

  constructor(message: string, status = 500) {
    super(message);
    this.name = "AgentError";
    this.status = status;
  }
}
