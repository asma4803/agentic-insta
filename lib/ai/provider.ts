import { AsyncLocalStorage } from "async_hooks";

import type { CallEvent, TokenUsage } from "@/types/agent";
import { extractJsonObjectText } from "@/lib/validation";

export interface ModelCompletion {
  content: string;
  model: string;
  durationMs: number;
  usage: TokenUsage | null;
  /** Present only for chatWithTools when the model asked to call tools. */
  toolCalls?: ToolCall[];
}

/** OpenAI-compatible tool calling (NVIDIA NIM and OpenAI both accept this shape). */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string from the model; parse and validate before use. */
  arguments: string;
}

/** A user message may carry images, e.g. photos the planner asked to look at. */
export type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ContentPart[] }
  | { role: "assistant"; content: string; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> }
  | { role: "tool"; tool_call_id: string; content: string };

interface ModelCallScope {
  purpose: string;
  inputSummary: string;
  emit: (event: CallEvent) => void;
}

const modelCallScope = new AsyncLocalStorage<ModelCallScope>();

export function trackModelCall<T>(
  scope: ModelCallScope,
  fn: () => Promise<T>,
): Promise<T> {
  return modelCallScope.run(scope, fn);
}

export interface AIProvider {
  analyzeImage(input: {
    imageDataUrl: string;
    prompt: string;
    jsonSchemaHint?: string;
  }): Promise<ModelCompletion>;
  /** A text answer. With images (data URLs) the model sees them too, so the job's model must accept images. */
  generateText(input: {
    prompt: string;
    json?: boolean;
    images?: string[];
    job?: "text" | "caption" | "planner";
    /** Longest reply allowed; default 2048 tokens. */
    maxTokens?: number;
    /** Wait at least this long for the reply, when it is longer than usual. */
    timeoutMs?: number;
  }): Promise<ModelCompletion>;
  /** One turn of a tool-using conversation. The caller runs the tools and loops. */
  chatWithTools(input: {
    messages: ChatMessage[];
    tools: ToolSpec[];
    model?: string;
  }): Promise<ModelCompletion>;
}

type ProviderKind = "nvidia" | "openai";

/**
 * Which job a call serves. Each job may use its own endpoint:
 * VISION_* for tagging photos, TEXT_* for captions and JSON repair, PLANNER_* for the agent.
 * Each setting (MODEL, BASE_URL, API_KEY) falls back on its own: PLANNER_* to TEXT_*, then to
 * the provider default. Set a job's three variables together when it uses another service.
 */
export type ModelJob = "vision" | "text" | "planner" | "caption";

/**
 * Captions default to the planner's model: it is the strong one, and captions now come with
 * the photos attached, so the model must accept images. Set CAPTION_* to use another.
 */
const JOB_PREFIXES: Record<ModelJob, string[]> = {
  vision: ["VISION"],
  text: ["TEXT"],
  planner: ["PLANNER", "TEXT"],
  caption: ["CAPTION", "PLANNER", "TEXT"],
};

const OPENAI_DEFAULT_MODEL = "gpt-4o-mini";
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
/**
 * Vision-capable NVIDIA NIM model (OpenAI-compatible image_url content).
 * meta/llama-3.2-11b-vision-instruct is still listed, but many API keys get
 * 404 because that hosted function is not deployed for the account.
 */
const NVIDIA_DEFAULT_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const NVIDIA_DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1";
/**
 * Per-request timeout. The planner gets longer: one turn can place a whole plan, and a large
 * self-hosted model may stream that slowly. Override with VISION_/TEXT_/PLANNER_TIMEOUT_MS.
 */
const DEFAULT_TIMEOUT_MS: Record<ModelJob | "default", number> = {
  default: 45_000,
  vision: 45_000,
  text: 45_000,
  planner: 120_000,
  caption: 90_000,
};

/** Status codes worth another attempt: rate limits, timeouts, and server-side failures. */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

const retryPolicy = { attempts: 3, baseDelayMs: 1_000, maxDelayMs: 20_000 };

/** Tests shorten the delays; the app keeps the defaults. */
export function configureRetries(next: Partial<typeof retryPolicy>): void {
  Object.assign(retryPolicy, next);
}

export class AIProviderError extends Error {
  readonly kind: "missing_key" | "timeout" | "provider" | "empty" | "rate_limit";
  /** HTTP status when the service answered with an error. */
  readonly status?: number;

  constructor(
    message: string,
    kind: "missing_key" | "timeout" | "provider" | "empty" | "rate_limit" = "provider",
    status?: number,
  ) {
    super(message);
    this.name = "AIProviderError";
    this.kind = kind;
    if (status !== undefined) this.status = status;
  }
}

function firstEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** The first job-specific variable that is set, with its name (for error messages). */
function jobEnv(
  job: ModelJob | undefined,
  field: "MODEL" | "BASE_URL" | "API_KEY" | "AUTH_SCHEME" | "TIMEOUT_MS",
): { name: string; value: string } | null {
  for (const prefix of job ? JOB_PREFIXES[job] : []) {
    // PLANNER_BASE_URL, or the longer PLANNER_MODEL_BASE_URL spelling.
    const names = field === "MODEL" ? [`${prefix}_MODEL`] : [`${prefix}_${field}`, `${prefix}_MODEL_${field}`];
    for (const name of names) {
      const value = firstEnv(name);
      if (value) return { name, value };
    }
  }
  return null;
}

function resolveProviderKind(): ProviderKind | null {
  // Prefer NVIDIA when its key is set (NVIDIA_* or legacy NVAPI_* alias).
  if (firstEnv("NVIDIA_API_KEY", "NVAPI_API_KEY")) return "nvidia";
  if (firstEnv("OPENAI_API_KEY")) return "openai";
  return null;
}

interface ProviderConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  supportsJsonResponseFormat: boolean;
  maxTokensField: "max_tokens" | "max_completion_tokens";
  /**
   * "bearer" (default) sends `Authorization: Bearer <key>`. "basic" sends `Authorization: Basic <key>`,
   * for endpoints behind a proxy that wants HTTP Basic auth; the key is then base64 of "user:password".
   */
  authScheme: "bearer" | "basic";
  timeoutMs: number;
  /** Variable names, so errors say what to check. */
  keyVar: string;
  modelVar: string;
}

function isOpenAiHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === "api.openai.com";
  } catch {
    return false;
  }
}

export function getConfig(job?: ModelJob): ProviderConfig {
  const kind = resolveProviderKind();
  const key = jobEnv(job, "API_KEY");
  const base = jobEnv(job, "BASE_URL");
  const model = jobEnv(job, "MODEL");
  const scheme = jobEnv(job, "AUTH_SCHEME");
  const timeout = Number(jobEnv(job, "TIMEOUT_MS")?.value);

  if (!kind && !key) {
    throw new AIProviderError(
      "No AI API key configured. Set NVIDIA_API_KEY (or OPENAI_API_KEY) in your environment.",
      "missing_key",
    );
  }

  const defaults =
    kind === "nvidia"
      ? {
          keyVar: firstEnv("NVIDIA_API_KEY") ? "NVIDIA_API_KEY" : "NVAPI_API_KEY",
          apiKey: firstEnv("NVIDIA_API_KEY", "NVAPI_API_KEY")!,
          modelVar: "NVIDIA_MODEL",
          // Model id may include slashes (e.g. nvidia/nemotron-3.5-bolt-e4b);
          // it is sent only in the JSON body, never as a URL path segment.
          model: firstEnv("NVIDIA_MODEL", "NVAPI_MODEL") || NVIDIA_DEFAULT_MODEL,
          baseUrl: firstEnv("NVIDIA_BASE_URL", "NVAPI_BASE_URL") || NVIDIA_DEFAULT_BASE_URL,
        }
      : {
          keyVar: "OPENAI_API_KEY",
          apiKey: firstEnv("OPENAI_API_KEY") ?? "",
          modelVar: "OPENAI_MODEL",
          model: firstEnv("OPENAI_MODEL") || OPENAI_DEFAULT_MODEL,
          baseUrl: firstEnv("OPENAI_BASE_URL") || OPENAI_DEFAULT_BASE_URL,
        };

  const baseUrl = (base?.value ?? defaults.baseUrl).replace(/\/$/, "");
  return {
    apiKey: key?.value ?? defaults.apiKey,
    keyVar: key?.name ?? defaults.keyVar,
    model: model?.value ?? defaults.model,
    modelVar: model?.name ?? defaults.modelVar,
    baseUrl,
    // Many NVIDIA NIM models reject response_format; rely on prompt + parseJsonObject there.
    supportsJsonResponseFormat: base ? isOpenAiHost(baseUrl) : kind === "openai",
    maxTokensField: "max_tokens",
    authScheme: scheme?.value.toLowerCase() === "basic" ? "basic" : "bearer",
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS[job ?? "default"],
  };
}

function mapHttpError(status: number, config: ProviderConfig): AIProviderError {
  if (status === 401 || status === 403) {
    return new AIProviderError(`The AI service rejected the API key. Check ${config.keyVar}.`, "provider", status);
  }
  if (status === 404) {
    return new AIProviderError(`Model not available. Check ${config.modelVar} (now "${config.model}").`, "provider", status);
  }
  if (status === 429) {
    return new AIProviderError(
      "The AI service is rate-limiting requests. Wait a minute and try again.",
      "rate_limit",
      status,
    );
  }
  if (status >= 500) {
    return new AIProviderError("The AI service had a server error. Please try again.", "provider", status);
  }
  return new AIProviderError("The AI service could not complete this request. Please try again.", "provider", status);
}

/** How long to wait before the next attempt: the server's Retry-After, else exponential backoff with jitter. */
export function retryDelayMs(attempt: number, retryAfter: string | null, now = Date.now()): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now;
    if (Number.isFinite(ms) && ms >= 0) return Math.min(ms, retryPolicy.maxDelayMs);
  }
  const backoff = retryPolicy.baseDelayMs * 2 ** (attempt - 1);
  const jitter = Math.random() * retryPolicy.baseDelayMs * 0.25;
  return Math.min(backoff + jitter, retryPolicy.maxDelayMs);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let callSeq = 0;

function clipSummary(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= 180) return oneLine;
  return `${oneLine.slice(0, 179)}…`;
}

function readUsage(value: unknown): TokenUsage | null {
  if (typeof value !== "object" || value === null) return null;
  const usage = value as Record<string, unknown>;
  const prompt = usage.prompt_tokens;
  const completion = usage.completion_tokens;
  const total = usage.total_tokens;
  if (
    typeof prompt !== "number" ||
    typeof completion !== "number" ||
    typeof total !== "number"
  ) {
    return null;
  }
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: total,
  };
}

/** The request as it is kept in the run log: inline images are replaced by their size. */
export function redactRequest(body: Record<string, unknown>): Record<string, unknown> {
  const redact = (value: unknown): unknown => {
    if (typeof value === "string" && value.startsWith("data:")) {
      return `[inline ${value.slice(5, value.indexOf(";"))}, ${Math.round((value.length * 3) / 4 / 1024)} KB]`;
    }
    if (Array.isArray(value)) return value.map(redact);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redact(inner)]));
    }
    return value;
  };
  return redact(body) as Record<string, unknown>;
}

function emitCall(event: Omit<CallEvent, "type" | "purpose" | "inputSummary"> & {
  purpose?: string;
  inputSummary?: string;
}): void {
  const scope = modelCallScope.getStore();
  if (!scope) return;
  scope.emit({
    type: "call",
    purpose: event.purpose ?? scope.purpose,
    inputSummary: event.inputSummary ?? scope.inputSummary,
    ...event,
  });
}

/**
 * One chat completion. Rate limits, timeouts, network errors, and 5xx responses are retried
 * (retryPolicy.attempts in total) before the error reaches the caller. Every call is reported
 * to the current trackModelCall scope, with its full request and response for the run log.
 */
async function chatCompletion(
  body: Record<string, unknown>,
  options: { allowToolCalls?: boolean; job?: ModelJob; timeoutMs?: number } = {},
): Promise<ModelCompletion> {
  const config = getConfig(options.job);
  // An explicit model in the body wins over the job's configured model.
  const model = typeof body.model === "string" && body.model ? body.model : config.model;
  const requestBody = { ...body, model };
  const request = redactRequest(requestBody);
  const started = performance.now();
  const id = `call-${++callSeq}`;
  const elapsed = () => Math.round(performance.now() - started);

  const fail = (error: AIProviderError, attempts: number, response?: unknown) => {
    emitCall({
      id,
      status: "failed",
      model,
      outputSummary: error.message,
      durationMs: elapsed(),
      usage: null,
      detail: { request, response, error: error.message, attempts },
    });
  };

  emitCall({ id, status: "in_progress", model });

  for (let attempt = 1; ; attempt += 1) {
    const controller = new AbortController();
    // A long reply may need longer than the job's usual limit, but never less.
    const timeout = setTimeout(() => controller.abort(), Math.max(config.timeoutMs, options.timeoutMs ?? 0));
    let retryable: AIProviderError;
    let retryAfter: string | null = null;

    try {
      const response = await fetch(`${config.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `${config.authScheme === "basic" ? "Basic" : "Bearer"} ${config.apiKey}`,
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (!response.ok) {
        // Never leak raw provider payloads or keys to callers; the run log keeps the body.
        const error = mapHttpError(response.status, config);
        const errorBody = await response.text().catch(() => "");
        if (!RETRYABLE_STATUS.has(response.status) || attempt >= retryPolicy.attempts) {
          fail(error, attempt, { status: response.status, body: errorBody.slice(0, 4000) });
          throw error;
        }
        retryable = error;
        retryAfter = response.headers.get("retry-after");
      } else {
        const data = (await response.json()) as {
          choices?: Array<{
            message?: {
              content?: string | null;
              tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
            };
          }>;
          usage?: unknown;
        };

        const message = data.choices?.[0]?.message;
        const content = message?.content?.trim() ?? "";
        const toolCalls: ToolCall[] = options.allowToolCalls
          ? (message?.tool_calls ?? []).flatMap((call, index) =>
              call.function?.name
                ? [
                    {
                      id: call.id || `tool-${callSeq}-${index}`,
                      name: call.function.name,
                      arguments: call.function.arguments || "{}",
                    },
                  ]
                : [],
            )
          : [];
        // In a tool conversation an empty turn is the caller's to handle (it nudges or retries).
        if (!content && toolCalls.length === 0 && !options.allowToolCalls) {
          const error = new AIProviderError(
            "The AI service returned an empty response. Please try again.",
            "empty",
          );
          fail(error, attempt, data);
          throw error;
        }

        const completion: ModelCompletion = {
          content,
          model,
          durationMs: elapsed(),
          usage: readUsage(data.usage),
        };
        if (toolCalls.length > 0) completion.toolCalls = toolCalls;
        emitCall({
          id,
          status: "completed",
          model,
          outputSummary: clipSummary(
            toolCalls.length > 0
              ? `Calls ${toolCalls.map((call) => call.name).join(", ")}${content ? `. ${content}` : ""}`
              : content,
          ),
          durationMs: completion.durationMs,
          usage: completion.usage,
          detail: { request, response: data, attempts: attempt },
        });
        return completion;
      }
    } catch (error) {
      if (error instanceof AIProviderError) throw error;
      retryable =
        error instanceof Error && error.name === "AbortError"
          ? new AIProviderError(
              "The request timed out. Please try again with a smaller image or simpler context.",
              "timeout",
            )
          : new AIProviderError("Something went wrong talking to the AI service. Please try again.", "provider");
      if (attempt >= retryPolicy.attempts) {
        fail(retryable, attempt);
        throw retryable;
      }
    } finally {
      clearTimeout(timeout);
    }

    const delay = retryDelayMs(attempt, retryAfter);
    emitCall({
      id,
      status: "in_progress",
      model,
      outputSummary: `${retryable.message} Retrying in ${(delay / 1000).toFixed(1)}s (attempt ${attempt + 1} of ${retryPolicy.attempts}).`,
    });
    await sleep(delay);
  }
}

function jsonRepairPrompt(raw: string, schemaHint?: string): string {
  return [
    "Convert the following text into ONE JSON object and nothing else.",
    "No markdown, no preface, no trailing text.",
    "Every string value must be a non-empty phrase grounded in the text. Never use an empty string.",
    "Where the shape shows an array, return an array of strings. Use [] only when the text says there are none.",
    schemaHint
      ? `Required shape:\n${schemaHint}`
      : "Preserve the JSON fields requested in the text.",
    "",
    "Text:",
    raw,
  ].join("\n");
}

/**
 * llama-3.2 vision answers in prose even when asked for JSON.
 * Keep a valid object as-is; otherwise ask the same model (text-only) to format it.
 */
async function repairJsonObject(
  raw: string,
  schemaHint?: string,
): Promise<ModelCompletion> {
  const { maxTokensField } = getConfig("text");
  const parent = modelCallScope.getStore();
  const run = () =>
    chatCompletion(
      {
        temperature: 0,
        [maxTokensField]: 2048,
        messages: [
          { role: "system", content: "You output valid JSON only." },
          { role: "user", content: jsonRepairPrompt(raw, schemaHint) },
        ],
      },
      { job: "text" },
    );

  const repaired = parent
    ? await modelCallScope.run(
        {
          ...parent,
          purpose: "Repair malformed JSON",
          inputSummary: "The model response was not valid JSON.",
        },
        run,
      )
    : await run();

  return {
    ...repaired,
    content: extractJsonObjectText(repaired.content) ?? repaired.content,
  };
}

export class OpenAIProvider implements AIProvider {
  async analyzeImage(input: {
    imageDataUrl: string;
    prompt: string;
    jsonSchemaHint?: string;
  }): Promise<ModelCompletion> {
    const { supportsJsonResponseFormat, maxTokensField } = getConfig("vision");
    const systemParts = [
      "You are a careful visual analyst for photography. Respond with valid JSON only.",
      "Never invent people, places, objects, events, or circumstances that cannot reasonably be inferred from the image.",
    ];
    if (input.jsonSchemaHint) {
      systemParts.push(`JSON shape hint: ${input.jsonSchemaHint}`);
    }

    const raw = await chatCompletion({
      ...(supportsJsonResponseFormat
        ? { response_format: { type: "json_object" } }
        : {}),
      [maxTokensField]: 2048,
      messages: [
        { role: "system", content: systemParts.join(" ") },
        {
          role: "user",
          content: [
            { type: "text", text: input.prompt },
            {
              type: "image_url",
              image_url: { url: input.imageDataUrl },
            },
          ],
        },
      ],
    }, { job: "vision" });

    if (extractJsonObjectText(raw.content)) {
      return { ...raw, content: extractJsonObjectText(raw.content) ?? raw.content };
    }
    return repairJsonObject(raw.content, input.jsonSchemaHint ?? input.prompt);
  }

  async generateText(input: {
    prompt: string;
    json?: boolean;
    images?: string[];
    job?: "text" | "caption" | "planner";
    maxTokens?: number;
    timeoutMs?: number;
  }): Promise<ModelCompletion> {
    const job = input.job ?? "text";
    const { supportsJsonResponseFormat, maxTokensField } = getConfig(job);
    const wantJson = Boolean(input.json);
    const userContent = input.images?.length
      ? [
          { type: "text", text: input.prompt },
          ...input.images.map((url) => ({ type: "image_url", image_url: { url } })),
        ]
      : input.prompt;

    const raw = await chatCompletion({
      ...(wantJson && supportsJsonResponseFormat
        ? { response_format: { type: "json_object" } }
        : {}),
      [maxTokensField]: input.maxTokens ?? 2048,
      messages: [
        {
          role: "system",
          content: wantJson
            ? "You are a precise writing assistant. Respond with valid JSON only."
            : "You are a precise writing assistant.",
        },
        { role: "user", content: userContent },
      ],
    }, { job, timeoutMs: input.timeoutMs });

    if (!wantJson) return raw;
    if (extractJsonObjectText(raw.content)) {
      return { ...raw, content: extractJsonObjectText(raw.content) ?? raw.content };
    }
    return repairJsonObject(raw.content, input.prompt);
  }

  async chatWithTools(input: {
    messages: ChatMessage[];
    tools: ToolSpec[];
    model?: string;
  }): Promise<ModelCompletion> {
    const { maxTokensField } = getConfig("planner");
    return chatCompletion(
      {
        ...(input.model ? { model: input.model } : {}),
        temperature: 0.4,
        // A turn may place a whole plan; small caps cut tool calls off mid-JSON.
        [maxTokensField]: 4096,
        messages: input.messages,
        tools: input.tools.map((tool) => ({ type: "function", function: tool })),
        tool_choice: "auto",
      },
      { allowToolCalls: true, job: "planner" },
    );
  }
}

let cachedProvider: AIProvider | null = null;

export function getAIProvider(): AIProvider {
  if (!cachedProvider) {
    cachedProvider = new OpenAIProvider();
  }
  return cachedProvider;
}
