// Every picture fits the provider before each call (PA3): no side over its limit, no file over its limit.
// A picture that is too big is shrunk and saved as a new file of the session beside the original, and the message
// (or queued message) points to the smaller copy from then on, so an old session heals at its next message.
// Only Node built-ins are used: PNG pictures are shrunk here (png.ts); JPEG, GIF and WebP cannot be shrunk without
// an outside program, so one of those that is too big makes the call fail with the reason, never sent to be refused.

import { readFile, writeFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { decodePng, encodePng, isPng, shrink } from "./png.ts";
import { insideFolder } from "./files.ts";
import type { Changes, LiveSession } from "./live.ts";
import type { ImageLimits, ImagePart, Message, Provider } from "../../providers/types.ts";

/** The limits used for a provider that names none: Claude's, the strictest known. */
export const DEFAULT_IMAGE_LIMITS: ImageLimits = { maxSide: 2000, maxBytes: 3_932_160 };

/** The most shrinking rounds when a shrunk PNG is still over the size limit. */
const ROUNDS = 8;

export function limitsOf(provider: Provider): ImageLimits {
  return provider.imageLimits ?? DEFAULT_IMAGE_LIMITS;
}

/** Width and height read from the start of a PNG, JPEG, GIF or WebP file; undefined when not known. */
export function pictureSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isPng(b) && b.length >= 24) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && b.toString("latin1", 0, 3) === "GIF") return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const kind = b.toString("latin1", 12, 16);
    if (kind === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (kind === "VP8L") {
      const bits = b.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    return undefined;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let at = 2;
    while (at + 9 < b.length) {
      if (b[at] !== 0xff) {
        at++;
        continue;
      }
      const marker = b[at + 1]!;
      if (marker === 0xff) {
        at++;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2;
        continue;
      }
      // Start-of-frame markers carry the size (not DHT c4, JPG c8, DAC cc).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
      }
      at += 2 + b.readUInt16BE(at + 2);
    }
  }
  return undefined;
}

const megabytes = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`;

/** Why a picture does not fit, in plain words; undefined when it fits. */
export function whyTooBig(bytes: Uint8Array, limits: ImageLimits): string | undefined {
  const size = pictureSize(bytes);
  if (!size) return "its size cannot be read (it is not a readable PNG, JPEG, GIF or WebP picture)";
  const problems: string[] = [];
  if (Math.max(size.width, size.height) > limits.maxSide) problems.push(`${size.width} × ${size.height} px (at most ${limits.maxSide} px a side)`);
  if (bytes.length > limits.maxBytes) problems.push(`${megabytes(bytes.length)} (at most ${megabytes(limits.maxBytes)})`);
  return problems.length === 0 ? undefined : `it is ${problems.join(" and ")}`;
}

/**
 * The picture made to fit: undefined when it already fits, else the bytes of a smaller PNG. Throws with the reason
 * when it cannot be made to fit (not a PNG, or broken).
 */
export function fitPicture(bytes: Uint8Array, limits: ImageLimits): Buffer | undefined {
  const why = whyTooBig(bytes, limits);
  if (why === undefined) return undefined;
  if (!isPng(bytes)) {
    throw new Error(`${why}, and this app can shrink only PNG pictures by itself`);
  }
  let picture;
  try {
    picture = decodePng(bytes);
  } catch (error) {
    throw new Error(`${why}, and it could not be shrunk: ${(error as Error).message}`);
  }
  let scale = Math.min(1, limits.maxSide / Math.max(picture.width, picture.height));
  for (let round = 0; round < ROUNDS; round++) {
    const width = Math.max(1, Math.floor(picture.width * scale));
    const height = Math.max(1, Math.floor(picture.height * scale));
    const smaller = width === picture.width && height === picture.height ? picture : shrink(picture, width, height);
    const encoded = encodePng(smaller);
    if (encoded.length <= limits.maxBytes) return encoded;
    scale *= Math.sqrt(limits.maxBytes / encoded.length) * 0.9;
  }
  throw new Error(`${why}, and even shrunk it stays over ${megabytes(limits.maxBytes)}`);
}

/** The file name of a fitted copy: images/0003.png → images/0003-fit2000.png. */
function fittedName(path: string, limits: ImageLimits): string {
  const base = path.slice(0, path.length - extname(path).length);
  return `${base}-fit${limits.maxSide}.png`;
}

/** The pictures of a message: its own and those inside tool results. */
function picturesOf(message: Message): ImagePart[] {
  return message.content.flatMap((part) => {
    if (part.type === "image") return [part];
    if (part.type === "toolResult") return part.content.filter((item): item is ImagePart => item.type === "image");
    return [];
  });
}

const keyOf = (path: string, limits: ImageLimits) => `${path}|${limits.maxSide}|${limits.maxBytes}`;

/** Whether every picture in the conversation and the queue is known to fit these limits (no file is read). */
export function allFitted(live: LiveSession, limits: ImageLimits): boolean {
  const parts = [...live.messages.flatMap(picturesOf), ...live.record.queue.flatMap((item) => item.images)];
  return parts.every((part) => live.fitted.has(keyOf(part.path, limits)));
}

/**
 * Fits every picture of the conversation and the queue to the limits. A shrunk copy is saved beside the original
 * and the part points to it (the message is rewritten, with a note in its facts). Throws with the reason when a
 * picture cannot be made to fit.
 */
export async function fitPictures(live: LiveSession, changes: Changes, limits: ImageLimits, providerLabel: string): Promise<void> {
  // One part object per picture: fitting changes it in place, then the message or the queue is saved.
  const fitOne = async (part: ImagePart): Promise<boolean> => {
    if (live.fitted.has(keyOf(part.path, limits))) return false;
    const bytes = new Uint8Array(await readFile(insideFolder(live.folder, part.path)));
    let fitted: Buffer | undefined;
    try {
      fitted = fitPicture(bytes, limits);
    } catch (error) {
      throw new Error(`The picture ${basename(part.path)} cannot be sent to ${providerLabel}: ${(error as Error).message}. ` +
        "Nothing was sent.");
    }
    if (fitted === undefined) {
      live.fitted.add(keyOf(part.path, limits));
      return false;
    }
    const name = fittedName(part.path, limits);
    await writeFile(insideFolder(live.folder, name), fitted);
    part.path = name;
    part.mediaType = "image/png";
    live.fitted.add(keyOf(name, limits));
    return true;
  };
  for (let index = 0; index < live.messages.length; index++) {
    const message = live.messages[index]!;
    const changed: string[] = [];
    for (const part of picturesOf(message)) {
      const before = part.path;
      if (await fitOne(part)) changed.push(`${before} → ${part.path}`);
    }
    if (changed.length > 0) changes.updated(live, index, `picture fitted for ${providerLabel}: ${changed.join(", ")}`);
  }
  let queueChanged = false;
  for (const item of live.record.queue) {
    for (const part of item.images) if (await fitOne(part)) queueChanged = true;
  }
  if (queueChanged) changes.saved(live);
}
