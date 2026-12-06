/**
 * Minimal frontmatter reader for topic notes. Supports the subset people write by hand:
 *
 * ---
 * theme: city-walk
 * moods: [reflective, casual]
 * avoid:
 *   - naming a neighborhood
 * ---
 * Body text…
 */

export type FrontmatterValue = string | string[];

export interface ParsedFrontmatter {
  data: Record<string, FrontmatterValue>;
  body: string;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function inlineList(value: string): string[] {
  return value
    .slice(1, -1)
    .split(",")
    .map(unquote)
    .filter(Boolean);
}

export function parseFrontmatter(text: string): ParsedFrontmatter {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\s*(?:\n|$)/);
  if (!match) return { data: {}, body: normalized.trim() };

  const data: Record<string, FrontmatterValue> = {};
  let listKey: string | null = null;

  for (const line of match[1]!.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;

    const item = line.match(/^\s+-\s+(.*)$/) ?? line.match(/^-\s+(.*)$/);
    if (item && listKey) {
      const current = data[listKey];
      const list = Array.isArray(current) ? current : [];
      const value = unquote(item[1]!);
      if (value) list.push(value);
      data[listKey] = list;
      continue;
    }

    const pair = line.match(/^([A-Za-z][\w-]*)\s*:\s*(.*)$/);
    if (!pair) continue;
    const key = pair[1]!;
    const raw = pair[2]!.trim();
    if (!raw) {
      listKey = key;
      data[key] = [];
    } else if (raw.startsWith("[") && raw.endsWith("]")) {
      listKey = null;
      data[key] = inlineList(raw);
    } else {
      listKey = null;
      data[key] = unquote(raw);
    }
  }

  return { data, body: normalized.slice(match[0].length).trim() };
}
