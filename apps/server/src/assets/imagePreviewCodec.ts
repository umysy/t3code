import * as NodeZlib from "node:zlib";
import type { ChatImageInlinePreview } from "@t3tools/contracts";

// Matches CHAT_IMAGE_TINY_PREVIEW_MAX_CHARS in @t3tools/contracts without loading Effect schemas in workers.
export const TINY_PREVIEW_MAX_CHARS = 2400;

export interface ImagePreviewRequest {
  readonly maxWidth: number;
  readonly quality: number;
}

export interface ImagePreviewResult {
  readonly bytes: Uint8Array;
  readonly mimeType: "image/jpeg" | "image/png";
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
}

export interface ImagePreviewBundleResult {
  readonly variants: ReadonlyArray<{
    readonly request: ImagePreviewRequest;
    readonly result: ImagePreviewResult | null;
  }>;
  readonly tiny: ChatImageInlinePreview | null;
}

interface DecodedImage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly hasTransparency: boolean;
}

export const MIN_PREVIEW_SOURCE_BYTES = 48 * 1024;
export const MAX_PREVIEW_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_PREVIEW_PIXELS = 24_000_000;
const MAX_INFLATE_BYTES = 104 * 1024 * 1024;
const MIN_SIZE_REDUCTION_RATIO = 0.85;
const DEFAULT_MAX_WIDTH = 1280;
const DEFAULT_QUALITY = 80;
const TINY_PREVIEW_MAX_RAW_BYTES = Math.floor(
  ((TINY_PREVIEW_MAX_CHARS - "data:image/jpeg;base64,".length) * 3) / 4,
);

export const PREWARM_IMAGE_PREVIEW_VARIANTS: ReadonlyArray<ImagePreviewRequest> = [
  { maxWidth: 1280, quality: DEFAULT_QUALITY },
  { maxWidth: 640, quality: DEFAULT_QUALITY },
];

export function parseImagePreviewRequest(
  searchParams: URLSearchParams,
): ImagePreviewRequest | null {
  if (searchParams.get("preview") !== "1") return null;
  const rawWidth = Number(searchParams.get("w") ?? DEFAULT_MAX_WIDTH);
  const rawQuality = Number(searchParams.get("q") ?? DEFAULT_QUALITY);
  const maxWidth =
    Number.isFinite(rawWidth) && rawWidth > 0
      ? Math.max(64, Math.min(2048, Math.round(rawWidth)))
      : DEFAULT_MAX_WIDTH;
  const quality =
    Number.isFinite(rawQuality) && rawQuality > 0
      ? Math.max(50, Math.min(92, Math.round(rawQuality)))
      : DEFAULT_QUALITY;
  return { maxWidth, quality };
}

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) |
      (buf[offset + 1]! << 16) |
      (buf[offset + 2]! << 8) |
      buf[offset + 3]!) >>>
    0
  );
}

export function decodePng(data: Uint8Array): DecodedImage | null {
  if (data.byteLength < 33) return null;
  for (let i = 0; i < 8; i++) {
    if (data[i] !== PNG_SIG[i]) return null;
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let hasIhdr = false;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];
  let totalIdat = 0;

  let offset = 8;
  while (offset + 12 <= data.byteLength) {
    const length = readU32BE(data, offset);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > data.byteLength) return null;

    const t0 = data[offset + 4]!;
    const t1 = data[offset + 5]!;
    const t2 = data[offset + 6]!;
    const t3 = data[offset + 7]!;

    // "IHDR"
    if (t0 === 73 && t1 === 72 && t2 === 68 && t3 === 82) {
      if (length < 13) return null;
      width = readU32BE(data, dataStart);
      height = readU32BE(data, dataStart + 4);
      bitDepth = data[dataStart + 8]!;
      colorType = data[dataStart + 9]!;
      const compression = data[dataStart + 10]!;
      const filter = data[dataStart + 11]!;
      const interlace = data[dataStart + 12]!;
      if (
        width < 1 ||
        height < 1 ||
        width * height > MAX_PREVIEW_PIXELS ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0
      ) {
        return null;
      }
      if (bitDepth !== 8 && bitDepth !== 16) return null;
      if (colorType === 3 && bitDepth !== 8) return null;
      if (
        colorType !== 0 &&
        colorType !== 2 &&
        colorType !== 3 &&
        colorType !== 4 &&
        colorType !== 6
      ) {
        return null;
      }
      hasIhdr = true;
    } else if (t0 === 97 && t1 === 99 && t2 === 84 && t3 === 76) {
      // "acTL": animated PNG — preserve original animation.
      return null;
    } else if (t0 === 80 && t1 === 76 && t2 === 84 && t3 === 69) {
      plte = data.subarray(dataStart, dataEnd);
    } else if (t0 === 116 && t1 === 82 && t2 === 78 && t3 === 83) {
      trns = data.subarray(dataStart, dataEnd);
    } else if (t0 === 73 && t1 === 68 && t2 === 65 && t3 === 84) {
      // "IDAT"
      idatChunks.push(data.subarray(dataStart, dataEnd));
      totalIdat += length;
      if (totalIdat > MAX_PREVIEW_SOURCE_BYTES) return null;
    } else if (t0 === 73 && t1 === 69 && t2 === 78 && t3 === 68) {
      // "IEND"
      break;
    }

    offset = dataEnd + 4;
  }

  if (!hasIhdr || idatChunks.length === 0) return null;
  if (colorType === 3 && plte === null) return null;

  const channels =
    colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerSample;
  const stride = width * bpp;
  const expectedRawBytes = height * (1 + stride);
  if (expectedRawBytes > MAX_INFLATE_BYTES) return null;

  const compressed =
    idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks, totalIdat);
  let inflated: Buffer;
  try {
    inflated = NodeZlib.inflateSync(compressed, { maxOutputLength: expectedRawBytes });
  } catch {
    return null;
  }
  if (inflated.byteLength !== expectedRawBytes) return null;

  let prevRow = new Uint8Array(stride);
  let currRow = new Uint8Array(stride);
  const rgba = new Uint8Array(width * height * 4);
  let hasTransparency = false;
  let inPos = 0;
  let outPos = 0;

  for (let y = 0; y < height; y++) {
    const filterType = inflated[inPos++]!;
    if (filterType === 0) {
      currRow.set(inflated.subarray(inPos, inPos + stride));
    } else if (filterType === 1) {
      for (let i = 0; i < bpp; i++) currRow[i] = inflated[inPos + i]!;
      for (let i = bpp; i < stride; i++) {
        currRow[i] = (inflated[inPos + i]! + currRow[i - bpp]!) & 0xff;
      }
    } else if (filterType === 2) {
      for (let i = 0; i < stride; i++) {
        currRow[i] = (inflated[inPos + i]! + prevRow[i]!) & 0xff;
      }
    } else if (filterType === 3) {
      for (let i = 0; i < bpp; i++) {
        currRow[i] = (inflated[inPos + i]! + (prevRow[i]! >>> 1)) & 0xff;
      }
      for (let i = bpp; i < stride; i++) {
        currRow[i] = (inflated[inPos + i]! + ((currRow[i - bpp]! + prevRow[i]!) >>> 1)) & 0xff;
      }
    } else if (filterType === 4) {
      for (let i = 0; i < bpp; i++) {
        currRow[i] = (inflated[inPos + i]! + prevRow[i]!) & 0xff;
      }
      for (let i = bpp; i < stride; i++) {
        const a = currRow[i - bpp]!;
        const b = prevRow[i]!;
        const c = prevRow[i - bpp]!;
        const p = a + b - c;
        const pa = p >= a ? p - a : a - p;
        const pb = p >= b ? p - b : b - p;
        const pc = p >= c ? p - c : c - p;
        const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        currRow[i] = (inflated[inPos + i]! + pred) & 0xff;
      }
    } else {
      return null;
    }
    inPos += stride;

    if (colorType === 6 && bitDepth === 8) {
      rgba.set(currRow, outPos);
      if (!hasTransparency) {
        for (let i = 3; i < stride; i += 4) {
          if (currRow[i]! !== 255) {
            hasTransparency = true;
            break;
          }
        }
      }
      outPos += stride;
    } else if (colorType === 2 && bitDepth === 8) {
      for (let si = 0; si < stride; si += 3) {
        rgba[outPos++] = currRow[si]!;
        rgba[outPos++] = currRow[si + 1]!;
        rgba[outPos++] = currRow[si + 2]!;
        rgba[outPos++] = 255;
      }
    } else if (colorType === 3 && plte !== null) {
      for (let x = 0; x < width; x++) {
        const idx = currRow[x]!;
        const pi = idx * 3;
        if (pi + 2 >= plte.byteLength) return null;
        const a = trns !== null && idx < trns.byteLength ? trns[idx]! : 255;
        if (a < 255) hasTransparency = true;
        rgba[outPos++] = plte[pi]!;
        rgba[outPos++] = plte[pi + 1]!;
        rgba[outPos++] = plte[pi + 2]!;
        rgba[outPos++] = a;
      }
    } else if (colorType === 0 && bitDepth === 8) {
      for (let x = 0; x < width; x++) {
        const g = currRow[x]!;
        rgba[outPos++] = g;
        rgba[outPos++] = g;
        rgba[outPos++] = g;
        rgba[outPos++] = 255;
      }
    } else if (colorType === 4 && bitDepth === 8) {
      for (let x = 0; x < width; x++) {
        const si = x * 2;
        const g = currRow[si]!;
        const a = currRow[si + 1]!;
        if (a < 255) hasTransparency = true;
        rgba[outPos++] = g;
        rgba[outPos++] = g;
        rgba[outPos++] = g;
        rgba[outPos++] = a;
      }
    } else if (bitDepth === 16) {
      // Take high byte of each 16-bit big-endian sample.
      for (let x = 0; x < width; x++) {
        const si = x * bpp;
        if (colorType === 6) {
          const a = currRow[si + 6]!;
          if (a < 255) hasTransparency = true;
          rgba[outPos++] = currRow[si]!;
          rgba[outPos++] = currRow[si + 2]!;
          rgba[outPos++] = currRow[si + 4]!;
          rgba[outPos++] = a;
        } else if (colorType === 2) {
          rgba[outPos++] = currRow[si]!;
          rgba[outPos++] = currRow[si + 2]!;
          rgba[outPos++] = currRow[si + 4]!;
          rgba[outPos++] = 255;
        } else if (colorType === 4) {
          const g = currRow[si]!;
          const a = currRow[si + 2]!;
          if (a < 255) hasTransparency = true;
          rgba[outPos++] = g;
          rgba[outPos++] = g;
          rgba[outPos++] = g;
          rgba[outPos++] = a;
        } else {
          const g = currRow[si]!;
          rgba[outPos++] = g;
          rgba[outPos++] = g;
          rgba[outPos++] = g;
          rgba[outPos++] = 255;
        }
      }
    }

    const swap = prevRow;
    prevRow = currRow;
    currRow = swap;
  }

  return { width, height, rgba, hasTransparency };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.byteLength; i++) {
    c = CRC32_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + payload.byteLength);
  const len = payload.byteLength;
  out[0] = (len >>> 24) & 0xff;
  out[1] = (len >>> 16) & 0xff;
  out[2] = (len >>> 8) & 0xff;
  out[3] = len & 0xff;
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(payload, 8);
  const crc = crc32(out.subarray(4, 8 + len));
  out[8 + len] = (crc >>> 24) & 0xff;
  out[9 + len] = (crc >>> 16) & 0xff;
  out[10 + len] = (crc >>> 8) & 0xff;
  out[11 + len] = crc & 0xff;
  return out;
}

export function encodePng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff;
  ihdr[1] = (width >>> 16) & 0xff;
  ihdr[2] = (width >>> 8) & 0xff;
  ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff;
  ihdr[5] = (height >>> 16) & 0xff;
  ihdr[6] = (height >>> 8) & 0xff;
  ihdr[7] = height & 0xff;
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA

  const stride = width * 4;
  const raw = new Uint8Array(height * (1 + stride));
  let outPos = 0;
  for (let y = 0; y < height; y++) {
    raw[outPos++] = 1; // Sub filter
    const rowStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const curr = rgba[rowStart + x]!;
      const left = x >= 4 ? rgba[rowStart + x - 4]! : 0;
      raw[outPos++] = (curr - left) & 0xff;
    }
  }
  const compressed = NodeZlib.deflateSync(raw, { level: 3 });
  const cIhdr = pngChunk("IHDR", ihdr);
  const cIdat = pngChunk("IDAT", compressed);
  const cIend = pngChunk("IEND", new Uint8Array(0));
  const result = new Uint8Array(
    PNG_SIG.byteLength + cIhdr.byteLength + cIdat.byteLength + cIend.byteLength,
  );
  let p = 0;
  result.set(PNG_SIG, p);
  p += PNG_SIG.byteLength;
  result.set(cIhdr, p);
  p += cIhdr.byteLength;
  result.set(cIdat, p);
  p += cIdat.byteLength;
  result.set(cIend, p);
  return result;
}

const ZIGZAG_TO_NATURAL = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
  13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52,
  45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
]);

const NATURAL_TO_ZIGZAG = (() => {
  const map = new Uint8Array(64);
  for (let i = 0; i < 64; i++) map[ZIGZAG_TO_NATURAL[i]!] = i;
  return map;
})();

const AAN_SCALE = new Float64Array([
  1.0, 1.387039845, 1.306562965, 1.175875602, 1.0, 0.785694958, 0.5411961, 0.275899379,
]);

// Pre-scaled AAN factors for 2D IDCT (dequantized spatial) and 2D FDCT
const AAN_IDCT_SCALE = (() => {
  const out = new Float64Array(64);
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      out[v * 8 + u] = AAN_SCALE[u]! * AAN_SCALE[v]! * 0.125;
    }
  }
  return out;
})();

const AAN_FDCT_DIV = (() => {
  const out = new Float64Array(64);
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      out[v * 8 + u] = 1 / (8 * AAN_SCALE[u]! * AAN_SCALE[v]!);
    }
  }
  return out;
})();

interface HuffmanDecodeTable {
  readonly maxCode: Int32Array;
  readonly valPtr: Int32Array;
  readonly minCode: Int32Array;
  readonly values: Uint8Array;
  /** 8-bit fast lookup: (symbol << 4) | length, or 0 if code > 8 bits. */
  readonly fast: Int32Array;
}

function buildHuffmanDecodeTable(counts: Uint8Array, values: Uint8Array): HuffmanDecodeTable {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17);
  const valPtr = new Int32Array(17);
  const fast = new Int32Array(256);
  let code = 0;
  let ptr = 0;
  for (let bits = 1; bits <= 16; bits++) {
    const count = counts[bits - 1]!;
    if (count === 0) {
      maxCode[bits] = -1;
    } else {
      valPtr[bits] = ptr;
      minCode[bits] = code;
      if (bits <= 8) {
        const shift = 8 - bits;
        for (let i = 0; i < count; i++) {
          const sym = values[ptr + i]!;
          const entry = (sym << 4) | bits;
          const base = (code + i) << shift;
          const fill = 1 << shift;
          for (let j = 0; j < fill; j++) fast[base + j] = entry;
        }
      }
      code += count;
      maxCode[bits] = code - 1;
      ptr += count;
    }
    code <<= 1;
  }
  return { maxCode, valPtr, minCode, values, fast };
}

function readExifOrientation(data: Uint8Array, start: number, length: number): number {
  if (length < 14) return 1;
  // "Exif\0\0"
  if (
    data[start] !== 0x45 ||
    data[start + 1] !== 0x78 ||
    data[start + 2] !== 0x69 ||
    data[start + 3] !== 0x66 ||
    data[start + 4] !== 0 ||
    data[start + 5] !== 0
  ) {
    return 1;
  }
  const tiff = start + 6;
  const end = start + length;
  if (tiff + 8 > end) return 1;
  const little = data[tiff] === 0x49 && data[tiff + 1] === 0x49;
  const big = data[tiff] === 0x4d && data[tiff + 1] === 0x4d;
  if (!little && !big) return 1;
  const u16 = (off: number) =>
    little ? data[off]! | (data[off + 1]! << 8) : (data[off]! << 8) | data[off + 1]!;
  const u32 = (off: number) =>
    little
      ? (data[off]! | (data[off + 1]! << 8) | (data[off + 2]! << 16) | (data[off + 3]! << 24)) >>> 0
      : ((data[off]! << 24) | (data[off + 1]! << 16) | (data[off + 2]! << 8) | data[off + 3]!) >>>
        0;
  if (u16(tiff + 2) !== 42) return 1;
  const ifd0 = tiff + u32(tiff + 4);
  if (ifd0 + 2 > end) return 1;
  const entries = u16(ifd0);
  for (let i = 0; i < entries; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (entry + 12 > end) break;
    if (u16(entry) === 0x0112) {
      return u16(entry + 8);
    }
  }
  return 1;
}

function idct8x8(block: Int32Array, out: Uint8Array, temp: Float64Array) {
  // Fast AAN 1D IDCT on columns
  for (let c = 0; c < 8; c++) {
    const i0 = block[c]! * AAN_IDCT_SCALE[c]!;
    const i1 = block[8 + c]! * AAN_IDCT_SCALE[8 + c]!;
    const i2 = block[16 + c]! * AAN_IDCT_SCALE[16 + c]!;
    const i3 = block[24 + c]! * AAN_IDCT_SCALE[24 + c]!;
    const i4 = block[32 + c]! * AAN_IDCT_SCALE[32 + c]!;
    const i5 = block[40 + c]! * AAN_IDCT_SCALE[40 + c]!;
    const i6 = block[48 + c]! * AAN_IDCT_SCALE[48 + c]!;
    const i7 = block[56 + c]! * AAN_IDCT_SCALE[56 + c]!;

    if (i1 === 0 && i2 === 0 && i3 === 0 && i4 === 0 && i5 === 0 && i6 === 0 && i7 === 0) {
      temp[c] = i0;
      temp[8 + c] = i0;
      temp[16 + c] = i0;
      temp[24 + c] = i0;
      temp[32 + c] = i0;
      temp[40 + c] = i0;
      temp[48 + c] = i0;
      temp[56 + c] = i0;
      continue;
    }

    const t10 = i0 + i4;
    const t11 = i0 - i4;
    const t13 = i2 + i6;
    const t12 = (i2 - i6) * Math.SQRT2 - t13;
    const t0 = t10 + t13;
    const t3 = t10 - t13;
    const t1 = t11 + t12;
    const t2 = t11 - t12;

    const z13 = i5 + i3;
    const z10 = i5 - i3;
    const z11 = i1 + i7;
    const z12 = i1 - i7;
    const t7 = z11 + z13;
    const t11b = (z11 - z13) * Math.SQRT2;
    const z5 = (z10 + z12) * 1.847759065;
    const t10b = 1.0823922 * z12 - z5;
    const t12b = -2.61312593 * z10 + z5;
    const t6 = t12b - t7;
    const t5 = t11b - t6;
    const t4 = t10b + t5;

    temp[c] = t0 + t7;
    temp[56 + c] = t0 - t7;
    temp[8 + c] = t1 + t6;
    temp[48 + c] = t1 - t6;
    temp[16 + c] = t2 + t5;
    temp[40 + c] = t2 - t5;
    temp[32 + c] = t3 + t4;
    temp[24 + c] = t3 - t4;
  }

  // Fast AAN 1D IDCT on rows
  for (let r = 0; r < 64; r += 8) {
    const i0 = temp[r]!;
    const i1 = temp[r + 1]!;
    const i2 = temp[r + 2]!;
    const i3 = temp[r + 3]!;
    const i4 = temp[r + 4]!;
    const i5 = temp[r + 5]!;
    const i6 = temp[r + 6]!;
    const i7 = temp[r + 7]!;

    const t10 = i0 + i4;
    const t11 = i0 - i4;
    const t13 = i2 + i6;
    const t12 = (i2 - i6) * Math.SQRT2 - t13;
    const t0 = t10 + t13;
    const t3 = t10 - t13;
    const t1 = t11 + t12;
    const t2 = t11 - t12;

    const z13 = i5 + i3;
    const z10 = i5 - i3;
    const z11 = i1 + i7;
    const z12 = i1 - i7;
    const t7 = z11 + z13;
    const t11b = (z11 - z13) * Math.SQRT2;
    const z5 = (z10 + z12) * 1.847759065;
    const t10b = 1.0823922 * z12 - z5;
    const t12b = -2.61312593 * z10 + z5;
    const t6 = t12b - t7;
    const t5 = t11b - t6;
    const t4 = t10b + t5;

    let v0 = (t0 + t7 + 128.5) | 0;
    let v7 = (t0 - t7 + 128.5) | 0;
    let v1 = (t1 + t6 + 128.5) | 0;
    let v6 = (t1 - t6 + 128.5) | 0;
    let v2 = (t2 + t5 + 128.5) | 0;
    let v5 = (t2 - t5 + 128.5) | 0;
    let v4 = (t3 + t4 + 128.5) | 0;
    let v3 = (t3 - t4 + 128.5) | 0;
    out[r] = v0 < 0 ? 0 : v0 > 255 ? 255 : v0;
    out[r + 7] = v7 < 0 ? 0 : v7 > 255 ? 255 : v7;
    out[r + 1] = v1 < 0 ? 0 : v1 > 255 ? 255 : v1;
    out[r + 6] = v6 < 0 ? 0 : v6 > 255 ? 255 : v6;
    out[r + 2] = v2 < 0 ? 0 : v2 > 255 ? 255 : v2;
    out[r + 5] = v5 < 0 ? 0 : v5 > 255 ? 255 : v5;
    out[r + 4] = v4 < 0 ? 0 : v4 > 255 ? 255 : v4;
    out[r + 3] = v3 < 0 ? 0 : v3 > 255 ? 255 : v3;
  }
}

export function decodeJpeg(data: Uint8Array): DecodedImage | null {
  if (data.byteLength < 16 || data[0] !== 0xff || data[1] !== 0xd8) return null;

  const quantTables: Array<Uint16Array | undefined> = [];
  const dcTables: Array<HuffmanDecodeTable | undefined> = [];
  const acTables: Array<HuffmanDecodeTable | undefined> = [];
  let width = 0;
  let height = 0;
  let restartInterval = 0;
  interface JpegComp {
    id: number;
    h: number;
    v: number;
    qId: number;
    dcId: number;
    acId: number;
    dcPred: number;
    blocks: Uint8Array;
  }
  const components: JpegComp[] = [];

  let pos = 2;
  let scanStart = -1;
  while (pos + 4 <= data.byteLength) {
    if (data[pos] !== 0xff) return null;
    while (pos < data.byteLength && data[pos] === 0xff) pos++;
    if (pos >= data.byteLength) return null;
    const marker = data[pos++]!;
    if (marker === 0xd9) break; // EOI
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > data.byteLength) return null;
    const segLen = (data[pos]! << 8) | data[pos + 1]!;
    if (segLen < 2 || pos + segLen > data.byteLength) return null;
    const segStart = pos + 2;
    const segEnd = pos + segLen;

    if (marker === 0xe1) {
      // APP1 EXIF: fall back to original if rotated so orientation stays accurate.
      if (readExifOrientation(data, segStart, segLen - 2) !== 1) return null;
    } else if (marker === 0xdb) {
      // DQT
      let p = segStart;
      while (p < segEnd) {
        const info = data[p++]!;
        const precision = info >>> 4;
        const id = info & 0x0f;
        if (id > 3 || (precision !== 0 && precision !== 1)) return null;
        const table = new Uint16Array(64);
        if (precision === 0) {
          if (p + 64 > segEnd) return null;
          for (let i = 0; i < 64; i++) table[ZIGZAG_TO_NATURAL[i]!] = data[p++]!;
        } else {
          if (p + 128 > segEnd) return null;
          for (let i = 0; i < 64; i++) {
            table[ZIGZAG_TO_NATURAL[i]!] = (data[p]! << 8) | data[p + 1]!;
            p += 2;
          }
        }
        quantTables[id] = table;
      }
    } else if (marker === 0xc4) {
      // DHT
      let p = segStart;
      while (p < segEnd) {
        const info = data[p++]!;
        const tc = info >>> 4;
        const th = info & 0x0f;
        if (th > 3 || (tc !== 0 && tc !== 1) || p + 16 > segEnd) return null;
        const counts = data.subarray(p, p + 16);
        p += 16;
        let total = 0;
        for (let i = 0; i < 16; i++) total += counts[i]!;
        if (p + total > segEnd) return null;
        const values = data.subarray(p, p + total);
        p += total;
        const table = buildHuffmanDecodeTable(counts, values);
        if (tc === 0) dcTables[th] = table;
        else acTables[th] = table;
      }
    } else if (marker === 0xdd) {
      // DRI
      if (segLen !== 4) return null;
      restartInterval = (data[segStart]! << 8) | data[segStart + 1]!;
    } else if (marker === 0xc0) {
      // SOF0 Baseline DCT
      if (segLen < 8) return null;
      const precision = data[segStart]!;
      if (precision !== 8) return null;
      height = (data[segStart + 1]! << 8) | data[segStart + 2]!;
      width = (data[segStart + 3]! << 8) | data[segStart + 4]!;
      const numComp = data[segStart + 5]!;
      if (
        width < 1 ||
        height < 1 ||
        width * height > MAX_PREVIEW_PIXELS ||
        (numComp !== 1 && numComp !== 3) ||
        segStart + 6 + numComp * 3 > segEnd
      ) {
        return null;
      }
      components.length = 0;
      for (let i = 0; i < numComp; i++) {
        const base = segStart + 6 + i * 3;
        const id = data[base]!;
        const hv = data[base + 1]!;
        const h = hv >>> 4;
        const v = hv & 0x0f;
        const qId = data[base + 2]!;
        if (h < 1 || h > 2 || v < 1 || v > 2 || qId > 3) return null;
        components.push({
          id,
          h,
          v,
          qId,
          dcId: 0,
          acId: 0,
          dcPred: 0,
          blocks: new Uint8Array(h * v * 64),
        });
      }
    } else if (marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
      // Extended/Progressive/Lossless SOF — fall back cleanly to original.
      return null;
    } else if (marker === 0xda) {
      // SOS
      if (components.length === 0) return null;
      const ns = data[segStart]!;
      if (ns !== components.length || segStart + 1 + ns * 2 + 3 !== segEnd) return null;
      const scanOrder: JpegComp[] = [];
      for (let i = 0; i < ns; i++) {
        const cid = data[segStart + 1 + i * 2]!;
        const tdta = data[segStart + 2 + i * 2]!;
        const comp = components.find((c) => c.id === cid);
        if (!comp) return null;
        comp.dcId = tdta >>> 4;
        comp.acId = tdta & 0x0f;
        scanOrder.push(comp);
      }
      if (data[segEnd - 3] !== 0 || data[segEnd - 2] !== 63 || data[segEnd - 1] !== 0) {
        return null;
      }
      components.splice(0, components.length, ...scanOrder);
      scanStart = segEnd;
      break;
    }

    pos = segEnd;
  }

  if (scanStart === -1 || width === 0 || height === 0) return null;
  for (const c of components) {
    if (!quantTables[c.qId] || !dcTables[c.dcId] || !acTables[c.acId]) return null;
  }

  const maxH = Math.max(...components.map((c) => c.h));
  const maxV = Math.max(...components.map((c) => c.v));
  const mcuW = maxH * 8;
  const mcuH = maxV * 8;
  const mcusX = Math.ceil(width / mcuW);
  const mcusY = Math.ceil(height / mcuH);

  let bytePos = scanStart;
  let bitBuf = 0;
  let bitCount = 0;
  let eof = false;

  const fillBits = (needed: number) => {
    while (bitCount < needed && !eof) {
      if (bytePos >= data.byteLength) {
        eof = true;
        break;
      }
      let b = data[bytePos++]!;
      if (b === 0xff) {
        while (bytePos < data.byteLength && data[bytePos] === 0xff) bytePos++;
        if (bytePos >= data.byteLength) {
          eof = true;
          break;
        }
        const next = data[bytePos++]!;
        if (next === 0x00) {
          b = 0xff;
        } else {
          bytePos -= 2;
          eof = true;
          break;
        }
      }
      bitBuf = (bitBuf << 8) | b;
      bitCount += 8;
    }
  };

  const readBits = (n: number): number => {
    if (n === 0) return 0;
    if (bitCount < n) fillBits(n);
    if (bitCount < n) {
      const avail = bitCount;
      bitCount = 0;
      return (bitBuf & ((1 << avail) - 1)) << (n - avail);
    }
    bitCount -= n;
    return (bitBuf >>> bitCount) & ((1 << n) - 1);
  };

  const decodeHuffman = (table: HuffmanDecodeTable): number => {
    if (bitCount < 8) fillBits(8);
    if (bitCount >= 8) {
      const peek = (bitBuf >>> (bitCount - 8)) & 0xff;
      const fast = table.fast[peek]!;
      if (fast !== 0) {
        bitCount -= fast & 0x0f;
        return fast >>> 4;
      }
    }
    let code = 0;
    for (let bits = 1; bits <= 16; bits++) {
      if (bitCount === 0) {
        fillBits(8);
        if (bitCount === 0) return -1;
      }
      bitCount--;
      code = (code << 1) | ((bitBuf >>> bitCount) & 1);
      if (code <= table.maxCode[bits]!) {
        const idx = table.valPtr[bits]! + (code - table.minCode[bits]!);
        return table.values[idx] ?? -1;
      }
    }
    return -1;
  };

  const receiveExtend = (bits: number): number => {
    if (bits === 0) return 0;
    const v = readBits(bits);
    return v < 1 << (bits - 1) ? v - ((1 << bits) - 1) : v;
  };

  const coeff = new Int32Array(64);
  const idctTmp = new Float64Array(64);
  const rgba = new Uint8Array(width * height * 4);
  let mcuCount = 0;

  for (let my = 0; my < mcusY; my++) {
    for (let mx = 0; mx < mcusX; mx++) {
      if (restartInterval > 0 && mcuCount > 0 && mcuCount % restartInterval === 0) {
        bitCount = 0;
        if (bytePos + 1 < data.byteLength && data[bytePos] === 0xff) {
          const rst = data[bytePos + 1]!;
          if (rst >= 0xd0 && rst <= 0xd7) bytePos += 2;
        }
        for (const c of components) c.dcPred = 0;
      }

      for (const comp of components) {
        const q = quantTables[comp.qId]!;
        const dcT = dcTables[comp.dcId]!;
        const acT = acTables[comp.acId]!;
        const totalBlocks = comp.h * comp.v;
        for (let bi = 0; bi < totalBlocks; bi++) {
          coeff.fill(0);
          const s = decodeHuffman(dcT);
          if (s < 0 || s > 11) return null;
          comp.dcPred += receiveExtend(s);
          coeff[0] = comp.dcPred * q[0]!;

          let k = 1;
          while (k < 64) {
            const rs = decodeHuffman(acT);
            if (rs < 0) return null;
            const r = rs >>> 4;
            const sz = rs & 0x0f;
            if (sz === 0) {
              if (r === 15) {
                k += 16;
                continue;
              }
              break;
            }
            k += r;
            if (k >= 64) return null;
            const naturalIdx = ZIGZAG_TO_NATURAL[k]!;
            coeff[naturalIdx] = receiveExtend(sz) * q[naturalIdx]!;
            k++;
          }
          idct8x8(coeff, comp.blocks.subarray(bi * 64, (bi + 1) * 64), idctTmp);
        }
      }

      const x0 = mx * mcuW;
      const y0 = my * mcuH;
      const xEnd = Math.min(width, x0 + mcuW);
      const yEnd = Math.min(height, y0 + mcuH);
      const cY = components[0]!;
      const cCb = components[1];
      const cCr = components[2];
      const yFullX = cY.h === maxH;
      const yFullY = cY.v === maxV;
      const cbFullX = cCb !== undefined && cCb.h === maxH;
      const cbFullY = cCb !== undefined && cCb.v === maxV;
      const crFullX = cCr !== undefined && cCr.h === maxH;
      const crFullY = cCr !== undefined && cCr.v === maxV;
      const yBlocks = cY.blocks;
      const cbBlocks = cCb?.blocks;
      const crBlocks = cCr?.blocks;

      for (let py = y0; py < yEnd; py++) {
        const ly = py - y0;
        const rowOut = py * width * 4;
        const ySy = yFullY ? ly : ly >>> 1;
        const yRowOff = (ySy >>> 3) * cY.h;
        const ySubRow = (ySy & 7) << 3;
        if (!cbBlocks || !crBlocks || !cCb || !cCr) {
          for (let px = x0; px < xEnd; px++) {
            const lx = px - x0;
            const ySx = yFullX ? lx : lx >>> 1;
            const Y = yBlocks[(yRowOff + (ySx >>> 3)) * 64 + ySubRow + (ySx & 7)]!;
            const oi = rowOut + px * 4;
            rgba[oi] = Y;
            rgba[oi + 1] = Y;
            rgba[oi + 2] = Y;
            rgba[oi + 3] = 255;
          }
          continue;
        }
        const cbSy = cbFullY ? ly : ly >>> 1;
        const cbRowOff = (cbSy >>> 3) * cCb.h;
        const cbSubRow = (cbSy & 7) << 3;
        const crSy = crFullY ? ly : ly >>> 1;
        const crRowOff = (crSy >>> 3) * cCr.h;
        const crSubRow = (crSy & 7) << 3;
        for (let px = x0; px < xEnd; px++) {
          const lx = px - x0;
          const ySx = yFullX ? lx : lx >>> 1;
          const cbSx = cbFullX ? lx : lx >>> 1;
          const crSx = crFullX ? lx : lx >>> 1;
          const Y = yBlocks[(yRowOff + (ySx >>> 3)) * 64 + ySubRow + (ySx & 7)]!;
          const Cb = cbBlocks[(cbRowOff + (cbSx >>> 3)) * 64 + cbSubRow + (cbSx & 7)]! - 128;
          const Cr = crBlocks[(crRowOff + (crSx >>> 3)) * 64 + crSubRow + (crSx & 7)]! - 128;
          const r = Y + ((91881 * Cr + 32768) >> 16);
          const g = Y - ((22554 * Cb + 46802 * Cr - 32768) >> 16);
          const b = Y + ((116130 * Cb + 32768) >> 16);
          const oi = rowOut + px * 4;
          rgba[oi] = r < 0 ? 0 : r > 255 ? 255 : r;
          rgba[oi + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
          rgba[oi + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
          rgba[oi + 3] = 255;
        }
      }
      mcuCount++;
    }
  }

  return { width, height, rgba, hasTransparency: false };
}

export function downscaleRgba(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  maxWidth: number,
): { readonly rgba: Uint8Array; readonly width: number; readonly height: number } {
  const longest = Math.max(srcW, srcH);
  if (longest <= maxWidth) {
    return { rgba: src, width: srcW, height: srcH };
  }
  const scale = maxWidth / longest;
  const dstW = Math.max(1, Math.round(srcW * scale));
  const dstH = Math.max(1, Math.round(srcH * scale));
  const dst = new Uint8Array(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  const srcStride = srcW * 4;

  // Fast exact 2x box downscale path (common 1920->960, 2560->1280, 4K->1920)
  if (srcW === dstW * 2 && srcH === dstH * 2) {
    let di = 0;
    for (let dy = 0; dy < dstH; dy++) {
      let row0 = dy * 2 * srcStride;
      let row1 = row0 + srcStride;
      for (let dx = 0; dx < dstW; dx++) {
        dst[di++] = (src[row0]! + src[row0 + 4]! + src[row1]! + src[row1 + 4]! + 2) >>> 2;
        dst[di++] = (src[row0 + 1]! + src[row0 + 5]! + src[row1 + 1]! + src[row1 + 5]! + 2) >>> 2;
        dst[di++] = (src[row0 + 2]! + src[row0 + 6]! + src[row1 + 2]! + src[row1 + 6]! + 2) >>> 2;
        dst[di++] = (src[row0 + 3]! + src[row0 + 7]! + src[row1 + 3]! + src[row1 + 7]! + 2) >>> 2;
        row0 += 8;
        row1 += 8;
      }
    }
    return { rgba: dst, width: dstW, height: dstH };
  }

  const x0Table = new Int32Array(dstW);
  const x1Table = new Int32Array(dstW);
  for (let dx = 0; dx < dstW; dx++) {
    const sx0 = Math.floor(dx * scaleX);
    x0Table[dx] = sx0;
    x1Table[dx] = Math.min(srcW, Math.max(sx0 + 1, Math.ceil((dx + 1) * scaleX)));
  }

  let di = 0;
  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = Math.floor(dy * scaleY);
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.ceil((dy + 1) * scaleY)));
    const yCount = sy1 - sy0;
    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = x0Table[dx]!;
      const sx1 = x1Table[dx]!;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let si = sy * srcStride + sx0 * 4;
        const end = sy * srcStride + sx1 * 4;
        for (; si < end; si += 4) {
          r += src[si]!;
          g += src[si + 1]!;
          b += src[si + 2]!;
          a += src[si + 3]!;
        }
      }
      const count = yCount * (sx1 - sx0);
      const half = count >>> 1;
      dst[di++] = ((r + half) / count) | 0;
      dst[di++] = ((g + half) / count) | 0;
      dst[di++] = ((b + half) / count) | 0;
      dst[di++] = ((a + half) / count) | 0;
    }
  }
  return { rgba: dst, width: dstW, height: dstH };
}

const STD_LUMA_QUANT = new Uint8Array([
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113,
  92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
]);

const STD_CHROMA_QUANT = new Uint8Array([
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
]);

const STD_DC_LUMA_NRCODES = new Uint8Array([0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0]);
const STD_DC_LUMA_VALUES = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
const STD_DC_CHROMA_NRCODES = new Uint8Array([0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]);
const STD_DC_CHROMA_VALUES = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

const STD_AC_LUMA_NRCODES = new Uint8Array([0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125]);
const STD_AC_LUMA_VALUES = new Uint8Array([
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]);

const STD_AC_CHROMA_NRCODES = new Uint8Array([0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119]);
const STD_AC_CHROMA_VALUES = new Uint8Array([
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]);

interface HuffmanEncodeTable {
  readonly codes: Uint32Array;
  readonly lengths: Uint8Array;
}

function buildHuffmanEncodeTable(nrCodes: Uint8Array, values: Uint8Array): HuffmanEncodeTable {
  const codes = new Uint32Array(256);
  const lengths = new Uint8Array(256);
  let code = 0;
  let pos = 0;
  for (let len = 1; len <= 16; len++) {
    const count = nrCodes[len - 1]!;
    for (let i = 0; i < count; i++) {
      const sym = values[pos++]!;
      codes[sym] = code;
      lengths[sym] = len;
      code++;
    }
    code <<= 1;
  }
  return { codes, lengths };
}

const ENC_DC_LUMA = buildHuffmanEncodeTable(STD_DC_LUMA_NRCODES, STD_DC_LUMA_VALUES);
const ENC_DC_CHROMA = buildHuffmanEncodeTable(STD_DC_CHROMA_NRCODES, STD_DC_CHROMA_VALUES);
const ENC_AC_LUMA = buildHuffmanEncodeTable(STD_AC_LUMA_NRCODES, STD_AC_LUMA_VALUES);
const ENC_AC_CHROMA = buildHuffmanEncodeTable(STD_AC_CHROMA_NRCODES, STD_AC_CHROMA_VALUES);

const BIT_SIZE_LUT = (() => {
  const lut = new Uint8Array(2048);
  for (let v = 1; v < 2048; v++) {
    lut[v] = 32 - Math.clz32(v);
  }
  return lut;
})();

function scaleQuantTable(base: Uint8Array, quality: number): Uint8Array {
  const q = Math.max(1, Math.min(100, quality));
  const scale = q < 50 ? Math.floor(5000 / q) : 200 - q * 2;
  const out = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const v = Math.floor((base[i]! * scale + 50) / 100);
    out[i] = v < 1 ? 1 : v > 255 ? 255 : v;
  }
  return out;
}

function fdct8x8(
  input: Float64Array,
  invQuant: Float64Array,
  outZigzag: Int32Array,
  tmp: Float64Array,
) {
  // Fast AAN 1D FDCT on rows
  for (let r = 0; r < 64; r += 8) {
    const t0 = input[r]! + input[r + 7]!;
    const t7 = input[r]! - input[r + 7]!;
    const t1 = input[r + 1]! + input[r + 6]!;
    const t6 = input[r + 1]! - input[r + 6]!;
    const t2 = input[r + 2]! + input[r + 5]!;
    const t5 = input[r + 2]! - input[r + 5]!;
    const t3 = input[r + 3]! + input[r + 4]!;
    const t4 = input[r + 3]! - input[r + 4]!;

    const t10 = t0 + t3;
    const t13 = t0 - t3;
    const t11 = t1 + t2;
    const t12 = t1 - t2;

    tmp[r] = t10 + t11;
    tmp[r + 4] = t10 - t11;
    const z1 = (t12 + t13) * Math.SQRT1_2;
    tmp[r + 2] = t13 + z1;
    tmp[r + 6] = t13 - z1;

    const t10b = t4 + t5;
    const t11b = t5 + t6;
    const t12b = t6 + t7;
    const z5 = (t10b - t12b) * 0.382683433;
    const z2 = 0.5411961 * t10b + z5;
    const z4 = 1.306562965 * t12b + z5;
    const z3 = t11b * Math.SQRT1_2;
    const z11 = t7 + z3;
    const z13 = t7 - z3;

    tmp[r + 5] = z13 + z2;
    tmp[r + 3] = z13 - z2;
    tmp[r + 1] = z11 + z4;
    tmp[r + 7] = z11 - z4;
  }

  // Fast AAN 1D FDCT on columns + quantize into zigzag order
  for (let c = 0; c < 8; c++) {
    const t0 = tmp[c]! + tmp[56 + c]!;
    const t7 = tmp[c]! - tmp[56 + c]!;
    const t1 = tmp[8 + c]! + tmp[48 + c]!;
    const t6 = tmp[8 + c]! - tmp[48 + c]!;
    const t2 = tmp[16 + c]! + tmp[40 + c]!;
    const t5 = tmp[16 + c]! - tmp[40 + c]!;
    const t3 = tmp[24 + c]! + tmp[32 + c]!;
    const t4 = tmp[24 + c]! - tmp[32 + c]!;

    const t10 = t0 + t3;
    const t13 = t0 - t3;
    const t11 = t1 + t2;
    const t12 = t1 - t2;

    const c0 = t10 + t11;
    const c4 = t10 - t11;
    const z1 = (t12 + t13) * Math.SQRT1_2;
    const c2 = t13 + z1;
    const c6 = t13 - z1;

    const t10b = t4 + t5;
    const t11b = t5 + t6;
    const t12b = t6 + t7;
    const z5 = (t10b - t12b) * 0.382683433;
    const z2 = 0.5411961 * t10b + z5;
    const z4 = 1.306562965 * t12b + z5;
    const z3 = t11b * Math.SQRT1_2;
    const z11 = t7 + z3;
    const z13 = t7 - z3;

    const c5 = z13 + z2;
    const c3 = z13 - z2;
    const c1 = z11 + z4;
    const c7 = z11 - z4;

    // Quantize fast without Math.round call overhead
    const q0 = c0 * invQuant[c]!;
    const q1 = c1 * invQuant[8 + c]!;
    const q2 = c2 * invQuant[16 + c]!;
    const q3 = c3 * invQuant[24 + c]!;
    const q4 = c4 * invQuant[32 + c]!;
    const q5 = c5 * invQuant[40 + c]!;
    const q6 = c6 * invQuant[48 + c]!;
    const q7 = c7 * invQuant[56 + c]!;
    outZigzag[NATURAL_TO_ZIGZAG[c]!] = (q0 >= 0 ? q0 + 0.5 : q0 - 0.5) | 0;
    outZigzag[NATURAL_TO_ZIGZAG[8 + c]!] = (q1 >= 0 ? q1 + 0.5 : q1 - 0.5) | 0;
    outZigzag[NATURAL_TO_ZIGZAG[16 + c]!] = (q2 >= 0 ? q2 + 0.5 : q2 - 0.5) | 0;
    outZigzag[NATURAL_TO_ZIGZAG[24 + c]!] = (q3 >= 0 ? q3 + 0.5 : q3 - 0.5) | 0;
    outZigzag[NATURAL_TO_ZIGZAG[32 + c]!] = (q4 >= 0 ? q4 + 0.5 : q4 - 0.5) | 0;
    outZigzag[NATURAL_TO_ZIGZAG[40 + c]!] = (q5 >= 0 ? q5 + 0.5 : q5 - 0.5) | 0;
    outZigzag[NATURAL_TO_ZIGZAG[48 + c]!] = (q6 >= 0 ? q6 + 0.5 : q6 - 0.5) | 0;
    outZigzag[NATURAL_TO_ZIGZAG[56 + c]!] = (q7 >= 0 ? q7 + 0.5 : q7 - 0.5) | 0;
  }
}

export function encodeJpeg(
  rgba: Uint8Array,
  width: number,
  height: number,
  quality = DEFAULT_QUALITY,
): Uint8Array {
  const qLuma = scaleQuantTable(STD_LUMA_QUANT, quality);
  const qChroma = scaleQuantTable(STD_CHROMA_QUANT, quality);
  const invQLuma = new Float64Array(64);
  const invQChroma = new Float64Array(64);
  for (let i = 0; i < 64; i++) {
    invQLuma[i] = AAN_FDCT_DIV[i]! / qLuma[i]!;
    invQChroma[i] = AAN_FDCT_DIV[i]! / qChroma[i]!;
  }

  // Growable byte writer
  let cap = Math.max(4096, Math.ceil((width * height) / 4));
  let buf = new Uint8Array(cap);
  let len = 0;
  const ensure = (extra: number) => {
    if (len + extra <= cap) return;
    while (cap < len + extra) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(buf.subarray(0, len));
    buf = next;
  };
  const writeByte = (b: number) => {
    ensure(1);
    buf[len++] = b & 0xff;
  };
  const writeU16 = (v: number) => {
    ensure(2);
    buf[len++] = (v >>> 8) & 0xff;
    buf[len++] = v & 0xff;
  };
  const writeBytes = (bytes: Uint8Array) => {
    ensure(bytes.byteLength);
    buf.set(bytes, len);
    len += bytes.byteLength;
  };

  // SOI
  writeU16(0xffd8);
  // APP0 JFIF
  writeBytes(
    new Uint8Array([
      0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00,
      0x01, 0x00, 0x00,
    ]),
  );
  // DQT (luma id 0, chroma id 1)
  const writeDqt = (id: number, table: Uint8Array) => {
    writeU16(0xffdb);
    writeU16(67);
    writeByte(id);
    for (let i = 0; i < 64; i++) writeByte(table[ZIGZAG_TO_NATURAL[i]!]!);
  };
  writeDqt(0, qLuma);
  writeDqt(1, qChroma);

  // SOF0 (4:2:0 YCbCr)
  writeU16(0xffc0);
  writeU16(17);
  writeByte(8);
  writeU16(height);
  writeU16(width);
  writeByte(3);
  writeBytes(new Uint8Array([1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]));

  const writeDht = (info: number, nrCodes: Uint8Array, values: Uint8Array) => {
    writeU16(0xffc4);
    writeU16(2 + 1 + 16 + values.byteLength);
    writeByte(info);
    writeBytes(nrCodes);
    writeBytes(values);
  };
  writeDht(0x00, STD_DC_LUMA_NRCODES, STD_DC_LUMA_VALUES);
  writeDht(0x10, STD_AC_LUMA_NRCODES, STD_AC_LUMA_VALUES);
  writeDht(0x01, STD_DC_CHROMA_NRCODES, STD_DC_CHROMA_VALUES);
  writeDht(0x11, STD_AC_CHROMA_NRCODES, STD_AC_CHROMA_VALUES);

  // SOS
  writeU16(0xffda);
  writeU16(12);
  writeByte(3);
  writeBytes(new Uint8Array([1, 0x00, 2, 0x11, 3, 0x11, 0x00, 0x3f, 0x00]));

  // Bitstream writer with 0xFF byte stuffing
  let bitAcc = 0;
  let bitLen = 0;
  const writeBits = (code: number, size: number) => {
    bitAcc = (bitAcc << size) | (code & ((1 << size) - 1));
    bitLen += size;
    while (bitLen >= 8) {
      bitLen -= 8;
      const b = (bitAcc >>> bitLen) & 0xff;
      if (len + 2 > cap) ensure(4096);
      buf[len++] = b;
      if (b === 0xff) buf[len++] = 0x00;
    }
  };

  const bitSize = (v: number): number => {
    const abs = v < 0 ? -v : v;
    return abs < 2048 ? BIT_SIZE_LUT[abs]! : 32 - Math.clz32(abs);
  };

  const encodeBlock = (
    zz: Int32Array,
    prevDc: number,
    dcTable: HuffmanEncodeTable,
    acTable: HuffmanEncodeTable,
  ): number => {
    const dc = zz[0]!;
    const diff = dc - prevDc;
    const s = bitSize(diff);
    writeBits(dcTable.codes[s]!, dcTable.lengths[s]!);
    if (s > 0) {
      writeBits(diff < 0 ? diff + ((1 << s) - 1) : diff, s);
    }

    let lastNonZero = 63;
    while (lastNonZero > 0 && zz[lastNonZero] === 0) lastNonZero--;

    let zeroRun = 0;
    for (let i = 1; i <= lastNonZero; i++) {
      const v = zz[i]!;
      if (v === 0) {
        zeroRun++;
        continue;
      }
      while (zeroRun >= 16) {
        writeBits(acTable.codes[0xf0]!, acTable.lengths[0xf0]!);
        zeroRun -= 16;
      }
      const sz = bitSize(v);
      const sym = (zeroRun << 4) | sz;
      writeBits(acTable.codes[sym]!, acTable.lengths[sym]!);
      writeBits(v < 0 ? v + ((1 << sz) - 1) : v, sz);
      zeroRun = 0;
    }
    if (lastNonZero < 63) {
      writeBits(acTable.codes[0x00]!, acTable.lengths[0x00]!);
    }
    return dc;
  };

  const yBlock = new Float64Array(64);
  const cbBlock = new Float64Array(64);
  const crBlock = new Float64Array(64);
  const dctTmp = new Float64Array(64);
  const zz = new Int32Array(64);
  let dcY = 0;
  let dcCb = 0;
  let dcCr = 0;

  for (let my = 0; my < height; my += 16) {
    for (let mx = 0; mx < width; mx += 16) {
      // 4 luma 8x8 blocks (2x2)
      for (let by = 0; by < 2; by++) {
        for (let bx = 0; bx < 2; bx++) {
          let p = 0;
          const oy = my + by * 8;
          const ox = mx + bx * 8;
          for (let y = 0; y < 8; y++) {
            const sy = Math.min(height - 1, oy + y);
            const row = sy * width * 4;
            for (let x = 0; x < 8; x++) {
              const sx = Math.min(width - 1, ox + x);
              const si = row + sx * 4;
              const r = rgba[si]!;
              const g = rgba[si + 1]!;
              const b = rgba[si + 2]!;
              yBlock[p++] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
            }
          }
          fdct8x8(yBlock, invQLuma, zz, dctTmp);
          dcY = encodeBlock(zz, dcY, ENC_DC_LUMA, ENC_AC_LUMA);
        }
      }

      // Subsampled Cb & Cr 8x8 blocks (2x2 pixel average)
      let cp = 0;
      for (let y = 0; y < 8; y++) {
        const sy0 = Math.min(height - 1, my + y * 2);
        const sy1 = Math.min(height - 1, my + y * 2 + 1);
        const row0 = sy0 * width * 4;
        const row1 = sy1 * width * 4;
        for (let x = 0; x < 8; x++) {
          const sx0 = Math.min(width - 1, mx + x * 2);
          const sx1 = Math.min(width - 1, mx + x * 2 + 1);
          const i00 = row0 + sx0 * 4;
          const i10 = row0 + sx1 * 4;
          const i01 = row1 + sx0 * 4;
          const i11 = row1 + sx1 * 4;
          const r = (rgba[i00]! + rgba[i10]! + rgba[i01]! + rgba[i11]!) * 0.25;
          const g = (rgba[i00 + 1]! + rgba[i10 + 1]! + rgba[i01 + 1]! + rgba[i11 + 1]!) * 0.25;
          const b = (rgba[i00 + 2]! + rgba[i10 + 2]! + rgba[i01 + 2]! + rgba[i11 + 2]!) * 0.25;
          cbBlock[cp] = -0.168736 * r - 0.331264 * g + 0.5 * b;
          crBlock[cp] = 0.5 * r - 0.418688 * g - 0.081312 * b;
          cp++;
        }
      }
      fdct8x8(cbBlock, invQChroma, zz, dctTmp);
      dcCb = encodeBlock(zz, dcCb, ENC_DC_CHROMA, ENC_AC_CHROMA);
      fdct8x8(crBlock, invQChroma, zz, dctTmp);
      dcCr = encodeBlock(zz, dcCr, ENC_DC_CHROMA, ENC_AC_CHROMA);
    }
  }

  // Pad remaining bits with 1s
  if (bitLen > 0) {
    writeBits((1 << (8 - bitLen)) - 1, 8 - bitLen);
  }
  // EOI
  writeU16(0xffd9);
  return buf.subarray(0, len);
}

function decodeSupportedRaster(sourceBytes: Uint8Array, mimeType: string): DecodedImage | null {
  if (sourceBytes.byteLength === 0 || sourceBytes.byteLength > MAX_PREVIEW_SOURCE_BYTES) {
    return null;
  }
  const normalized = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (normalized === "image/png") {
    return decodePng(sourceBytes);
  }
  if (normalized === "image/jpeg") {
    return decodeJpeg(sourceBytes);
  }
  return null;
}

function encodeTinyPreviewFromRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  originalWidth: number,
  originalHeight: number,
): ChatImageInlinePreview | null {
  if (
    originalWidth < 1 ||
    originalHeight < 1 ||
    originalWidth > 65_535 ||
    originalHeight > 65_535
  ) {
    return null;
  }
  const attempts: ReadonlyArray<{ readonly maxEdge: number; readonly quality: number }> = [
    { maxEdge: 32, quality: 48 },
    { maxEdge: 24, quality: 35 },
    { maxEdge: 16, quality: 28 },
  ];
  let currRgba = rgba;
  let currW = width;
  let currH = height;
  for (const attempt of attempts) {
    const down = downscaleRgba(currRgba, currW, currH, attempt.maxEdge);
    currRgba = down.rgba;
    currW = down.width;
    currH = down.height;
    const encoded = encodeJpeg(down.rgba, down.width, down.height, attempt.quality);
    if (encoded.byteLength <= TINY_PREVIEW_MAX_RAW_BYTES) {
      const dataUrl = `data:image/jpeg;base64,${Buffer.from(encoded).toString("base64")}`;
      if (dataUrl.length <= TINY_PREVIEW_MAX_CHARS) {
        return {
          dataUrl,
          width: originalWidth,
          height: originalHeight,
        };
      }
    }
  }
  return null;
}

export function createTinyImagePreview(
  sourceBytes: Uint8Array,
  mimeType: string,
): ChatImageInlinePreview | null {
  const decoded = decodeSupportedRaster(sourceBytes, mimeType);
  if (!decoded) return null;
  return encodeTinyPreviewFromRgba(
    decoded.rgba,
    decoded.width,
    decoded.height,
    decoded.width,
    decoded.height,
  );
}

export function transformImagePreviewBundle(
  sourceBytes: Uint8Array,
  mimeType: string,
  requests: ReadonlyArray<ImagePreviewRequest>,
  includeTiny: boolean,
): ImagePreviewBundleResult {
  const decoded = decodeSupportedRaster(sourceBytes, mimeType);
  if (!decoded) {
    return {
      variants: requests.map((request) => ({ request, result: null })),
      tiny: null,
    };
  }

  const canResizeVariants = sourceBytes.byteLength >= MIN_PREVIEW_SOURCE_BYTES;
  const indexed = requests.map((request, index) => ({ request, index }));
  // Cascade downscaling largest -> smallest so multi-size generation reuses work from one decode.
  const sorted = [...indexed].sort((a, b) => b.request.maxWidth - a.request.maxWidth);
  const results = new Array<{
    readonly request: ImagePreviewRequest;
    readonly result: ImagePreviewResult | null;
  }>(requests.length);

  let currRgba = decoded.rgba;
  let currW = decoded.width;
  let currH = decoded.height;
  const outMime: "image/jpeg" | "image/png" = decoded.hasTransparency ? "image/png" : "image/jpeg";

  for (const { request, index } of sorted) {
    if (!canResizeVariants) {
      results[index] = { request, result: null };
      continue;
    }
    const resized = downscaleRgba(currRgba, currW, currH, request.maxWidth);
    currRgba = resized.rgba;
    currW = resized.width;
    currH = resized.height;
    const encoded =
      outMime === "image/png"
        ? encodePng(resized.rgba, resized.width, resized.height)
        : encodeJpeg(resized.rgba, resized.width, resized.height, request.quality);
    if (encoded.byteLength >= sourceBytes.byteLength * MIN_SIZE_REDUCTION_RATIO) {
      results[index] = { request, result: null };
    } else {
      results[index] = {
        request,
        result: {
          bytes: encoded,
          mimeType: outMime,
          width: resized.width,
          height: resized.height,
          originalWidth: decoded.width,
          originalHeight: decoded.height,
        },
      };
    }
  }

  const tiny = includeTiny
    ? encodeTinyPreviewFromRgba(currRgba, currW, currH, decoded.width, decoded.height)
    : null;

  return { variants: results, tiny };
}

export function transformImagePreviewBytes(
  sourceBytes: Uint8Array,
  mimeType: string,
  request: ImagePreviewRequest,
): ImagePreviewResult | null {
  if (
    sourceBytes.byteLength < MIN_PREVIEW_SOURCE_BYTES ||
    sourceBytes.byteLength > MAX_PREVIEW_SOURCE_BYTES
  ) {
    return null;
  }
  return (
    transformImagePreviewBundle(sourceBytes, mimeType, [request], false).variants[0]?.result ?? null
  );
}
