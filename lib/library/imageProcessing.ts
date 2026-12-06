import { createHash } from "crypto";
import sharp, { type Metadata } from "sharp";

/** Instagram feed limits for images: aspect ratio 4:5 to 1.91:1, width 320 to 1440, JPEG, at most 8 MB. */
export const IG_MIN_RATIO = 4 / 5;
export const IG_MAX_RATIO = 1.91;
export const IG_MIN_WIDTH = 320;
export const IG_MAX_WIDTH = 1440;
export const IG_MAX_BYTES = 8 * 1024 * 1024;

/** dHash distance at or below which two images count as the same photo. */
export const NEAR_DUPLICATE_DISTANCE = 4;

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * 64-bit difference hash: shrink to 9x8 grey, compare each pixel with its right neighbour.
 * Survives resizing and recompression, so it matches a photo against Instagram's copy of it.
 * Returned as 16 hex characters.
 */
export async function dHash(bytes: Buffer): Promise<string> {
  const pixels = await sharp(bytes)
    .autoOrient()
    .greyscale()
    .resize(9, 8, { fit: "fill" })
    .raw()
    .toBuffer();

  let hash = BigInt(0);
  for (let row = 0; row < 8; row += 1) {
    for (let col = 0; col < 8; col += 1) {
      const left = pixels[row * 9 + col]!;
      const right = pixels[row * 9 + col + 1]!;
      hash = (hash << BigInt(1)) | (left < right ? BigInt(1) : BigInt(0));
    }
  }
  return hash.toString(16).padStart(16, "0");
}

export function hammingDistance(a: string, b: string): number {
  let value = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let count = 0;
  while (value > BigInt(0)) {
    count += Number(value & BigInt(1));
    value >>= BigInt(1);
  }
  return count;
}

export interface NormalizedImage {
  bytes: Buffer;
  width: number;
  height: number;
  notes: string[];
}

export class ImageRejectedError extends Error {}

function ratioLabel(width: number, height: number): string {
  return (width / height).toFixed(2);
}

/**
 * Make a photo publishable as an Instagram feed image: apply EXIF rotation, crop to
 * the allowed aspect ratio (keeping the most salient region), cap the width at 1440,
 * and encode as sRGB JPEG with metadata (including GPS) stripped.
 */
export async function normalizeForInstagram(input: Buffer): Promise<NormalizedImage> {
  let metadata: Metadata;
  try {
    metadata = await sharp(input).metadata();
  } catch {
    throw new ImageRejectedError("This file is not an image that can be read.");
  }

  const sourceWidth = metadata.autoOrient?.width ?? metadata.width;
  const sourceHeight = metadata.autoOrient?.height ?? metadata.height;
  if (!sourceWidth || !sourceHeight) {
    throw new ImageRejectedError("The image size could not be read.");
  }

  const notes: string[] = [];
  const ratio = sourceWidth / sourceHeight;

  // Crop box in source pixels.
  let cropWidth = sourceWidth;
  let cropHeight = sourceHeight;
  if (ratio < IG_MIN_RATIO) {
    cropHeight = Math.floor(sourceWidth / IG_MIN_RATIO);
    notes.push(`Cropped from ${ratioLabel(sourceWidth, sourceHeight)} to 4:5 (too tall for the feed).`);
  } else if (ratio > IG_MAX_RATIO) {
    cropWidth = Math.floor(sourceHeight * IG_MAX_RATIO);
    notes.push(`Cropped from ${ratioLabel(sourceWidth, sourceHeight)} to 1.91:1 (too wide for the feed).`);
  }

  const outWidth = Math.min(cropWidth, IG_MAX_WIDTH);
  if (outWidth < IG_MIN_WIDTH) {
    throw new ImageRejectedError(
      `The image is ${sourceWidth}px wide after cropping; Instagram needs at least ${IG_MIN_WIDTH}px.`,
    );
  }
  // Clamp after rounding so the final ratio stays inside 4:5 .. 1.91:1.
  const outHeight = Math.min(
    Math.floor(outWidth / IG_MIN_RATIO),
    Math.max(Math.ceil(outWidth / IG_MAX_RATIO), Math.round((cropHeight * outWidth) / cropWidth)),
  );
  if (outWidth < cropWidth) {
    notes.push(`Resized from ${cropWidth}px to ${outWidth}px wide.`);
  }

  const encode = (quality: number) =>
    sharp(input)
      .autoOrient()
      .resize(outWidth, outHeight, { fit: "cover", position: sharp.strategy.attention })
      .toColourspace("srgb")
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();

  let bytes = await encode(90);
  if (bytes.length > IG_MAX_BYTES) {
    bytes = await encode(78);
  }
  if (bytes.length > IG_MAX_BYTES) {
    throw new ImageRejectedError("The image is still larger than 8 MB after compression.");
  }

  return { bytes, width: outWidth, height: outHeight, notes };
}
