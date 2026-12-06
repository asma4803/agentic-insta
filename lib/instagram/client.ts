import { graphUrl, type InstagramConfig } from "@/lib/instagram/config";
import { AgentError, type InstagramQuota } from "@/types/agent";

interface MetaErrorBody {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
  };
}

async function graphFetch(
  config: InstagramConfig,
  path: string,
  init?: { method?: "GET" | "POST"; body?: Record<string, string | boolean> },
): Promise<unknown> {
  const url = new URL(graphUrl(config, path));
  const method = init?.method ?? "GET";
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.accessToken}`,
  };
  let body: string | undefined;
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init?.body ?? {});
  }

  let response: Response | null = null;
  // Reads are retried once: the first connection to Meta sometimes times out while
  // IPv6 and IPv4 are tried. Writes are never retried, so nothing is created twice.
  for (let attempt = 0; attempt < (method === "GET" ? 2 : 1) && !response; attempt += 1) {
    try {
      response = await fetch(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      response = null;
    }
  }
  if (!response) {
    throw new AgentError("Could not reach Instagram. Check the network and try again.", 502);
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    throw new AgentError(formatMetaError(payload, response.status), response.status === 429 ? 429 : 502);
  }
  return payload;
}

function formatMetaError(payload: unknown, status: number): string {
  if (payload && typeof payload === "object" && "error" in payload) {
    const error = (payload as MetaErrorBody).error;
    const message =
      error && typeof error.message === "string" && error.message.trim()
        ? error.message.trim()
        : "Instagram rejected the post.";
    if (typeof error?.code === "number") {
      const code =
        typeof error.error_subcode === "number"
          ? `${error.code}/${error.error_subcode}`
          : String(error.code);
      return `${message} (${code})`;
    }
    return message;
  }
  return `Instagram returned HTTP ${status}.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function createMedia(
  config: InstagramConfig,
  fields: Record<string, string | boolean>,
): Promise<string> {
  const payload = await graphFetch(config, `/${config.userId}/media`, {
    method: "POST",
    body: fields,
  });
  if (!isRecord(payload) || typeof payload.id !== "string" || !payload.id) {
    throw new AgentError("Instagram did not return a media container id.", 502);
  }
  return payload.id;
}

export async function readContainer(
  config: InstagramConfig,
  containerId: string,
): Promise<{ statusCode: string; status: string }> {
  const payload = await graphFetch(
    config,
    `/${encodeURIComponent(containerId)}?fields=status_code,status`,
  );
  if (!isRecord(payload)) {
    throw new AgentError("Instagram returned an unreadable container status.", 502);
  }
  return {
    statusCode: typeof payload.status_code === "string" ? payload.status_code : "",
    status: typeof payload.status === "string" ? payload.status : "",
  };
}

export async function publishContainer(
  config: InstagramConfig,
  creationId: string,
): Promise<string> {
  const payload = await graphFetch(config, `/${config.userId}/media_publish`, {
    method: "POST",
    body: { creation_id: creationId },
  });
  if (!isRecord(payload) || typeof payload.id !== "string" || !payload.id) {
    throw new AgentError("Instagram did not return a published media id.", 502);
  }
  return payload.id;
}

export async function readPermalink(
  config: InstagramConfig,
  mediaId: string,
): Promise<string | undefined> {
  const payload = await graphFetch(
    config,
    `/${encodeURIComponent(mediaId)}?fields=permalink`,
  );
  if (!isRecord(payload) || typeof payload.permalink !== "string") return undefined;
  return payload.permalink;
}

export async function readPublishingQuota(
  config: InstagramConfig,
): Promise<InstagramQuota> {
  const payload = await graphFetch(
    config,
    `/${config.userId}/content_publishing_limit?fields=quota_usage,config`,
  );
  if (!isRecord(payload) || !Array.isArray(payload.data) || !isRecord(payload.data[0])) {
    throw new AgentError("Instagram did not return a publishing quota.", 502);
  }
  const entry = payload.data[0];
  const usage = entry.quota_usage;
  const quotaConfig = entry.config;
  const total =
    isRecord(quotaConfig) && typeof quotaConfig.quota_total === "number"
      ? quotaConfig.quota_total
      : null;
  if (typeof usage !== "number" || total === null) {
    throw new AgentError("Instagram returned an incomplete publishing quota.", 502);
  }
  return { usage, total };
}

export interface RemoteMedia {
  id: string;
  mediaType: string;
  productType: string | null;
  caption: string;
  permalink: string | null;
  postedAt: string;
  likeCount: number | null;
  commentsCount: number | null;
  /** Image URL of each slide (the cover for a video). Short-lived CDN links: use them right away. */
  imageUrls: string[];
}

const MEDIA_FIELDS =
  "id,media_type,media_product_type,caption,permalink,timestamp,like_count,comments_count,media_url,thumbnail_url,children{media_type,media_url,thumbnail_url}";

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Instagram writes "+0000"; turn it into an ISO string. */
function isoTime(value: string): string | null {
  const time = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function slideImage(entry: Record<string, unknown>): string | null {
  return entry.media_type === "VIDEO" ? str(entry.thumbnail_url) : str(entry.media_url);
}

function readMedia(entry: Record<string, unknown>): RemoteMedia | null {
  const id = str(entry.id);
  const postedAt = str(entry.timestamp) ? isoTime(entry.timestamp as string) : null;
  if (!id || !postedAt) return null;
  const children =
    isRecord(entry.children) && Array.isArray(entry.children.data) ? entry.children.data.filter(isRecord) : [];
  const imageUrls = (children.length ? children.map(slideImage) : [slideImage(entry)]).filter(
    (url): url is string => url !== null,
  );
  return {
    id,
    mediaType: str(entry.media_type) ?? "IMAGE",
    productType: str(entry.media_product_type),
    caption: str(entry.caption) ?? "",
    permalink: str(entry.permalink),
    postedAt,
    likeCount: num(entry.like_count),
    commentsCount: num(entry.comments_count),
    imageUrls,
  };
}

/** Every feed post and reel on the account, newest first. Stories are not listed by this endpoint. */
export async function listAllMedia(config: InstagramConfig, maxPages = 40): Promise<RemoteMedia[]> {
  const media: RemoteMedia[] = [];
  let after: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const query = new URLSearchParams({ fields: MEDIA_FIELDS, limit: "50" });
    if (after) query.set("after", after);
    const payload = await graphFetch(config, `/${config.userId}/media?${query.toString()}`);
    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      throw new AgentError("Instagram returned an unreadable media list.", 502);
    }
    for (const entry of payload.data) {
      const item = isRecord(entry) ? readMedia(entry) : null;
      if (item) media.push(item);
    }
    const paging = isRecord(payload.paging) ? payload.paging : null;
    const cursors = paging && isRecord(paging.cursors) ? paging.cursors : null;
    after = paging && str(paging.next) && cursors ? str(cursors.after) : null;
    if (!after) return media;
  }
  return media;
}
