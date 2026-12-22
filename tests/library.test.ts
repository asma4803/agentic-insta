import { describe, expect, it } from "vitest";

import { captureTimeFromName, exifCaptureTime } from "@/lib/library/exif";
import { groupSeries } from "@/lib/library/series";
import { validateTags } from "@/lib/skills/tagImage";

import { page } from "./fixtures";

/** A minimal little-endian EXIF block: IFD0 with DateTime and a pointer to an Exif IFD with DateTimeOriginal. */
function exifBlock(original: string | null, modified: string): Buffer {
  const entry = (tag: number, type: number, count: number, value: number) => {
    const buffer = Buffer.alloc(12);
    buffer.writeUInt16LE(tag, 0);
    buffer.writeUInt16LE(type, 2);
    buffer.writeUInt32LE(count, 4);
    buffer.writeUInt32LE(value, 8);
    return buffer;
  };
  const ifd0At = 8;
  const exifIfdAt = ifd0At + 2 + 2 * 12 + 4;
  const modifiedAt = exifIfdAt + 2 + 12 + 4;
  const originalAt = modifiedAt + 20;
  const tiff = Buffer.concat([
    Buffer.from("II*\0", "latin1"),
    Buffer.from([ifd0At, 0, 0, 0]),
    Buffer.from([2, 0]),
    entry(0x0132, 2, 20, modifiedAt),
    entry(0x8769, 4, 1, exifIfdAt),
    Buffer.alloc(4),
    Buffer.from([original ? 1 : 0, 0]),
    original ? entry(0x9003, 2, 20, originalAt) : Buffer.alloc(12),
    Buffer.alloc(4),
    Buffer.from(`${modified}\0`, "latin1"),
    Buffer.from(`${original ?? "".padEnd(19)}\0`, "latin1"),
  ]);
  return Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
}

describe("capture time", () => {
  it("prefers DateTimeOriginal over the modified time", () => {
    expect(exifCaptureTime(exifBlock("2026:10:16 09:39:48", "2026:11:01 12:00:00"))).toBe("2026-10-16T09:39:48");
  });

  it("falls back to the IFD0 DateTime, and to null for junk", () => {
    expect(exifCaptureTime(exifBlock(null, "2026:11:01 12:00:00"))).toBe("2026-11-01T12:00:00");
    expect(exifCaptureTime(Buffer.from("not exif at all"))).toBeNull();
    expect(exifCaptureTime(undefined)).toBeNull();
  });

  it("reads phone-style file names", () => {
    expect(captureTimeFromName("20261016_093948.jpg")).toBe("2026-10-16T09:39:48");
    expect(captureTimeFromName("IMG_20261105-095510 (1).jpg")).toBe("2026-11-05T09:55:10");
    expect(captureTimeFromName("alley-lamps.jpg")).toBeNull();
    expect(captureTimeFromName("20261399_093948.jpg")).toBeNull();
  });
});

describe("groupSeries", () => {
  it("chains photos taken minutes apart and leaves the rest alone", () => {
    const series = groupSeries([
      { id: "a", capturedAt: "2026-10-16T09:39:48", phash: null },
      { id: "b", capturedAt: "2026-10-16T09:47:04", phash: null },
      { id: "c", capturedAt: "2026-10-16T10:00:00", phash: null }, // 13 min after b: chained
      { id: "d", capturedAt: "2026-10-16T11:00:00", phash: null },
      { id: "e", capturedAt: null, phash: "0000000000000000" },
      { id: "f", capturedAt: null, phash: "000000000000000f" }, // 4 bits from e
      { id: "g", capturedAt: null, phash: "ffffffffffffffff" },
    ]);
    expect(series.get("a")).toBe("series-a");
    expect(series.get("b")).toBe("series-a");
    expect(series.get("c")).toBe("series-a");
    expect(series.get("d")).toBeNull();
    expect(series.get("e")).toBe(series.get("f"));
    expect(series.get("e")).not.toBeNull();
    expect(series.get("g")).toBeNull();
  });
});

describe("validateTags", () => {
  it("keeps open tags and a clamped strength, and allows no theme", () => {
    const tags = validateTags(
      {
        description: "A white flower held in a hand.",
        subjects: ["flower", "hand"],
        tags: ["White Flower", "#hand", "morning light", "a tag that is far too long to keep", "hand"],
        strength: "12",
        moods: ["Reflective", "angry"],
        themes: ["flowers"],
      },
      page,
    );
    expect(tags.tags).toEqual(["white flower", "hand", "morning light"]);
    expect(tags.strength).toBe(10);
    expect(tags.moods).toEqual(["reflective"]);
    expect(tags.themes).toEqual([]);
    expect(tags.notes[0]).toContain("new topic");
  });
});
