import { AgentError, type InstagramConnection } from "@/types/agent";

const DEFAULT_GRAPH_VERSION = "v23.0";

/**
 * Meta's dashboard ("API setup with Unified login") issues Facebook-style user tokens
 * (they start with "EAA"). Those work with the Facebook Graph API host, using the
 * Instagram professional account id as IG_USER_ID; graph.instagram.com rejects them.
 */
const GRAPH_HOST = "https://graph.facebook.com";

export interface InstagramConfig {
  userId: string;
  accessToken: string;
  graphVersion: string;
}

/** Publishing also needs a public https origin: Instagram downloads each image from it. */
export interface PublishConfig extends InstagramConfig {
  publicBaseUrl: string;
}

function clean(value: string | undefined): string {
  return value?.trim() ?? "";
}

function publicBaseUrlError(value: string): string | null {
  if (!value) {
    return "Set PUBLIC_BASE_URL to a public https origin that serves this app. Instagram cannot fetch localhost.";
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "PUBLIC_BASE_URL must be an https URL, such as https://your-host.example.";
  }
  const host = url.hostname.toLowerCase();
  const local =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local");
  if (url.protocol !== "https:" || local) {
    return "PUBLIC_BASE_URL must be a public https origin. Instagram cannot fetch localhost.";
  }
  return null;
}

/**
 * ready: the account can be read (posts, insights, quota).
 * publishReady: images can also be published, which needs PUBLIC_BASE_URL.
 */
export function readInstagramConnection(): {
  config: InstagramConfig | null;
  publishConfig: PublishConfig | null;
  connection: InstagramConnection;
} {
  const missing: string[] = [];
  const userId = clean(process.env.IG_USER_ID);
  const accessToken = clean(process.env.IG_ACCESS_TOKEN);
  const publicBaseUrl = clean(process.env.PUBLIC_BASE_URL).replace(/\/$/, "");
  const graphVersion = clean(process.env.META_GRAPH_VERSION) || DEFAULT_GRAPH_VERSION;

  if (!userId) missing.push("Set IG_USER_ID to the Instagram professional account id.");
  if (!accessToken) missing.push("Set IG_ACCESS_TOKEN to the access token from the Meta app dashboard.");

  const baseError = publicBaseUrlError(publicBaseUrl);
  const publishMissing = [...missing, ...(baseError ? [baseError] : [])];

  const config = missing.length === 0 ? { userId, accessToken, graphVersion } : null;
  const publishConfig = config && !baseError ? { ...config, publicBaseUrl } : null;

  return {
    config,
    publishConfig,
    connection: {
      ready: config !== null,
      missing,
      publishReady: publishConfig !== null,
      publishMissing,
      quota: null,
    },
  };
}

/** For reading the account. Throws a 400 that names what to set. */
export function requireInstagramConfig(): InstagramConfig {
  const { config, connection } = readInstagramConnection();
  if (!config) throw new AgentError(connection.missing.join(" "), 400);
  return config;
}

/** For publishing. Throws a 400 that names what to set. */
export function requirePublishConfig(): PublishConfig {
  const { publishConfig, connection } = readInstagramConnection();
  if (!publishConfig) throw new AgentError(connection.publishMissing.join(" "), 400);
  return publishConfig;
}

export function imagePublicUrl(config: PublishConfig, imageId: string): string {
  return `${config.publicBaseUrl}/api/library/images/${encodeURIComponent(imageId)}`;
}

export function graphUrl(config: InstagramConfig, path: string): string {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${GRAPH_HOST}/${config.graphVersion}${suffix}`;
}
