import { existsSync, readFileSync } from "fs";
import sharp from "sharp";

import { resolveImageFile } from "@/lib/library/content";
import type { ImageRecord } from "@/types/agent";

/**
 * A small JPEG data URL of a library photo, for a model to look at; null when the file is
 * missing or unreadable. 512 px on the long side is enough to judge a frame and keeps requests small.
 */
export async function photoDataUrl(photo: Pick<ImageRecord, "id" | "file">, size = 512): Promise<string | null> {
  try {
    const file = resolveImageFile(photo);
    if (!existsSync(file)) return null;
    const bytes = await sharp(readFileSync(file)).resize(size, size, { fit: "inside" }).jpeg({ quality: 80 }).toBuffer();
    return `data:image/jpeg;base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
}
