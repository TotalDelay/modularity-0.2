// Reading, shrinking and writing PNG pictures with Node's own zlib only (no outside program or package).
// Reads every PNG kind (grey, colour, palette, with or without alpha, 1 to 16 bits, interlaced or not; of an
// animated PNG only its first picture) into 8-bit RGBA, shrinks by averaging, and writes 8-bit RGB or RGBA.

import { crc32, deflateSync, inflateSync } from "node:zlib";

/** A picture in memory: 4 bytes (red, green, blue, alpha) per pixel, row after row. */
export type Rgba = { width: number; height: number; data: Uint8Array };

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Above this many pixels a picture is not decoded here (it would take gigabytes of memory). */
export const MAX_DECODE_PIXELS = 100_000_000;

/** The seven passes of an interlaced PNG: first column, first row, column step, row step. */
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const;

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && Buffer.from(bytes.buffer, bytes.byteOffset, 8).equals(SIGNATURE);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Undoes the filter of each row in place; rows start with their filter byte. */
function unfilter(raw: Uint8Array, start: number, rows: number, rowBytes: number, bpp: number): void {
  for (let y = 0; y < rows; y++) {
    const at = start + y * (rowBytes + 1);
    const filter = raw[at]!;
    const row = at + 1;
    const up = row - (rowBytes + 1);
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= bpp ? raw[row + i - bpp]! : 0;
      const above = y > 0 ? raw[up + i]! : 0;
      const corner = y > 0 && i >= bpp ? raw[up + i - bpp]! : 0;
      let add: number;
      if (filter === 0) add = 0;
      else if (filter === 1) add = left;
      else if (filter === 2) add = above;
      else if (filter === 3) add = (left + above) >> 1;
      else if (filter === 4) add = paeth(left, above, corner);
      else throw new Error(`the PNG has an unknown row filter ${filter}`);
      raw[row + i] = (raw[row + i]! + add) & 0xff;
    }
  }
}

/** Reads a PNG into 8-bit RGBA. Throws with a plain reason when it is broken or too large. */
export function decodePng(bytes: Uint8Array): Rgba {
  if (!isPng(bytes)) throw new Error("it is not a PNG file");
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0, height = 0, depth = 0, colour = -1, interlace = 0;
  let palette: Uint8Array | undefined;
  let transparency: Uint8Array | undefined;
  const parts: Uint8Array[] = [];
  let at = 8;
  while (at + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(at);
    const type = buffer.toString("latin1", at + 4, at + 8);
    const data = buffer.subarray(at + 8, at + 8 + length);
    if (data.length < length) throw new Error("the PNG file is cut off");
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8]!;
      colour = data[9]!;
      interlace = data[12]!;
    } else if (type === "PLTE") palette = data;
    else if (type === "tRNS") transparency = data;
    else if (type === "IDAT") parts.push(data);
    else if (type === "IEND") break;
    at += 12 + length;
  }
  const channels = CHANNELS[colour];
  if (channels === undefined || ![1, 2, 4, 8, 16].includes(depth)) throw new Error(`the PNG has an unknown kind (colour ${colour}, ${depth} bits)`);
  if (width === 0 || height === 0) throw new Error("the PNG has no size");
  if (width * height > MAX_DECODE_PIXELS) throw new Error(`the PNG is ${width} × ${height} px, too large to shrink here`);
  if (colour === 3 && !palette) throw new Error("the PNG has no palette");
  if (parts.length === 0) throw new Error("the PNG has no picture data");
  const raw = new Uint8Array(inflateSync(Buffer.concat(parts)));
  const bits = channels * depth;
  const bpp = Math.max(1, bits >> 3);
  const max = (1 << depth) - 1;
  const out = new Uint8Array(width * height * 4);

  // One sample at full precision (0..max) of a row: channel c of pixel x.
  const sample = (row: number, x: number, c: number): number => {
    const index = x * channels + c;
    if (depth === 8) return raw[row + index]!;
    if (depth === 16) return (raw[row + index * 2]! << 8) | raw[row + index * 2 + 1]!;
    const bit = index * depth;
    return (raw[row + (bit >> 3)]! >> (8 - depth - (bit & 7))) & max;
  };
  const eight = (value: number): number => (depth === 16 ? value >> 8 : depth === 8 ? value : Math.round((value * 255) / max));
  const keyed = transparency && (colour === 0 || colour === 2) ? Buffer.from(transparency) : undefined;

  const passes = interlace === 1 ? ADAM7 : [[0, 0, 1, 1] as const];
  let start = 0;
  for (const [x0, y0, dx, dy] of passes) {
    const passWidth = Math.ceil((width - x0) / dx);
    const passHeight = Math.ceil((height - y0) / dy);
    if (passWidth <= 0 || passHeight <= 0) continue;
    const rowBytes = Math.ceil((passWidth * bits) / 8);
    if (start + passHeight * (rowBytes + 1) > raw.length) throw new Error("the PNG picture data is cut off");
    unfilter(raw, start, passHeight, rowBytes, bpp);
    for (let y = 0; y < passHeight; y++) {
      const row = start + y * (rowBytes + 1) + 1;
      for (let x = 0; x < passWidth; x++) {
        const target = ((y0 + y * dy) * width + (x0 + x * dx)) * 4;
        let r: number, g: number, b: number, a = 255;
        if (colour === 3) {
          const index = sample(row, x, 0);
          r = palette![index * 3] ?? 0;
          g = palette![index * 3 + 1] ?? 0;
          b = palette![index * 3 + 2] ?? 0;
          a = transparency?.[index] ?? 255;
        } else if (colour === 0 || colour === 4) {
          const grey = sample(row, x, 0);
          r = g = b = eight(grey);
          if (colour === 4) a = eight(sample(row, x, 1));
          else if (keyed && keyed.length >= 2 && grey === keyed.readUInt16BE(0)) a = 0;
        } else {
          const red = sample(row, x, 0), green = sample(row, x, 1), blue = sample(row, x, 2);
          r = eight(red);
          g = eight(green);
          b = eight(blue);
          if (colour === 6) a = eight(sample(row, x, 3));
          else if (keyed && keyed.length >= 6 && red === keyed.readUInt16BE(0) && green === keyed.readUInt16BE(2) && blue === keyed.readUInt16BE(4)) a = 0;
        }
        out[target] = r;
        out[target + 1] = g;
        out[target + 2] = b;
        out[target + 3] = a;
      }
    }
    start += passHeight * (rowBytes + 1);
  }
  return { width, height, data: out };
}

/** For each target column (or row) the source range [from, to) it averages. */
function spans(source: number, target: number): Int32Array {
  const out = new Int32Array(target * 2);
  for (let i = 0; i < target; i++) {
    const from = Math.floor((i * source) / target);
    out[i * 2] = from;
    out[i * 2 + 1] = Math.max(from + 1, Math.floor(((i + 1) * source) / target));
  }
  return out;
}

/** Shrinks by averaging the source pixels each target pixel covers (colours weighted by their alpha). */
export function shrink(picture: Rgba, width: number, height: number): Rgba {
  const { data, width: sourceWidth } = picture;
  const columns = spans(picture.width, width);
  const rows = spans(picture.height, height);
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const top = rows[y * 2]!, bottom = rows[y * 2 + 1]!;
    for (let x = 0; x < width; x++) {
      const left = columns[x * 2]!, right = columns[x * 2 + 1]!;
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = top; sy < bottom; sy++) {
        let at = (sy * sourceWidth + left) * 4;
        for (let sx = left; sx < right; sx++, at += 4) {
          const alpha = data[at + 3]!;
          r += data[at]! * alpha;
          g += data[at + 1]! * alpha;
          b += data[at + 2]! * alpha;
          a += alpha;
        }
      }
      const count = (bottom - top) * (right - left);
      const target = (y * width + x) * 4;
      if (a > 0) {
        out[target] = Math.round(r / a);
        out[target + 1] = Math.round(g / a);
        out[target + 2] = Math.round(b / a);
      }
      out[target + 3] = Math.round(a / count);
    }
  }
  return { width, height, data: out };
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, tail]);
}

/** Writes 8-bit RGBA as a PNG: RGB when every pixel is opaque, each row with the filter that suits it best. */
export function encodePng(picture: Rgba): Buffer {
  const { width, height, data } = picture;
  let opaque = true;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      opaque = false;
      break;
    }
  }
  const channels = opaque ? 3 : 4;
  const rowBytes = width * channels;
  const rows = new Uint8Array(height * rowBytes);
  for (let p = 0, q = 0; p < data.length; p += 4) {
    rows[q++] = data[p]!;
    rows[q++] = data[p + 1]!;
    rows[q++] = data[p + 2]!;
    if (!opaque) rows[q++] = data[p + 3]!;
  }
  const raw = new Uint8Array(height * (rowBytes + 1));
  const trial = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const row = y * rowBytes;
    let best = 0, bestCost = Infinity;
    for (let filter = 0; filter <= 4; filter++) {
      let cost = 0;
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= channels ? rows[row + i - channels]! : 0;
        const above = y > 0 ? rows[row - rowBytes + i]! : 0;
        const corner = y > 0 && i >= channels ? rows[row - rowBytes + i - channels]! : 0;
        const predicted = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above : filter === 3 ? (left + above) >> 1 : paeth(left, above, corner);
        const value = (rows[row + i]! - predicted) & 0xff;
        trial[i] = value;
        cost += value < 128 ? value : 256 - value;
      }
      if (cost < bestCost) {
        bestCost = cost;
        best = filter;
        raw.set(trial, y * (rowBytes + 1) + 1);
      }
    }
    raw[y * (rowBytes + 1)] = best;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = opaque ? 2 : 6;
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))]);
}
