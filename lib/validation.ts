import type { Mood, ResolvedFormat } from "@/types/agent";

function stripMarkdownFences(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  return trimmed;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapJsonRecord(value: unknown): Record<string, unknown> | null {
  if (isJsonRecord(value)) return value;
  if (Array.isArray(value) && value.length === 1 && isJsonRecord(value[0])) {
    return value[0];
  }
  return null;
}

function scanJsonObject(source: string): string | null {
  let searchFrom = 0;

  while (searchFrom < source.length) {
    const start = source.indexOf("{", searchFrom);
    if (start < 0) return null;

    let depth = 0;
    let inString = false;
    let escape = false;
    let found = false;

    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === "\\") escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const slice = source.slice(start, i + 1);
          try {
            const parsed = unwrapJsonRecord(JSON.parse(slice) as unknown);
            if (parsed) return JSON.stringify(parsed);
          } catch {
            // Try the next opening brace.
          }
          found = true;
          break;
        }
      }
    }

    searchFrom = found ? start + 1 : source.length;
  }

  return null;
}

/** Pull a JSON object out of prose, markdown fences, or a one-element array. */
export function extractJsonObjectText(raw: string): string | null {
  const source = stripMarkdownFences(raw);
  try {
    const parsed = unwrapJsonRecord(JSON.parse(source) as unknown);
    if (parsed) return JSON.stringify(parsed);
  } catch {
    // Fall through to a brace scan when the model adds a preface.
  }
  return scanJsonObject(source);
}

export function parseJsonObject(raw: string): unknown {
  const extracted = extractJsonObjectText(raw);
  if (!extracted) {
    throw new Error("malformed_json");
  }
  return JSON.parse(extracted) as unknown;
}

export function isMood(value: string): value is Mood {
  return (
    value === "inspirational" ||
    value === "funny" ||
    value === "reflective" ||
    value === "motivational" ||
    value === "casual"
  );
}

export function isResolvedFormat(value: string): value is ResolvedFormat {
  return value === "single" || value === "carousel";
}
