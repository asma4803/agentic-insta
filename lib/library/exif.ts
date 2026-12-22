/**
 * Capture time of a photo, read from its EXIF block before ingest strips the metadata.
 * Only the tags needed for that: DateTimeOriginal (0x9003), DateTimeDigitized (0x9004),
 * and the IFD0 DateTime (0x0132) as a last resort. Times are local wall-clock, as cameras
 * record them: "YYYY-MM-DDTHH:MM:SS" with no zone.
 */

const DATE_TIME = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/;

function valid(year: number, month: number, day: number, hour: number, minute: number, second: number): boolean {
  return year >= 1990 && month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour < 24 && minute < 60 && second < 61;
}

function format(parts: number[]): string | null {
  const [year, month, day, hour, minute, second] = parts as [number, number, number, number, number, number];
  if (!valid(year, month, day, hour, minute, second)) return null;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

/** The capture time from a raw EXIF buffer (as sharp's metadata().exif returns it), or null. */
export function exifCaptureTime(exif: Buffer | undefined | null): string | null {
  if (!exif || exif.length < 14) return null;
  try {
    const base = exif.toString("latin1", 0, 6) === "Exif\0\0" ? 6 : 0;
    const order = exif.toString("latin1", base, base + 2);
    if (order !== "II" && order !== "MM") return null;
    const little = order === "II";
    const u16 = (at: number) => (little ? exif.readUInt16LE(base + at) : exif.readUInt16BE(base + at));
    const u32 = (at: number) => (little ? exif.readUInt32LE(base + at) : exif.readUInt32BE(base + at));

    const readIfd = (offset: number) => {
      const entries = new Map<number, { count: number; value: number }>();
      const count = u16(offset);
      for (let i = 0; i < count; i += 1) {
        const at = offset + 2 + i * 12;
        entries.set(u16(at), { count: u32(at + 4), value: u32(at + 8) });
      }
      return entries;
    };
    const readTime = (entry: { count: number; value: number } | undefined) => {
      if (!entry || entry.count < 19) return null;
      const match = exif.toString("latin1", base + entry.value, base + entry.value + 19).match(DATE_TIME);
      return match ? format(match.slice(1).map(Number)) : null;
    };

    const ifd0 = readIfd(u32(4));
    const exifPointer = ifd0.get(0x8769);
    const exifIfd = exifPointer ? readIfd(exifPointer.value) : new Map();
    return readTime(exifIfd.get(0x9003)) ?? readTime(exifIfd.get(0x9004)) ?? readTime(ifd0.get(0x0132));
  } catch {
    return null;
  }
}

/** Phone cameras name files by capture time, e.g. 20261016_093948.jpg or IMG_20261016_093948. */
export function captureTimeFromName(name: string): string | null {
  const match = name.match(/(20\d{2})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})/);
  return match ? format(match.slice(1).map(Number)) : null;
}
