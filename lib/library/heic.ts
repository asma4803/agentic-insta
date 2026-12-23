import decode from "heic-decode";
import sharp from "sharp";

import { ImageRejectedError } from "@/lib/library/imageProcessing";

/**
 * HEIC (the iPhone camera format) support. The prebuilt sharp can read a HEIC's metadata
 * but has no HEVC decoder, so the pixels are decoded by libheif compiled to WebAssembly.
 * The result is a lossless PNG that the rest of ingest treats like any other photo, so
 * the photo is compressed once, at the final JPEG step.
 */

const HEIC_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs"]);
const GENERIC_BRANDS = new Set(["mif1", "msf1"]);

/** True for a HEIF file holding HEVC images (HEIC). AVIF, which sharp reads itself, is false. */
export function isHeic(bytes: Buffer): boolean {
  if (bytes.length < 16 || bytes.toString("latin1", 4, 8) !== "ftyp") return false;
  const boxSize = Math.min(bytes.readUInt32BE(0), bytes.length);
  const brands: string[] = [bytes.toString("latin1", 8, 12)];
  for (let at = 16; at + 4 <= boxSize; at += 4) brands.push(bytes.toString("latin1", at, at + 4));
  if (brands.some((brand) => brand === "avif" || brand === "avis")) return false;
  return brands.some((brand) => HEIC_BRANDS.has(brand)) || GENERIC_BRANDS.has(brands[0]!);
}

/**
 * Whether the photo's colours are Display P3, the iPhone's wide gamut: from an ICC profile
 * whose description names it, or from an nclx colour box with P3 primaries (code 12).
 */
export function isDisplayP3(bytes: Buffer, icc: Buffer | undefined): boolean {
  if (icc) return /Display P3|P3 D65/.test(icc.toString("latin1"));
  const at = bytes.indexOf("colrnclx", 0, "latin1");
  return at >= 0 && at + 10 <= bytes.length && bytes.readUInt16BE(at + 8) === 12;
}

// Display P3 and sRGB share the sRGB transfer curve and D65 white; only the primaries differ.
const P3_TO_SRGB = [
  [1.2249401, -0.2249404, 0],
  [-0.0420569, 1.0420571, 0],
  [-0.0196376, -0.0786361, 1.0982735],
] as const;

const TO_LINEAR = Float32Array.from({ length: 256 }, (_, value) => {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
});

const ENCODE_STEPS = 4096;
const TO_SRGB = Uint8Array.from({ length: ENCODE_STEPS + 1 }, (_, step) => {
  const v = step / ENCODE_STEPS;
  const encoded = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, encoded)) * 255);
});

function encode(linear: number): number {
  return TO_SRGB[Math.round(Math.min(1, Math.max(0, linear)) * ENCODE_STEPS)]!;
}

/** Convert RGB(A) pixels from Display P3 to sRGB in place. Colours outside sRGB are clipped. */
export function p3ToSrgb(pixels: Uint8Array | Uint8ClampedArray, channels: 3 | 4): void {
  const [r, g, b] = P3_TO_SRGB;
  for (let at = 0; at + 2 < pixels.length; at += channels) {
    const red = TO_LINEAR[pixels[at]!]!;
    const green = TO_LINEAR[pixels[at + 1]!]!;
    const blue = TO_LINEAR[pixels[at + 2]!]!;
    pixels[at] = encode(r[0] * red + r[1] * green + r[2] * blue);
    pixels[at + 1] = encode(g[0] * red + g[1] * green + g[2] * blue);
    pixels[at + 2] = encode(b[0] * red + b[1] * green + b[2] * blue);
  }
}

export interface DecodedPhoto {
  /** Lossless PNG in sRGB, upright, with no metadata. */
  bytes: Buffer;
  notes: string[];
}

/** Decode a HEIC into a PNG that sharp can process. Throws ImageRejectedError if it cannot. */
export async function decodeHeic(bytes: Buffer): Promise<DecodedPhoto> {
  let image: Awaited<ReturnType<typeof decode>>;
  try {
    image = await decode({ buffer: bytes });
  } catch {
    throw new ImageRejectedError("This HEIC file could not be decoded. Export it as JPEG and drop it in the inbox again.");
  }
  const notes = ["Converted from HEIC."];
  let icc: Buffer | undefined;
  try {
    icc = (await sharp(bytes).metadata()).icc;
  } catch {
    // Metadata is optional; the pixels are what matter.
  }
  if (isDisplayP3(bytes, icc)) {
    p3ToSrgb(image.data, 4);
    notes.push("Colours converted from Display P3 to sRGB.");
  }
  const png = await sharp(Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength), {
    raw: { width: image.width, height: image.height, channels: 4 },
  })
    .removeAlpha()
    .png({ compressionLevel: 1 })
    .toBuffer();
  return { bytes: png, notes };
}
