import { readFileSync } from "fs";
import path from "path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";

import { decodeHeic, isDisplayP3, isHeic, p3ToSrgb } from "@/lib/library/heic";
import { dHash, hammingDistance, ImageRejectedError, NEAR_DUPLICATE_DISTANCE, normalizeForInstagram } from "@/lib/library/imageProcessing";

/** 1440x960 HEIC from the heic2any demo (MIT). No EXIF, no colour profile. */
const sample = readFileSync(path.join(import.meta.dirname, "fixtures", "sample.heic"));

describe("isHeic", () => {
  it("recognises HEIC by its bytes, not its name", async () => {
    expect(isHeic(sample)).toBe(true);
    const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } }).jpeg().toBuffer();
    expect(isHeic(jpeg)).toBe(false);
  });

  it("leaves AVIF to sharp", async () => {
    const avif = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } }).avif().toBuffer();
    expect(isHeic(avif)).toBe(false);
  });
});

describe("decodeHeic", () => {
  it("decodes to an upright PNG with no metadata that ingest can normalise", async () => {
    const decoded = await decodeHeic(sample);
    const meta = await sharp(decoded.bytes).metadata();
    expect(meta.format).toBe("png");
    expect([meta.width, meta.height]).toEqual([1440, 960]);
    // No orientation tag, so the normaliser cannot rotate it a second time.
    expect(meta.orientation).toBeUndefined();
    expect(meta.exif).toBeUndefined();
    expect(decoded.notes).toEqual(["Converted from HEIC."]);

    const out = await normalizeForInstagram(decoded.bytes);
    const outMeta = await sharp(out.bytes).metadata();
    expect(outMeta.format).toBe("jpeg");
    expect(outMeta.exif).toBeUndefined();
  });

  it("rejects a broken HEIC with a reason", async () => {
    await expect(decodeHeic(sample.subarray(0, 4000))).rejects.toBeInstanceOf(ImageRejectedError);
  });

  it("hashes like a JPEG of the same photo, so duplicates across formats are caught", async () => {
    const decoded = await decodeHeic(sample);
    const jpeg = await sharp(decoded.bytes).resize(1080).jpeg({ quality: 80 }).toBuffer();
    expect(hammingDistance(await dHash(decoded.bytes), await dHash(jpeg))).toBeLessThanOrEqual(NEAR_DUPLICATE_DISTANCE);
  });
});

describe("Display P3", () => {
  it("is detected from an ICC description or an nclx box", () => {
    expect(isDisplayP3(Buffer.alloc(0), Buffer.from("....desc Display P3...", "latin1"))).toBe(true);
    expect(isDisplayP3(Buffer.alloc(0), Buffer.from("....desc sRGB IEC61966-2.1", "latin1"))).toBe(false);
    const nclx = (primaries: number) => {
      const box = Buffer.alloc(12);
      box.write("colrnclx", 0, "latin1");
      box.writeUInt16BE(primaries, 8);
      return box;
    };
    expect(isDisplayP3(nclx(12), undefined)).toBe(true);
    expect(isDisplayP3(nclx(1), undefined)).toBe(false);
  });

  it("converts to sRGB: greys and white stay, saturated colours get more saturated", () => {
    const pixels = new Uint8Array([200, 60, 60, 255, 128, 128, 128, 255, 255, 255, 255, 255]);
    p3ToSrgb(pixels, 4);
    // sharp's own P3 -> sRGB conversion gives 217, 42, 53 for this red.
    expect(Math.abs(pixels[0]! - 217)).toBeLessThanOrEqual(1);
    expect(Math.abs(pixels[1]! - 42)).toBeLessThanOrEqual(1);
    expect(Math.abs(pixels[2]! - 53)).toBeLessThanOrEqual(1);
    expect([...pixels.subarray(4, 12)]).toEqual([128, 128, 128, 255, 255, 255, 255, 255]);
  });
});
