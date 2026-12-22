import type { AIProvider, ChatMessage, ModelCompletion, ToolCall } from "@/lib/ai/provider";
import type { ImageRecord, InstagramPage, Topic } from "@/types/agent";

export const page: InstagramPage = {
  handle: "test_page",
  displayName: "Test Page",
  niche: "Quiet everyday photographs",
  audience: "People who save calm posts",
  voice: "Warm, plain, specific.",
  language: "English",
  themes: ["quiet-morning", "city-walk"],
  captionLength: "short",
  alwaysHashtags: ["#test_page"],
  neverHashtags: ["#followforfollow"],
  avoid: ["hard-sell CTAs"],
  timezone: "Asia/Karachi",
  // One time a day keeps slot ids predictable: one slot per day.
  postingWindows: { weekday: ["19:00"], weekend: ["19:00"] },
};

export const topics: Topic[] = [
  { id: "morning", theme: "quiet-morning", title: "Quiet morning", idea: "Soft light.", moods: ["reflective"], hooks: ["Light comes first."], avoid: [] },
  { id: "walk", theme: "city-walk", title: "City walk", idea: "Wet pavement.", moods: ["casual"], hooks: [], avoid: [] },
];

export function photo(id: string, theme: string): ImageRecord {
  return {
    id,
    file: `${id}.jpg`,
    description: `A photo ${id} in soft light.`,
    themes: [theme],
    moods: ["reflective", "casual"],
    subjects: ["window"],
    status: "available",
    tags: ["window", "soft light"],
    strength: 6,
    capturedAt: null,
    seriesId: null,
  };
}

const completion = (content: string, toolCalls?: ToolCall[]): ModelCompletion => ({
  content,
  model: "fake-model",
  durationMs: 1,
  usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  ...(toolCalls ? { toolCalls } : {}),
});

type Step = Error | { content?: string; calls?: Array<{ name: string; args?: Record<string, unknown> }> };

/**
 * A provider that plays back a script: one entry per chatWithTools turn, and one per
 * generateText call. An Error entry is thrown instead of answered.
 */
export function scriptedProvider(script: { turns?: Step[]; texts?: Array<string | Error> }) {
  const turns = [...(script.turns ?? [])];
  const texts = [...(script.texts ?? [])];
  const seen: ChatMessage[][] = [];
  const textInputs: Array<Parameters<AIProvider["generateText"]>[0]> = [];
  let toolSeq = 0;
  const provider: AIProvider = {
    async analyzeImage() {
      throw new Error("not scripted");
    },
    async generateText(input) {
      textInputs.push(input);
      const next = texts.shift();
      if (next === undefined) throw new Error("text script exhausted");
      if (next instanceof Error) throw next;
      return completion(next);
    },
    async chatWithTools({ messages }) {
      seen.push(structuredClone(messages));
      const next = turns.shift();
      if (next === undefined) return completion("");
      if (next instanceof Error) throw next;
      return completion(
        next.content ?? "",
        next.calls?.map((call) => ({ id: `t${++toolSeq}`, name: call.name, arguments: JSON.stringify(call.args ?? {}) })),
      );
    },
  };
  return { provider, seen, textInputs };
}

/** The text of every tool result the planner sent back to the model, in order. */
export function toolResults(seen: ChatMessage[][]): string[] {
  const last = seen.at(-1) ?? [];
  return last.flatMap((message) => (message.role === "tool" ? [message.content] : []));
}
