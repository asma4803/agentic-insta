import type { CaptionStyle, Mood } from "@/types/agent";

export const PLAN_FORMATS = ["single", "carousel", "story", "reel"] as const;
export type PlanFormat = (typeof PLAN_FORMATS)[number];

/** Feed formats count toward posts per week; stories are extra. */
export const FEED_FORMATS: readonly PlanFormat[] = ["single", "carousel", "reel"];

/** How many photos each format takes. A reel is a photo slideshow idea for now. */
export const FORMAT_PHOTO_LIMITS: Record<PlanFormat, { min: number; max: number }> = {
  single: { min: 1, max: 1 },
  carousel: { min: 2, max: 10 },
  story: { min: 1, max: 3 },
  reel: { min: 3, max: 10 },
};

export const CONFIDENCE_LEVELS = ["low", "medium", "high"] as const;
export type Confidence = (typeof CONFIDENCE_LEVELS)[number];

/**
 * proposed: suggested by the planner, photos held for it.
 * approved: you accepted it; photos stay held until you post it.
 * posted: you marked it as posted on Instagram; photos count as posted.
 * rejected: dropped; photos are back in the library.
 */
export const PLAN_ITEM_STATUSES = ["proposed", "approved", "posted", "rejected"] as const;
export type PlanItemStatus = (typeof PLAN_ITEM_STATUSES)[number];

export interface PlanSettings {
  /** First day of the plan, YYYY-MM-DD in the page's time zone. */
  startDate: string;
  weeks: number;
  postsPerWeek: number;
  formats: PlanFormat[];
  style: CaptionStyle;
  note: string;
}

export interface SlideCopy {
  imageId: string;
  /** Alt text for feed posts, overlay text for story frames. */
  text: string;
}

export interface ItemCopy {
  caption: string;
  hashtags: string[];
  slides: SlideCopy[];
  /** Reels only: the line shown on screen in the first second. */
  hook?: string;
  /** Reels only: how to cut the slideshow (order, pacing, sound mood). */
  reelNotes?: string;
  issues: string[];
}

export interface PlanItem {
  id: string;
  planId: string;
  /** ISO instant (UTC). */
  scheduledAt: string;
  format: PlanFormat;
  topicId: string;
  topicTitle: string;
  mood: Mood;
  imageIds: string[];
  reasoning: string;
  confidence: Confidence;
  copy: ItemCopy;
  status: PlanItemStatus;
  postedAt?: string;
  updatedAt: string;
}

export interface PlanTraceStep {
  tool: string;
  summary: string;
}

export interface Plan {
  id: string;
  createdAt: string;
  settings: PlanSettings;
  timezone: string;
  summary: string;
  /** What the planner could and could not base its choices on. */
  dataNotes: string[];
  model: string;
  trace: PlanTraceStep[];
  items: PlanItem[];
}
