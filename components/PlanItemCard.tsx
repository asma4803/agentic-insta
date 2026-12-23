"use client";

import { useEffect, useState } from "react";

import { CopyButton } from "@/components/CopyButton";
import type { PlanItem } from "@/types/plan";

interface PlanItemCardProps {
  item: PlanItem;
  timeZone: string;
  onChange: (item: PlanItem) => void;
  /** Refresh library counts after photos are held or released. */
  onPhotosChanged: () => void;
}

const FORMAT_LABEL: Record<PlanItem["format"], string> = {
  single: "Single post",
  carousel: "Carousel",
  story: "Story",
  reel: "Reel (photo slideshow)",
};

const STATUS_LABEL: Record<PlanItem["status"], string> = {
  proposed: "Proposed",
  approved: "Approved",
  posted: "Posted",
  rejected: "Rejected",
};

const inputClass =
  "w-full rounded-sm border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm leading-relaxed text-[var(--ink)] outline-none transition focus:border-[var(--ink-soft)] disabled:opacity-60";
const quietButton =
  "text-sm text-[var(--ink-soft)] underline-offset-4 transition hover:text-[var(--ink)] hover:underline disabled:cursor-not-allowed disabled:opacity-45";
const solidButton =
  "inline-flex items-center justify-center rounded-sm bg-[var(--ink)] px-4 py-2 text-sm font-medium text-[var(--paper)] transition hover:bg-[var(--ink-soft)] disabled:cursor-not-allowed disabled:opacity-45";
const outlineButton =
  "inline-flex items-center justify-center rounded-sm border border-[var(--ink)] px-4 py-2 text-sm font-medium text-[var(--ink)] transition hover:bg-[var(--ink)] hover:text-[var(--paper)] disabled:cursor-not-allowed disabled:opacity-45";

function localParts(iso: string, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

export function formatWhen(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
}

function fullText(item: PlanItem): string {
  const tags = item.copy.hashtags.join(" ");
  return [item.copy.caption, tags].filter(Boolean).join("\n\n");
}

const REJECT_CHOICES: Array<[string, string]> = [
  ["photo", "Wrong photo"],
  ["topic", "Wrong topic"],
  ["caption", "Caption off"],
  ["time", "Bad time"],
  ["other", "Other"],
];

export function PlanItemCard({ item, timeZone, onChange, onPhotosChanged }: PlanItemCardProps) {
  const [caption, setCaption] = useState(item.copy.caption);
  const [hashtags, setHashtags] = useState(item.copy.hashtags.join(" "));
  const [slides, setSlides] = useState(item.copy.slides);
  const [hook, setHook] = useState(item.copy.hook ?? "");
  const [reelNotes, setReelNotes] = useState(item.copy.reelNotes ?? "");
  const [when, setWhen] = useState(() => localParts(item.scheduledAt, timeZone));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [rejectNote, setRejectNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Reset the form whenever the server sends a new version of the item.
  useEffect(() => {
    setCaption(item.copy.caption);
    setHashtags(item.copy.hashtags.join(" "));
    setSlides(item.copy.slides);
    setHook(item.copy.hook ?? "");
    setReelNotes(item.copy.reelNotes ?? "");
    setWhen(localParts(item.scheduledAt, timeZone));
  }, [item, timeZone]);

  const editable = item.status === "proposed" || item.status === "approved";
  const original = localParts(item.scheduledAt, timeZone);
  const dirty =
    caption !== item.copy.caption ||
    hashtags !== item.copy.hashtags.join(" ") ||
    hook !== (item.copy.hook ?? "") ||
    reelNotes !== (item.copy.reelNotes ?? "") ||
    slides.some((slide, index) => slide.text !== item.copy.slides[index]?.text) ||
    when.day !== original.day ||
    when.time !== original.time;

  async function send(label: string, url: string, init: RequestInit, photosChange = false) {
    setBusy(label);
    setError(null);
    try {
      const response = await fetch(url, { headers: { "Content-Type": "application/json" }, ...init });
      const data = (await response.json()) as { item?: PlanItem; error?: string };
      if (!response.ok || !data.item) {
        setError(data.error ?? "That did not work. Please try again.");
        return;
      }
      onChange(data.item);
      if (photosChange) onPhotosChanged();
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setBusy(null);
    }
  }

  const act = (action: string, extra: Record<string, string> = {}) =>
    send(action, `/api/plans/items/${item.id}`, { method: "PATCH", body: JSON.stringify({ action, ...extra }) }, true);

  async function reject(reason: string) {
    await act("reject", { reason, ...(rejectNote.trim() ? { note: rejectNote.trim() } : {}) });
    setRejecting(false);
    setRejectNote("");
  }

  function save() {
    const body: Record<string, unknown> = {
      copy: { caption, hashtags, slides, hook, reelNotes },
    };
    if (when.day !== original.day || when.time !== original.time) {
      body.day = when.day;
      body.time = when.time;
    }
    void send("save", `/api/plans/items/${item.id}`, { method: "PATCH", body: JSON.stringify(body) });
  }

  const muted = item.status === "rejected" || item.status === "posted";

  return (
    <article
      className={`space-y-5 border border-[var(--line)] px-5 py-5 ${muted ? "opacity-60" : ""} ${
        item.status === "approved" ? "border-[var(--ink-soft)]" : ""
      }`}
    >
      <header className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="space-y-1">
          <p className="font-[family-name:var(--font-display)] text-xl text-[var(--ink)]">
            {formatWhen(item.scheduledAt, timeZone)}
          </p>
          <p className="text-sm text-[var(--ink-soft)]">
            {FORMAT_LABEL[item.format]} · {item.topicTitle} · {item.mood}
          </p>
        </div>
        <p className="text-xs uppercase tracking-[0.14em] text-[var(--muted)]">
          {STATUS_LABEL[item.status]} · {item.confidence} confidence
        </p>
      </header>

      <div className="flex gap-2 overflow-x-auto pb-1">
        {item.imageIds.map((id, index) => (
          <figure key={id} className="shrink-0 space-y-1">
            {/* Library images are served by our own route; next/image would add nothing here. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={`/api/library/images/${encodeURIComponent(id)}`}
              alt={item.copy.slides.find((slide) => slide.imageId === id)?.text || id}
              className="h-40 w-32 rounded-sm object-cover"
              loading="lazy"
            />
            <figcaption className="text-xs text-[var(--muted)]">
              {item.imageIds.length > 1 ? `${index + 1}. ` : ""}
              {id}
            </figcaption>
          </figure>
        ))}
      </div>

      <p className="max-w-2xl text-sm leading-relaxed text-[var(--ink-soft)]">
        <span className="font-medium text-[var(--ink)]">Why: </span>
        {item.reasoning}
      </p>

      <div className="space-y-4">
        {item.format !== "story" ? (
          <label className="block space-y-1.5">
            <span className="flex items-baseline justify-between text-sm font-medium text-[var(--ink)]">
              Caption
              <CopyButton text={fullText({ ...item, copy: { ...item.copy, caption, hashtags: hashtags.split(/\s+/).filter(Boolean) } })} label="Copy caption + hashtags" />
            </span>
            <textarea
              value={caption}
              onChange={(event) => setCaption(event.target.value)}
              rows={3}
              disabled={!editable}
              className={inputClass}
            />
          </label>
        ) : null}

        {item.format === "reel" ? (
          <>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-[var(--ink)]">On-screen hook</span>
              <input value={hook} onChange={(event) => setHook(event.target.value)} disabled={!editable} className={inputClass} />
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-[var(--ink)]">Slideshow notes</span>
              <textarea
                value={reelNotes}
                onChange={(event) => setReelNotes(event.target.value)}
                rows={2}
                disabled={!editable}
                className={inputClass}
              />
            </label>
          </>
        ) : null}

        <div className="space-y-1.5">
          <p className="text-sm font-medium text-[var(--ink)]">
            {item.format === "story" ? "Overlay text per frame" : item.format === "reel" ? "On-screen text per photo (optional)" : "Alt text per photo"}
          </p>
          {slides.map((slide, index) => (
            <input
              key={slide.imageId}
              aria-label={`Text for ${slide.imageId}`}
              value={slide.text}
              placeholder={slide.imageId}
              onChange={(event) =>
                setSlides((current) =>
                  current.map((entry, i) => (i === index ? { ...entry, text: event.target.value } : entry)),
                )
              }
              disabled={!editable}
              className={inputClass}
            />
          ))}
        </div>

        <label className="block space-y-1.5">
          <span className="text-sm font-medium text-[var(--ink)]">Hashtags</span>
          <input value={hashtags} onChange={(event) => setHashtags(event.target.value)} disabled={!editable} className={inputClass} />
        </label>

        {editable ? (
          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1.5">
              <span className="block text-sm font-medium text-[var(--ink)]">Date</span>
              <input type="date" value={when.day} onChange={(event) => setWhen({ ...when, day: event.target.value })} className={inputClass} />
            </label>
            <label className="space-y-1.5">
              <span className="block text-sm font-medium text-[var(--ink)]">Time ({timeZone})</span>
              <input type="time" value={when.time} onChange={(event) => setWhen({ ...when, time: event.target.value })} className={inputClass} />
            </label>
          </div>
        ) : null}

        {item.copy.issues.length > 0 ? (
          <ul className="space-y-1 text-sm text-[var(--error-ink)]">
            {item.copy.issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className="text-sm text-[var(--error-ink)]">
          {error}
        </p>
      ) : null}

      <footer className="space-y-4 border-t border-[var(--line)] pt-4">
        <div className="flex flex-wrap items-center gap-3">
          {item.status === "proposed" ? (
            <button type="button" className={solidButton} disabled={busy !== null || dirty} onClick={() => void act("approve")}>
              {busy === "approve" ? "Approving…" : "Approve"}
            </button>
          ) : null}
          {editable ? (
            <button type="button" className={outlineButton} disabled={busy !== null || !dirty} onClick={save}>
              {busy === "save" ? "Saving…" : "Save edits"}
            </button>
          ) : null}
          {editable ? (
            <button type="button" className={outlineButton} disabled={busy !== null || dirty} onClick={() => void act("posted")}>
              {busy === "posted" ? "Saving…" : "Mark as posted"}
            </button>
          ) : null}
          {editable && !rejecting ? (
            <button type="button" className={quietButton} disabled={busy !== null} onClick={() => setRejecting(true)}>
              Reject and free photos
            </button>
          ) : null}
          {item.status === "rejected" ? (
            <button type="button" className={quietButton} disabled={busy !== null} onClick={() => void act("reopen")}>
              Bring back
            </button>
          ) : null}
        </div>
        {editable && rejecting ? (
          <div className="space-y-3 rounded border border-[var(--line)] p-3">
            <p className="text-sm text-[var(--ink-soft)]">What was wrong? Later plans learn from this.</p>
            <div className="flex flex-wrap gap-2">
              {REJECT_CHOICES.map(([reason, label]) => (
                <button key={reason} type="button" className={outlineButton} disabled={busy !== null} onClick={() => void reject(reason)}>
                  {busy === "reject" ? "Rejecting…" : label}
                </button>
              ))}
              <button type="button" className={quietButton} disabled={busy !== null} onClick={() => setRejecting(false)}>
                Cancel
              </button>
            </div>
            <input
              value={rejectNote}
              onChange={(event) => setRejectNote(event.target.value)}
              placeholder="Optional note, e.g. too many flower posts"
              maxLength={300}
              className={`${inputClass} max-w-sm`}
            />
          </div>
        ) : null}
        {dirty && item.status === "proposed" ? (
          <p className="text-xs text-[var(--muted)]">Save your edits before approving.</p>
        ) : null}

        {editable ? (
          <div className="flex flex-wrap items-center gap-3">
            <input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="Optional note, e.g. more personal, mention the rain"
              maxLength={300}
              className={`${inputClass} max-w-sm`}
            />
            <button
              type="button"
              className={quietButton}
              disabled={busy !== null}
              onClick={() =>
                void send("copy", `/api/plans/items/${item.id}/copy`, { method: "POST", body: JSON.stringify({ note }) })
              }
            >
              {busy === "copy" ? "Writing…" : "Regenerate copy"}
            </button>
          </div>
        ) : null}
      </footer>
    </article>
  );
}
