import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AIProviderError, configureRetries, getAIProvider, redactRequest, retryDelayMs, trackModelCall } from "@/lib/ai/provider";
import type { CallEvent } from "@/types/agent";

const ENV_KEYS = [
  "NVIDIA_API_KEY", "NVAPI_API_KEY", "NVIDIA_MODEL", "NVIDIA_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL", "OPENAI_BASE_URL",
  "PLANNER_MODEL_BASE_URL", "PLANNER_MODEL_API_KEY", "PLANNER_MODEL_AUTH_SCHEME", "PLANNER_TIMEOUT_MS", "TEXT_MODEL", "TEXT_BASE_URL", "TEXT_API_KEY", "PLANNER_MODEL", "PLANNER_BASE_URL", "PLANNER_API_KEY", "VISION_MODEL",
];

const ok = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }), {
    status: 200,
  });
const status = (code: number, headers: Record<string, string> = {}) => new Response("upstream says no", { status: code, headers });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.OPENAI_API_KEY = "test-key";
  configureRetries({ attempts: 3, baseDelayMs: 1, maxDelayMs: 5 });
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function track<T>(fn: () => Promise<T>) {
  const events: CallEvent[] = [];
  return { events, run: trackModelCall({ purpose: "test", inputSummary: "test", emit: (event) => events.push(event) }, fn) };
}

describe("chatCompletion retries", () => {
  it("retries a rate limit and succeeds", async () => {
    fetchMock.mockResolvedValueOnce(status(429)).mockResolvedValueOnce(ok("hello"));
    const { events, run } = track(() => getAIProvider().generateText({ prompt: "hi" }));
    await expect(run).resolves.toMatchObject({ content: "hello" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.some((event) => event.outputSummary?.includes("Retrying"))).toBe(true);
    const done = events.at(-1)!;
    expect(done.status).toBe("completed");
    expect(done.detail?.attempts).toBe(2);
    expect(done.usage?.totalTokens).toBe(5);
  });

  it("retries network errors and 5xx, then gives up after the last attempt", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed")).mockImplementation(async () => status(503));
    const { events, run } = track(() => getAIProvider().generateText({ prompt: "hi" }));
    await expect(run).rejects.toMatchObject({ kind: "provider", message: expect.stringContaining("server error") });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const failed = events.at(-1)!;
    expect(failed.status).toBe("failed");
    expect(failed.detail).toMatchObject({ attempts: 3, response: { status: 503, body: "upstream says no" } });
  });

  it("does not retry a rejected key", async () => {
    fetchMock.mockImplementation(async () => status(401));
    await expect(getAIProvider().generateText({ prompt: "hi" })).rejects.toThrow("Check OPENAI_API_KEY");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a rate limit that outlasts the retries as rate_limit", async () => {
    fetchMock.mockImplementation(async () => status(429));
    const error = await getAIProvider().generateText({ prompt: "hi" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AIProviderError);
    expect((error as AIProviderError).kind).toBe("rate_limit");
  });

  it("follows Retry-After, capped at the maximum delay", () => {
    configureRetries({ baseDelayMs: 1000, maxDelayMs: 20_000 });
    expect(retryDelayMs(1, "2")).toBe(2000);
    expect(retryDelayMs(1, "120")).toBe(20_000);
    expect(retryDelayMs(1, new Date(Date.now() + 3000).toUTCString(), Date.now())).toBeLessThanOrEqual(3000);
    const backoff = retryDelayMs(2, null);
    expect(backoff).toBeGreaterThanOrEqual(2000);
    expect(backoff).toBeLessThan(2250);
  });
});

describe("per-job endpoints", () => {
  it("sends planner calls to PLANNER_BASE_URL with PLANNER_API_KEY and PLANNER_MODEL", async () => {
    process.env.PLANNER_BASE_URL = "https://planner.example/v1/";
    process.env.PLANNER_API_KEY = "planner-key";
    process.env.PLANNER_MODEL = "big-planner";
    fetchMock.mockResolvedValue(ok("done"));
    await getAIProvider().chatWithTools({ messages: [{ role: "user", content: "plan" }], tools: [] });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://planner.example/v1/chat/completions");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer planner-key" });
    expect(JSON.parse((init as RequestInit).body as string).model).toBe("big-planner");
  });

  it("falls back from PLANNER_* to TEXT_* to the provider default", async () => {
    process.env.TEXT_MODEL = "text-model";
    fetchMock.mockResolvedValue(ok("done"));
    await getAIProvider().chatWithTools({ messages: [{ role: "user", content: "plan" }], tools: [] });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(JSON.parse((init as RequestInit).body as string).model).toBe("text-model");
  });
});

describe("redactRequest", () => {
  it("replaces inline images with their size and keeps everything else", () => {
    const image = `data:image/jpeg;base64,${"A".repeat(4096)}`;
    const redacted = redactRequest({ model: "m", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: image } }] }] });
    expect(JSON.stringify(redacted)).not.toContain("AAAA");
    expect(JSON.stringify(redacted)).toContain("[inline image/jpeg, 3 KB]");
    expect(redacted.model).toBe("m");
  });
});

describe("per-job variable spelling", () => {
  it("accepts PLANNER_MODEL_BASE_URL and PLANNER_MODEL_API_KEY", async () => {
    process.env.PLANNER_MODEL = "in-house";
    process.env.PLANNER_MODEL_BASE_URL = "https://models.example/v1";
    process.env.PLANNER_MODEL_API_KEY = "house-key";
    fetchMock.mockResolvedValue(ok("done"));
    try {
      await getAIProvider().chatWithTools({ messages: [{ role: "user", content: "plan" }], tools: [] });
    } finally {
      delete process.env.PLANNER_MODEL_BASE_URL;
      delete process.env.PLANNER_MODEL_API_KEY;
    }
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://models.example/v1/chat/completions");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer house-key" });
  });

  it("sends Basic auth when the job's AUTH_SCHEME is basic, and only for that job", async () => {
    process.env.PLANNER_MODEL_API_KEY = "dXNlcjpwYXNz";
    process.env.PLANNER_MODEL_AUTH_SCHEME = "basic";
    fetchMock.mockImplementation(async () => ok("done"));
    try {
      await getAIProvider().chatWithTools({ messages: [{ role: "user", content: "plan" }], tools: [] });
      await getAIProvider().generateText({ prompt: "caption" });
    } finally {
      delete process.env.PLANNER_MODEL_API_KEY;
      delete process.env.PLANNER_MODEL_AUTH_SCHEME;
    }
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ Authorization: "Basic dXNlcjpwYXNz" });
    expect((fetchMock.mock.calls[1]![1] as RequestInit).headers).toMatchObject({ Authorization: "Bearer test-key" });
  });
});
