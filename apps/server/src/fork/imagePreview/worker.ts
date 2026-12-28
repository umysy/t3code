// oxlint-disable effecttsgo/node-builtin-import -- a worker thread outside the server's Effect runtime
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeZlib from "node:zlib";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Jpeg from "jpeg-js";
import { rgbaToThumbHash } from "thumbhash";

/** ThumbHash takes no more; it keeps about 7 waves a side, so more pixels would not show. */
const MAX_SIDE = 100;
/** Text is thin, so one pixel per cell would miss it. */
const SAMPLES_PER_SIDE = 4;
/** A decoder holds the picture about twice, so this leaves most of what is free to others. */
const FREE_MEMORY_SHARE = 1 / 8;

interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  /** 4 with alpha, 3 without. */
  readonly channels: number;
  /** Bytes from one row to the next, and before the first pixel of each. */
  readonly stride: number;
  readonly margin: number;
}

/** Undoes the row filters in place: each byte was stored as its difference from its neighbors. */
function unfilterPng(data: Uint8Array, height: number, stride: number, channels: number) {
  for (let y = 0; y < height; y += 1) {
    const start = y * stride + 1;
    const end = start + stride - 1;
    const filter = data[start - 1]!;
    const firstLeft = start + channels;
    if (filter === 1 || (filter === 4 && y === 0)) {
      for (let i = firstLeft; i < end; i += 1) data[i]! += data[i - channels]!;
    } else if (filter === 2 && y > 0) {
      for (let i = start; i < end; i += 1) data[i]! += data[i - stride]!;
    } else if (filter === 3) {
      for (let i = start; i < end; i += 1) {
        const left = i < firstLeft ? 0 : data[i - channels]!;
        const up = y === 0 ? 0 : data[i - stride]!;
        data[i]! += (left + up) >> 1;
      }
    } else if (filter === 4) {
      for (let i = start; i < firstLeft; i += 1) data[i]! += data[i - stride]!;
      for (let i = firstLeft; i < end; i += 1) {
        const left = data[i - channels]!;
        const up = data[i - stride]!;
        const corner = data[i - stride - channels]!;
        const toLeft = Math.abs(up - corner);
        const toUp = Math.abs(left - corner);
        const toCorner = Math.abs(left + up - corner - corner);
        data[i]! += toLeft <= toUp && toLeft <= toCorner ? left : toUp <= toCorner ? up : corner;
      }
    }
  }
}

/**
 * Reads 8-bit RGB and RGBA without interlacing, which is what screenshots and charts are. Others
 * go without a preview. A general decoder took about four times as long.
 */
function decodePng(bytes: Buffer): Pixels | undefined {
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const channels = bytes[25] === 6 ? 4 : bytes[25] === 2 ? 3 : 0;
  if (bytes[24] !== 8 || channels === 0 || bytes[28] !== 0) return;
  const parts: Array<Uint8Array> = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (bytes.toString("latin1", offset + 4, offset + 8) === "IDAT") {
      parts.push(bytes.subarray(offset + 8, offset + 8 + length));
    }
    offset += length + 12;
  }
  const stride = width * channels + 1;
  const data = NodeZlib.inflateSync(Buffer.concat(parts), { maxOutputLength: stride * height });
  if (data.length !== stride * height) return;
  unfilterPng(data, height, stride, channels);
  return { width, height, data, channels, stride, margin: 1 };
}

function decode(bytes: Buffer): Pixels | undefined {
  const size = readImageDimensions(bytes);
  if (size === null) return;
  const decodedBytes = size.width * size.height * 4;
  if (decodedBytes > NodeOS.freemem() * FREE_MEMORY_SHARE) return;
  if (bytes[0] === 0x89) return decodePng(bytes);
  if (bytes[0] !== 0xff) return;
  const image = Jpeg.decode(bytes, {
    useTArray: true,
    maxMemoryUsageInMB: (NodeOS.freemem() * FREE_MEMORY_SHARE) / 1024 ** 2,
  });
  // The decoder ignores the rotation a camera records, so the preview would lie on its side.
  return image.width === size.width
    ? { ...image, channels: 4, stride: image.width * 4, margin: 0 }
    : undefined;
}

/** A see-through image gives undefined, because its preview would shine through. */
function shrink({ width, height, data, channels, stride, margin }: Pixels) {
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const rgba = new Uint8Array(w * h * 4).fill(255);
  for (let cell = 0; cell < w * h; cell += 1) {
    const left = ((cell % w) * width) / w;
    const top = (Math.floor(cell / w) * height) / h;
    const sum = [0, 0, 0];
    for (let sample = 0; sample < SAMPLES_PER_SIDE ** 2; sample += 1) {
      const x = Math.floor(left + ((sample % SAMPLES_PER_SIDE) * width) / w / SAMPLES_PER_SIDE);
      const y = Math.floor(
        top + (Math.floor(sample / SAMPLES_PER_SIDE) * height) / h / SAMPLES_PER_SIDE,
      );
      const pixel = y * stride + margin + x * channels;
      if (channels === 4 && data[pixel + 3] !== 255) return;
      for (let channel = 0; channel < 3; channel += 1) sum[channel]! += data[pixel + channel]!;
    }
    for (let channel = 0; channel < 3; channel += 1) {
      rgba[cell * 4 + channel] = sum[channel]! / SAMPLES_PER_SIDE ** 2;
    }
  }
  return { w, h, rgba };
}

async function thumbHash(path: string) {
  const image = decode(await NodeFSP.readFile(path));
  const small = image && shrink(image);
  return small && Buffer.from(rgbaToThumbHash(small.w, small.h, small.rgba)).toString("base64");
}

const port = NodeWorkerThreads.parentPort;
let turn = Promise.resolve();
port?.on("message", ({ id, path }: { readonly id: number; readonly path: string }) => {
  // One at a time, so only one decoded picture is in memory.
  turn = turn.then(async () => {
    port.postMessage({ id, hash: await thumbHash(path).catch(() => undefined) });
  });
});
