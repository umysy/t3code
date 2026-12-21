// oxlint-disable effecttsgo/node-builtin-import -- Random-access PDF page extraction uses Node FileHandle and built-in zlib without native addon packaging risks.
import type * as NodeFSP from "node:fs/promises";
import * as NodeZlib from "node:zlib";

export interface PdfPagePreviewRequest {
  readonly page: number;
  readonly previewOnly: boolean;
}

export type PdfPagePreviewOutcome =
  | {
      readonly kind: "page";
      readonly bytes: Uint8Array;
      readonly page: number;
      readonly pageCount: number;
    }
  | {
      readonly kind: "full";
      readonly pageCount?: number;
    }
  | {
      readonly kind: "unavailable";
    };

export interface PdfByteSource {
  readonly size: number;
  readonly readRange: (start: number, length: number) => Promise<Uint8Array>;
}

const MIN_PDF_BYTES_FOR_EXTRACTION = 256 * 1024;
const MAX_PDF_BYTES_FOR_EXTRACTION = 32 * 1024 * 1024;
const MAX_EXTRACTED_OBJECTS = 4096;
const MAX_EXTRACTED_BYTES = 4 * 1024 * 1024;
const MAX_XREF_REVISIONS = 32;
const MAX_OBJSTM_INFLATE_BYTES = 16 * 1024 * 1024;
const MIN_SIZE_REDUCTION_RATIO = 0.75;
const MAX_CONCURRENT_EXTRACTIONS = 2;
const CACHE_MAX_ENTRIES = 32;
const CACHE_MAX_BYTES = 8 * 1024 * 1024;

export function parsePdfPagePreviewRequest(
  searchParams: URLSearchParams,
): PdfPagePreviewRequest | null {
  const rawPage = searchParams.get("pdf-page");
  if (rawPage === null) return null;
  const page = Number(rawPage);
  if (!Number.isSafeInteger(page) || page < 1 || page > 10_000) return null;
  return {
    page,
    previewOnly: searchParams.get("preview-only") === "1",
  };
}

export function pdfByteSourceFromBytes(bytes: Uint8Array): PdfByteSource {
  return {
    size: bytes.byteLength,
    readRange: async (start, length) => {
      const clampedStart = Math.max(0, Math.min(bytes.byteLength, start));
      const clampedEnd = Math.max(clampedStart, Math.min(bytes.byteLength, clampedStart + length));
      return bytes.subarray(clampedStart, clampedEnd);
    },
  };
}

export function pdfByteSourceFromHandle(handle: NodeFSP.FileHandle, size: number): PdfByteSource {
  return {
    size,
    readRange: async (start, length) => {
      const clampedStart = Math.max(0, Math.min(size, start));
      const clampedLen = Math.max(0, Math.min(length, size - clampedStart));
      if (clampedLen === 0) return new Uint8Array(0);
      const buffer = Buffer.allocUnsafe(clampedLen);
      let readTotal = 0;
      while (readTotal < clampedLen) {
        const { bytesRead } = await handle.read(
          buffer,
          readTotal,
          clampedLen - readTotal,
          clampedStart + readTotal,
        );
        if (bytesRead <= 0) break;
        readTotal += bytesRead;
      }
      return buffer.subarray(0, readTotal);
    },
  };
}

function isWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x09 ||
    code === 0x0c ||
    code === 0x00
  );
}

function isDelimiter(code: number): boolean {
  // PDF syntax delimiters: ( ) < > [ ] { } / %
  return (
    code === 0x28 ||
    code === 0x29 ||
    code === 0x3c ||
    code === 0x3e ||
    code === 0x5b ||
    code === 0x5d ||
    code === 0x7b ||
    code === 0x7d ||
    code === 0x2f ||
    code === 0x25
  );
}

function skipWsAndComments(text: string, pos: number): number {
  const len = text.length;
  while (pos < len) {
    const ch = text.charCodeAt(pos);
    if (isWhitespace(ch)) {
      pos++;
      continue;
    }
    if (ch === 0x25) {
      // % comment until EOL
      while (pos < len) {
        const c = text.charCodeAt(pos++);
        if (c === 0x0a || c === 0x0d) break;
      }
      continue;
    }
    break;
  }
  return pos;
}

/** Skips a single PDF value (dict, array, string, hex string, name, number, keyword, or indirect ref). */
function skipPdfValue(text: string, start: number): number {
  const len = text.length;
  let pos = skipWsAndComments(text, start);
  if (pos >= len) return pos;

  const ch = text.charCodeAt(pos);
  if (ch === 0x3c && pos + 1 < len && text.charCodeAt(pos + 1) === 0x3c) {
    // << dictionary >>
    pos += 2;
    let depth = 1;
    while (pos < len && depth > 0) {
      pos = skipWsAndComments(text, pos);
      if (pos >= len) break;
      const c = text.charCodeAt(pos);
      if (c === 0x28) {
        pos = skipLiteralString(text, pos);
      } else if (c === 0x3c && pos + 1 < len && text.charCodeAt(pos + 1) === 0x3c) {
        depth++;
        pos += 2;
      } else if (c === 0x3e && pos + 1 < len && text.charCodeAt(pos + 1) === 0x3e) {
        depth--;
        pos += 2;
      } else if (c === 0x3c) {
        pos = skipHexString(text, pos);
      } else {
        pos++;
      }
    }
    return pos;
  }
  if (ch === 0x5b) {
    // [ array ]
    pos++;
    let depth = 1;
    while (pos < len && depth > 0) {
      pos = skipWsAndComments(text, pos);
      if (pos >= len) break;
      const c = text.charCodeAt(pos);
      if (c === 0x28) {
        pos = skipLiteralString(text, pos);
      } else if (c === 0x5b) {
        depth++;
        pos++;
      } else if (c === 0x5d) {
        depth--;
        pos++;
      } else {
        pos++;
      }
    }
    return pos;
  }
  if (ch === 0x28) return skipLiteralString(text, pos);
  if (ch === 0x3c) return skipHexString(text, pos);
  if (ch === 0x2f) {
    pos++;
    while (pos < len && !isWhitespace(text.charCodeAt(pos)) && !isDelimiter(text.charCodeAt(pos))) {
      pos++;
    }
    return pos;
  }

  // Regular token; may be start of `<num> <gen> R`
  const tokenStart = pos;
  while (pos < len && !isWhitespace(text.charCodeAt(pos)) && !isDelimiter(text.charCodeAt(pos))) {
    pos++;
  }
  const token1 = text.slice(tokenStart, pos);
  if (/^\d+$/.test(token1)) {
    const p2 = skipWsAndComments(text, pos);
    let e2 = p2;
    while (e2 < len && !isWhitespace(text.charCodeAt(e2)) && !isDelimiter(text.charCodeAt(e2))) {
      e2++;
    }
    const token2 = text.slice(p2, e2);
    if (/^\d+$/.test(token2)) {
      const p3 = skipWsAndComments(text, e2);
      if (
        p3 < len &&
        text.charCodeAt(p3) === 0x52 && // 'R'
        (p3 + 1 >= len ||
          isWhitespace(text.charCodeAt(p3 + 1)) ||
          isDelimiter(text.charCodeAt(p3 + 1)))
      ) {
        return p3 + 1;
      }
    }
  }
  return pos;
}

function skipLiteralString(text: string, pos: number): number {
  const len = text.length;
  pos++; // '('
  let depth = 1;
  while (pos < len && depth > 0) {
    const c = text.charCodeAt(pos++);
    if (c === 0x5c) {
      // backslash escape
      pos++;
    } else if (c === 0x28) {
      depth++;
    } else if (c === 0x29) {
      depth--;
    }
  }
  return pos;
}

function skipHexString(text: string, pos: number): number {
  const len = text.length;
  pos++; // '<'
  while (pos < len && text.charCodeAt(pos) !== 0x3e) pos++;
  return pos < len ? pos + 1 : pos;
}

/** Parses top-level key -> raw value string entries from a PDF dictionary `<< ... >>`. */
function parseTopLevelDict(text: string): Map<string, string> | null {
  let pos = skipWsAndComments(text, 0);
  if (pos + 2 > text.length || text.slice(pos, pos + 2) !== "<<") return null;
  pos += 2;
  const entries = new Map<string, string>();
  const len = text.length;
  while (pos < len) {
    pos = skipWsAndComments(text, pos);
    if (pos + 2 <= len && text.slice(pos, pos + 2) === ">>") return entries;
    if (pos >= len || text.charCodeAt(pos) !== 0x2f) return null;
    const keyStart = pos;
    pos++;
    while (pos < len && !isWhitespace(text.charCodeAt(pos)) && !isDelimiter(text.charCodeAt(pos))) {
      pos++;
    }
    const key = text.slice(keyStart, pos);
    const valStart = skipWsAndComments(text, pos);
    const valEnd = skipPdfValue(text, valStart);
    if (valEnd <= valStart) return null;
    entries.set(key, text.slice(valStart, valEnd).trim());
    pos = valEnd;
  }
  return null;
}

function parseIndirectRef(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^(\d+)\s+\d+\s+R$/.exec(value.trim());
  return match ? Number(match[1]) : null;
}

function parseNumberList(value: string | undefined): number[] | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];
  const parts = inner.split(/\s+/);
  const nums: number[] = [];
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isFinite(n)) return null;
    nums.push(n);
  }
  return nums;
}

function parseRefArray(value: string | undefined): number[] | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const refs: number[] = [];
  const regex = /(\d+)\s+\d+\s+R/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null) {
    refs.push(Number(match[1]));
  }
  return refs;
}

/**
 * Finds and optionally rewrites all indirect object references (`N G R`) in a PDF value string
 * while ignoring string literals, hex strings, and comments.
 */
function walkPdfRefs(text: string, onRef: (objNum: number) => number | undefined): string {
  const len = text.length;
  let out = "";
  let lastEmit = 0;
  let pos = 0;

  while (pos < len) {
    const ch = text.charCodeAt(pos);
    if (ch === 0x28) {
      pos = skipLiteralString(text, pos);
      continue;
    }
    if (ch === 0x3c) {
      if (pos + 1 < len && text.charCodeAt(pos + 1) === 0x3c) {
        pos += 2;
      } else {
        pos = skipHexString(text, pos);
      }
      continue;
    }
    if (ch === 0x25) {
      while (pos < len) {
        const c = text.charCodeAt(pos++);
        if (c === 0x0a || c === 0x0d) break;
      }
      continue;
    }
    if (ch >= 0x30 && ch <= 0x39) {
      // Only match indirect ref if preceded by whitespace or delimiter (or start)
      if (
        pos === 0 ||
        isWhitespace(text.charCodeAt(pos - 1)) ||
        isDelimiter(text.charCodeAt(pos - 1))
      ) {
        let e1 = pos;
        while (e1 < len && text.charCodeAt(e1) >= 0x30 && text.charCodeAt(e1) <= 0x39) e1++;
        if (e1 < len && isWhitespace(text.charCodeAt(e1))) {
          const p2 = skipWsAndComments(text, e1);
          let e2 = p2;
          while (e2 < len && text.charCodeAt(e2) >= 0x30 && text.charCodeAt(e2) <= 0x39) e2++;
          if (e2 > p2 && e2 < len && isWhitespace(text.charCodeAt(e2))) {
            const p3 = skipWsAndComments(text, e2);
            if (
              p3 < len &&
              text.charCodeAt(p3) === 0x52 &&
              (p3 + 1 >= len ||
                isWhitespace(text.charCodeAt(p3 + 1)) ||
                isDelimiter(text.charCodeAt(p3 + 1)))
            ) {
              const objNum = Number(text.slice(pos, e1));
              const replacement = onRef(objNum);
              if (replacement !== undefined) {
                out += text.slice(lastEmit, pos) + `${replacement} 0 R`;
                lastEmit = p3 + 1;
              }
              pos = p3 + 1;
              continue;
            }
          }
        }
        pos = e1;
        continue;
      }
    }
    pos++;
  }

  return lastEmit === 0 ? text : out + text.slice(lastEmit);
}

type XRefEntry =
  | { readonly kind: "offset"; readonly offset: number }
  | { readonly kind: "objstm"; readonly stmObjNum: number; readonly index: number };

interface ParsedObject {
  readonly objNum: number;
  /** The object's non-stream PDF value (e.g. `<< ... >>`, `[...]`, `123`). */
  readonly valueText: string;
  /** Raw binary stream payload if this object is a stream object. */
  readonly streamBytes?: Uint8Array;
}

function unapplyPngPredictor(data: Uint8Array, columns: number): Uint8Array | null {
  const rowWidth = columns + 1;
  if (columns <= 0 || data.byteLength % rowWidth !== 0) return null;
  const rows = data.byteLength / rowWidth;
  const out = new Uint8Array(rows * columns);
  const prev = new Uint8Array(columns);

  for (let r = 0; r < rows; r++) {
    const srcOff = r * rowWidth;
    const dstOff = r * columns;
    const filter = data[srcOff]!;
    for (let i = 0; i < columns; i++) {
      const raw = data[srcOff + 1 + i]!;
      const left = i > 0 ? out[dstOff + i - 1]! : 0;
      const up = prev[i]!;
      const upLeft = i > 0 ? prev[i - 1]! : 0;
      let val: number;
      if (filter === 0) val = raw;
      else if (filter === 1) val = (raw + left) & 0xff;
      else if (filter === 2) val = (raw + up) & 0xff;
      else if (filter === 3) val = (raw + ((left + up) >>> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        val = (raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 0xff;
      } else {
        return null;
      }
      out[dstOff + i] = val;
    }
    prev.set(out.subarray(dstOff, dstOff + columns));
  }
  return out;
}

function decodePdfStream(dict: Map<string, string>, rawStream: Uint8Array): Uint8Array | null {
  const filter = dict.get("/Filter")?.trim();
  if (!filter) return rawStream;
  if (filter !== "/FlateDecode" && filter !== "[/FlateDecode]" && filter !== "[ /FlateDecode ]") {
    return null;
  }
  let inflated: Buffer;
  try {
    inflated = NodeZlib.inflateSync(rawStream, { maxOutputLength: MAX_OBJSTM_INFLATE_BYTES });
  } catch {
    return null;
  }
  const decodeParmsRaw = dict.get("/DecodeParms");
  if (!decodeParmsRaw) return inflated;
  const parms = parseTopLevelDict(decodeParmsRaw);
  if (!parms) return inflated;
  const predictor = Number(parms.get("/Predictor") ?? 1);
  if (predictor <= 1) return inflated;
  const columns = Number(parms.get("/Columns") ?? 1);
  if (predictor >= 10 && predictor <= 15) {
    return unapplyPngPredictor(inflated, columns);
  }
  return null;
}

function readBigEndianInt(buf: Uint8Array, offset: number, width: number): number {
  let v = 0;
  for (let i = 0; i < width; i++) {
    v = v * 256 + buf[offset + i]!;
  }
  return v;
}

class PdfRandomAccessReader {
  readonly source: PdfByteSource;
  readonly xref = new Map<number, XRefEntry>();
  readonly objectCache = new Map<number, ParsedObject | null>();
  readonly objStmCache = new Map<number, Map<number, string> | null>();
  private headBytes: Uint8Array | null = null;
  private tailStart = -1;
  private tailBytes: Uint8Array | null = null;
  private windowStart = -1;
  private windowBytes: Uint8Array | null = null;
  rootObjNum: number | null = null;
  encrypted = false;

  constructor(source: PdfByteSource) {
    this.source = source;
  }

  private async readRangeCached(start: number, length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    const clampedStart = Math.max(0, Math.min(this.source.size, start));
    const clampedLen = Math.max(0, Math.min(length, this.source.size - clampedStart));
    if (clampedLen === 0) return new Uint8Array(0);
    const end = clampedStart + clampedLen;

    if (this.headBytes !== null && end <= this.headBytes.byteLength) {
      return this.headBytes.subarray(clampedStart, end);
    }
    if (
      this.tailBytes !== null &&
      this.tailStart >= 0 &&
      clampedStart >= this.tailStart &&
      end <= this.tailStart + this.tailBytes.byteLength
    ) {
      const rel = clampedStart - this.tailStart;
      return this.tailBytes.subarray(rel, rel + clampedLen);
    }
    if (
      this.windowBytes !== null &&
      this.windowStart >= 0 &&
      clampedStart >= this.windowStart &&
      end <= this.windowStart + this.windowBytes.byteLength
    ) {
      const rel = clampedStart - this.windowStart;
      return this.windowBytes.subarray(rel, rel + clampedLen);
    }
    if (clampedLen <= 65_536) {
      const fetchLen = Math.min(this.source.size - clampedStart, 65_536);
      const fetched = await this.source.readRange(clampedStart, fetchLen);
      this.windowStart = clampedStart;
      this.windowBytes = fetched;
      return fetched.subarray(0, Math.min(clampedLen, fetched.byteLength));
    }
    return this.source.readRange(clampedStart, clampedLen);
  }

  async loadHeaderAndXref(): Promise<boolean> {
    const headLen = Math.min(this.source.size, 65_536);
    const headBytes = await this.source.readRange(0, headLen);
    this.headBytes = headBytes;
    if (Buffer.from(headBytes.subarray(0, 8)).toString("latin1").slice(0, 5) !== "%PDF-") {
      return false;
    }

    const tailLen = Math.min(this.source.size, 65_536);
    const tailStart = this.source.size - tailLen;
    const tailBytes = tailStart === 0 ? headBytes : await this.source.readRange(tailStart, tailLen);
    this.tailStart = tailStart;
    this.tailBytes = tailBytes;
    const tailStr = Buffer.from(tailBytes).toString("latin1");
    const startxrefIdx = tailStr.lastIndexOf("startxref");
    if (startxrefIdx === -1) return false;
    const afterStartxref = tailStr.slice(startxrefIdx + "startxref".length);
    const match = /^\s*(\d+)/.exec(afterStartxref);
    if (!match) return false;
    let offset: number | null = Number(match[1]);
    const visited = new Set<number>();

    for (let rev = 0; rev < MAX_XREF_REVISIONS && offset !== null; rev++) {
      if (offset < 0 || offset >= this.source.size || visited.has(offset)) return false;
      visited.add(offset);

      // Peek first 64 bytes at offset to distinguish classic `xref` table from `/Type /XRef` stream.
      const peek = await this.readRangeCached(offset, Math.min(64, this.source.size - offset));
      const peekStr = Buffer.from(peek).toString("latin1").trimStart();

      if (peekStr.startsWith("xref")) {
        const nextPrev = await this.parseClassicXrefSection(offset);
        if (nextPrev === "error") return false;
        offset = nextPrev;
      } else if (/^\d+\s+\d+\s+obj\b/.test(peekStr)) {
        const nextPrev = await this.parseXrefStreamSection(offset);
        if (nextPrev === "error") return false;
        offset = nextPrev;
      } else {
        return false;
      }
      if (this.encrypted) return false;
    }

    return this.rootObjNum !== null && this.xref.size > 0;
  }

  private async parseClassicXrefSection(offset: number): Promise<number | null | "error"> {
    // Classic xref tables can span several hundred KB for large PDFs; read until trailer dictionary ends.
    let windowSize = Math.min(this.source.size - offset, 256 * 1024);
    let chunk = Buffer.from(await this.readRangeCached(offset, windowSize)).toString("latin1");
    let trailerIdx = chunk.indexOf("trailer");
    while (
      trailerIdx === -1 &&
      offset + windowSize < this.source.size &&
      windowSize < 8 * 1024 * 1024
    ) {
      windowSize = Math.min(this.source.size - offset, windowSize * 2);
      chunk = Buffer.from(await this.readRangeCached(offset, windowSize)).toString("latin1");
      trailerIdx = chunk.indexOf("trailer");
    }
    if (trailerIdx === -1) return "error";

    // Ensure full trailer dict is in chunk
    const trailerTail = chunk.slice(trailerIdx + "trailer".length);
    const dict = parseTopLevelDict(trailerTail);
    if (!dict) return "error";
    if (dict.has("/Encrypt")) {
      this.encrypted = true;
      return "error";
    }
    if (this.rootObjNum === null) {
      this.rootObjNum = parseIndirectRef(dict.get("/Root"));
    }

    // Parse xref subsections before `trailer`
    const xrefBody = chunk.slice(0, trailerIdx);
    let pos = xrefBody.indexOf("xref");
    if (pos === -1) return "error";
    pos += 4;

    const len = xrefBody.length;
    while (pos < len) {
      pos = skipWsAndComments(xrefBody, pos);
      if (pos >= len) break;
      const headerMatch = /^(\d+)\s+(\d+)/.exec(xrefBody.slice(pos, pos + 40));
      if (!headerMatch) break;
      const firstObj = Number(headerMatch[1]);
      const count = Number(headerMatch[2]);
      pos += headerMatch[0].length;
      for (let i = 0; i < count; i++) {
        pos = skipWsAndComments(xrefBody, pos);
        const entrySlice = xrefBody.slice(pos, pos + 20);
        const entryMatch = /^(\d{10})\s+(\d{5})\s+([fn])/.exec(entrySlice);
        if (!entryMatch) return "error";
        pos += entryMatch[0].length;
        const objNum = firstObj + i;
        if (entryMatch[3] === "n" && !this.xref.has(objNum)) {
          this.xref.set(objNum, { kind: "offset", offset: Number(entryMatch[1]) });
        }
      }
    }

    // Handle hybrid-reference PDFs (`/XRefStm`)
    const xrefStmOffset = dict.get("/XRefStm");
    if (xrefStmOffset && /^\d+$/.test(xrefStmOffset.trim())) {
      const stmResult = await this.parseXrefStreamSection(Number(xrefStmOffset.trim()));
      if (stmResult === "error") return "error";
    }

    const prevRaw = dict.get("/Prev");
    return prevRaw && /^\d+$/.test(prevRaw.trim()) ? Number(prevRaw.trim()) : null;
  }

  private async parseXrefStreamSection(offset: number): Promise<number | null | "error"> {
    const obj = await this.readIndirectObjectAtOffset(0, offset);
    if (!obj || !obj.streamBytes) return "error";
    const dict = parseTopLevelDict(obj.valueText);
    if (!dict || dict.get("/Type")?.trim() !== "/XRef") return "error";
    if (dict.has("/Encrypt")) {
      this.encrypted = true;
      return "error";
    }
    if (this.rootObjNum === null) {
      this.rootObjNum = parseIndirectRef(dict.get("/Root"));
    }

    const widths = parseNumberList(dict.get("/W"));
    const size = Number(dict.get("/Size") ?? 0);
    if (!widths || widths.length !== 3 || !Number.isSafeInteger(size) || size <= 0) return "error";
    const [w1, w2, w3] = widths as [number, number, number];
    const rowLen = w1 + w2 + w3;
    if (rowLen <= 0) return "error";

    const indexList = parseNumberList(dict.get("/Index")) ?? [0, size];
    if (indexList.length === 0 || indexList.length % 2 !== 0) return "error";

    const decoded = decodePdfStream(dict, obj.streamBytes);
    if (!decoded) return "error";

    let cursor = 0;
    for (let s = 0; s < indexList.length; s += 2) {
      const firstObj = indexList[s]!;
      const count = indexList[s + 1]!;
      for (let i = 0; i < count; i++) {
        if (cursor + rowLen > decoded.byteLength) return "error";
        const type = w1 === 0 ? 1 : readBigEndianInt(decoded, cursor, w1);
        const f2 = w2 === 0 ? 0 : readBigEndianInt(decoded, cursor + w1, w2);
        const f3 = w3 === 0 ? 0 : readBigEndianInt(decoded, cursor + w1 + w2, w3);
        cursor += rowLen;
        const objNum = firstObj + i;
        if (!this.xref.has(objNum)) {
          if (type === 1) {
            this.xref.set(objNum, { kind: "offset", offset: f2 });
          } else if (type === 2) {
            this.xref.set(objNum, { kind: "objstm", stmObjNum: f2, index: f3 });
          }
        }
      }
    }

    const prevRaw = dict.get("/Prev");
    return prevRaw && /^\d+$/.test(prevRaw.trim()) ? Number(prevRaw.trim()) : null;
  }

  async readObject(objNum: number): Promise<ParsedObject | null> {
    if (this.objectCache.has(objNum)) return this.objectCache.get(objNum) ?? null;
    const entry = this.xref.get(objNum);
    if (!entry) {
      this.objectCache.set(objNum, null);
      return null;
    }
    let result: ParsedObject | null = null;
    if (entry.kind === "offset") {
      result = await this.readIndirectObjectAtOffset(objNum, entry.offset);
    } else {
      const stmMap = await this.loadObjectStream(entry.stmObjNum);
      const text = stmMap?.get(objNum);
      if (text !== undefined) {
        result = { objNum, valueText: text };
      }
    }
    this.objectCache.set(objNum, result);
    return result;
  }

  private async loadObjectStream(stmObjNum: number): Promise<Map<number, string> | null> {
    if (this.objStmCache.has(stmObjNum)) return this.objStmCache.get(stmObjNum) ?? null;
    const stmObj = await this.readObject(stmObjNum);
    if (!stmObj || !stmObj.streamBytes) {
      this.objStmCache.set(stmObjNum, null);
      return null;
    }
    const dict = parseTopLevelDict(stmObj.valueText);
    if (!dict || dict.get("/Type")?.trim() !== "/ObjStm") {
      this.objStmCache.set(stmObjNum, null);
      return null;
    }
    const n = Number(dict.get("/N") ?? 0);
    const first = Number(dict.get("/First") ?? -1);
    if (!Number.isSafeInteger(n) || n <= 0 || !Number.isSafeInteger(first) || first < 0) {
      this.objStmCache.set(stmObjNum, null);
      return null;
    }
    const decoded = decodePdfStream(dict, stmObj.streamBytes);
    if (!decoded || first > decoded.byteLength) {
      this.objStmCache.set(stmObjNum, null);
      return null;
    }
    const headerStr = Buffer.from(decoded.subarray(0, first)).toString("latin1").trim();
    const nums = headerStr.split(/\s+/).map(Number);
    if (nums.length < n * 2) {
      this.objStmCache.set(stmObjNum, null);
      return null;
    }
    const map = new Map<number, string>();
    const fullStr = Buffer.from(decoded).toString("latin1");
    for (let i = 0; i < n; i++) {
      const id = nums[i * 2]!;
      const relOff = nums[i * 2 + 1]!;
      const nextRelOff = i + 1 < n ? nums[(i + 1) * 2 + 1]! : decoded.byteLength - first;
      const start = first + relOff;
      const end = first + nextRelOff;
      if (start < first || end > decoded.byteLength || end < start) continue;
      map.set(id, fullStr.slice(start, end).trim());
    }
    this.objStmCache.set(stmObjNum, map);
    return map;
  }

  private async readIndirectObjectAtOffset(
    expectedObjNum: number,
    offset: number,
  ): Promise<ParsedObject | null> {
    if (offset < 0 || offset >= this.source.size) return null;
    // Read initial 8 KiB window for header + object value (expanding if dictionary/array is larger)
    let winLen = Math.min(this.source.size - offset, 8192);
    let buf = await this.readRangeCached(offset, winLen);
    let str = Buffer.from(buf).toString("latin1");
    const hdr = /^\s*(\d+)\s+\d+\s+obj\b/.exec(str);
    if (!hdr) return null;
    const actualObjNum = expectedObjNum || Number(hdr[1]);

    let valStart = skipWsAndComments(str, hdr[0].length);
    let valEnd = skipPdfValue(str, valStart);
    while (valEnd >= str.length && offset + winLen < this.source.size && winLen < 2 * 1024 * 1024) {
      winLen = Math.min(this.source.size - offset, winLen * 4);
      buf = await this.readRangeCached(offset, winLen);
      str = Buffer.from(buf).toString("latin1");
      valStart = skipWsAndComments(str, hdr[0].length);
      valEnd = skipPdfValue(str, valStart);
    }
    if (valEnd <= valStart) return null;

    const valueText = str.slice(valStart, valEnd).trim();
    const afterVal = skipWsAndComments(str, valEnd);

    if (str.slice(afterVal, afterVal + 6) === "stream") {
      // Stream keyword must be followed by CRLF or LF (per PDF spec 7.3.8.1)
      let streamDataRel = afterVal + 6;
      if (str.charCodeAt(streamDataRel) === 0x0d && str.charCodeAt(streamDataRel + 1) === 0x0a) {
        streamDataRel += 2;
      } else if (str.charCodeAt(streamDataRel) === 0x0a || str.charCodeAt(streamDataRel) === 0x0d) {
        streamDataRel += 1;
      } else {
        return null;
      }

      const dict = parseTopLevelDict(valueText);
      if (!dict) return null;
      const lenRaw = dict.get("/Length");
      let streamLength: number | null = null;
      if (lenRaw && /^\d+$/.test(lenRaw.trim())) {
        streamLength = Number(lenRaw.trim());
      } else {
        const lenRef = parseIndirectRef(lenRaw);
        if (lenRef !== null) {
          const lenObj = await this.readObject(lenRef);
          if (lenObj && /^\d+$/.test(lenObj.valueText.trim())) {
            streamLength = Number(lenObj.valueText.trim());
          }
        }
      }
      if (
        streamLength === null ||
        streamLength < 0 ||
        streamLength > MAX_EXTRACTED_BYTES ||
        offset + streamDataRel + streamLength > this.source.size
      ) {
        return null;
      }

      let streamBytes: Uint8Array;
      if (streamDataRel + streamLength <= buf.byteLength) {
        streamBytes = buf.subarray(streamDataRel, streamDataRel + streamLength);
      } else {
        streamBytes = await this.readRangeCached(offset + streamDataRel, streamLength);
      }
      if (streamBytes.byteLength !== streamLength) return null;
      return { objNum: actualObjNum, valueText, streamBytes };
    }

    return { objNum: actualObjNum, valueText };
  }
}

interface FoundPage {
  readonly objNum: number;
  readonly pageDict: Map<string, string>;
  readonly inherited: ReadonlyMap<string, string>;
}

const INHERITABLE_PAGE_KEYS = ["/Resources", "/MediaBox", "/CropBox", "/Rotate"] as const;
const SKIPPED_PAGE_DICT_KEYS = new Set(["/Parent", "/Thumb", "/B", "/StructParents", "/Tabs"]);

async function locatePageInTree(
  reader: PdfRandomAccessReader,
  nodeObjNum: number,
  targetIndexZeroBased: number,
  inherited: ReadonlyMap<string, string>,
  depth = 0,
): Promise<{ readonly found: FoundPage | null; readonly count: number }> {
  if (depth > 32) return { found: null, count: 0 };
  const obj = await reader.readObject(nodeObjNum);
  if (!obj) return { found: null, count: 0 };
  const dict = parseTopLevelDict(obj.valueText);
  if (!dict) return { found: null, count: 0 };
  const type = dict.get("/Type")?.trim();

  if (type === "/Page") {
    return {
      found: targetIndexZeroBased === 0 ? { objNum: nodeObjNum, pageDict: dict, inherited } : null,
      count: 1,
    };
  }

  if (type !== "/Pages") return { found: null, count: 0 };

  const declaredCount = Number(dict.get("/Count") ?? -1);
  if (
    Number.isSafeInteger(declaredCount) &&
    declaredCount >= 0 &&
    targetIndexZeroBased >= declaredCount
  ) {
    return { found: null, count: declaredCount };
  }

  const nextInherited = new Map(inherited);
  for (const key of INHERITABLE_PAGE_KEYS) {
    const val = dict.get(key);
    if (val !== undefined) nextInherited.set(key, val);
  }

  const kids = parseRefArray(dict.get("/Kids"));
  if (!kids) return { found: null, count: 0 };

  let seen = 0;
  for (const kidObjNum of kids) {
    const child = await locatePageInTree(
      reader,
      kidObjNum,
      targetIndexZeroBased - seen,
      nextInherited,
      depth + 1,
    );
    if (child.found) {
      return {
        found: child.found,
        count: declaredCount > 0 ? declaredCount : seen + child.count,
      };
    }
    if (child.count <= 0) return { found: null, count: 0 };
    seen += child.count;
  }

  return { found: null, count: declaredCount > 0 ? declaredCount : seen };
}

function serializeDict(entries: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  for (const [k, v] of entries) parts.push(`${k} ${v}`);
  return `<< ${parts.join(" ")} >>`;
}

/**
 * Extracts a single self-contained PDF page (1-indexed) from a PDF byte source.
 * Returns `{ kind: "full" }` when the source is already small or single-page,
 * or `{ kind: "unavailable" }` on encrypted/unsupported/corrupt PDFs.
 */
export async function extractSinglePagePdf(
  source: PdfByteSource,
  page: number,
  options?: { readonly minSourceBytes?: number },
): Promise<PdfPagePreviewOutcome> {
  const minBytes = options?.minSourceBytes ?? MIN_PDF_BYTES_FOR_EXTRACTION;
  if (source.size > MAX_PDF_BYTES_FOR_EXTRACTION) {
    return { kind: "unavailable" };
  }
  if (source.size <= minBytes) {
    return { kind: "full" };
  }

  const reader = new PdfRandomAccessReader(source);
  if (!(await reader.loadHeaderAndXref()) || reader.rootObjNum === null) {
    return { kind: "unavailable" };
  }

  const catalogObj = await reader.readObject(reader.rootObjNum);
  const catalogDict = catalogObj ? parseTopLevelDict(catalogObj.valueText) : null;
  const pagesRootNum = parseIndirectRef(catalogDict?.get("/Pages"));
  if (pagesRootNum === null) return { kind: "unavailable" };

  const pagesRootObj = await reader.readObject(pagesRootNum);
  const pagesRootDict = pagesRootObj ? parseTopLevelDict(pagesRootObj.valueText) : null;
  const totalPages = Number(pagesRootDict?.get("/Count") ?? 0);
  if (!Number.isSafeInteger(totalPages) || totalPages < 1) {
    return { kind: "unavailable" };
  }
  if (totalPages === 1) {
    return { kind: "full", pageCount: 1 };
  }
  if (page > totalPages) {
    return { kind: "unavailable" };
  }

  const located = await locatePageInTree(reader, pagesRootNum, page - 1, new Map());
  if (!located.found) return { kind: "unavailable" };

  // Build clean page dictionary with inherited attributes merged & /Parent pointed to new obj 2.
  const cleanPageDict = new Map<string, string>();
  for (const [k, v] of located.found.inherited) {
    cleanPageDict.set(k, v);
  }
  for (const [k, v] of located.found.pageDict) {
    if (SKIPPED_PAGE_DICT_KEYS.has(k)) continue;
    cleanPageDict.set(k, v);
  }
  cleanPageDict.set("/Type", "/Page");
  cleanPageDict.set("/Parent", "2 0 R");
  // Drop /Annots to avoid pulling link destinations pointing at other pages' dictionaries.
  const pageAnnots = cleanPageDict.get("/Annots");
  if (pageAnnots !== undefined) {
    cleanPageDict.delete("/Annots");
  }

  // BFS all reachable indirect objects from the cleaned page dictionary.
  // Object IDs: 1 = Catalog, 2 = Pages, 3 = Extracted Page, 4.. = reachable dependencies.
  const oldToNew = new Map<number, number>();
  oldToNew.set(located.found.objNum, 3);
  const queue: number[] = [];
  const collected = new Map<number, ParsedObject>();
  let nextNewId = 4;
  let totalStreamBytes = 0;

  const enqueueRef = (refObjNum: number): number | undefined => {
    if (refObjNum === 0 || refObjNum === pagesRootNum || refObjNum === reader.rootObjNum) {
      return undefined;
    }
    const existing = oldToNew.get(refObjNum);
    if (existing !== undefined) return existing;
    if (nextNewId > MAX_EXTRACTED_OBJECTS) return undefined;
    const assigned = nextNewId++;
    oldToNew.set(refObjNum, assigned);
    queue.push(refObjNum);
    return assigned;
  };

  // Rewrite references inside cleanPageDict (except /Parent which is already 2 0 R)
  const rewrittenPageDict = new Map<string, string>();
  for (const [k, v] of cleanPageDict) {
    if (k === "/Parent") {
      rewrittenPageDict.set(k, v);
    } else {
      rewrittenPageDict.set(k, walkPdfRefs(v, enqueueRef));
    }
  }

  while (queue.length > 0) {
    const oldId = queue.shift()!;
    const parsed = await reader.readObject(oldId);
    if (!parsed) return { kind: "unavailable" };

    // Safety guard: never pull in other /Page, /Pages, or /Catalog objects.
    const asDict = parseTopLevelDict(parsed.valueText);
    const objType = asDict?.get("/Type")?.trim();
    if (objType === "/Pages" || objType === "/Catalog" || objType === "/Page") {
      return { kind: "unavailable" };
    }

    if (parsed.streamBytes) {
      totalStreamBytes += parsed.streamBytes.byteLength;
      if (totalStreamBytes > MAX_EXTRACTED_BYTES) return { kind: "unavailable" };
    }

    let rewrittenValue: string;
    if (asDict && parsed.streamBytes) {
      // Rewrite indirect /Length to direct integer so we don't need extra length objects.
      const nextDict = new Map<string, string>();
      for (const [k, v] of asDict) {
        if (k === "/Length") {
          nextDict.set("/Length", String(parsed.streamBytes.byteLength));
        } else {
          nextDict.set(k, walkPdfRefs(v, enqueueRef));
        }
      }
      rewrittenValue = serializeDict(nextDict);
    } else {
      rewrittenValue = walkPdfRefs(parsed.valueText, enqueueRef);
    }

    collected.set(oldToNew.get(oldId)!, {
      objNum: oldToNew.get(oldId)!,
      valueText: rewrittenValue,
      ...(parsed.streamBytes ? { streamBytes: parsed.streamBytes } : {}),
    });
  }

  // Serialize clean PDF-1.4 document
  const chunks: Buffer[] = [];
  let pos = 0;
  const push = (part: string | Uint8Array) => {
    const b = typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part);
    chunks.push(b);
    pos += b.byteLength;
  };

  const totalObjs = nextNewId;
  const offsets = new Array<number>(totalObjs).fill(0);

  push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

  const emitObj = (id: number, valueText: string, streamBytes?: Uint8Array) => {
    offsets[id] = pos;
    if (streamBytes) {
      push(`${id} 0 obj\n${valueText}\nstream\n`);
      push(streamBytes);
      push(`\nendstream\nendobj\n`);
    } else {
      push(`${id} 0 obj\n${valueText}\nendobj\n`);
    }
  };

  emitObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  emitObj(2, "<< /Type /Pages /Kids [ 3 0 R ] /Count 1 >>");
  emitObj(3, serializeDict(rewrittenPageDict));

  for (let id = 4; id < totalObjs; id++) {
    const item = collected.get(id);
    if (!item) return { kind: "unavailable" };
    emitObj(id, item.valueText, item.streamBytes);
  }

  const xrefOffset = pos;
  push(`xref\n0 ${totalObjs}\n`);
  push("0000000000 65535 f \n");
  for (let id = 1; id < totalObjs; id++) {
    push(`${String(offsets[id]!).padStart(10, "0")} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const outBytes = Buffer.concat(chunks);
  if (outBytes.byteLength >= source.size * MIN_SIZE_REDUCTION_RATIO) {
    return { kind: "full", pageCount: totalPages };
  }

  return {
    kind: "page",
    bytes: outBytes,
    page,
    pageCount: totalPages,
  };
}

const pdfPreviewCache = new Map<string, PdfPagePreviewOutcome>();
let pdfPreviewCacheBytes = 0;
const inFlightPdfExtractions = new Map<string, Promise<PdfPagePreviewOutcome>>();
let activeExtractions = 0;
const extractionQueue: Array<() => void> = [];

function acquireExtractionSlot(): Promise<void> {
  if (activeExtractions < MAX_CONCURRENT_EXTRACTIONS) {
    activeExtractions++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    extractionQueue.push(() => {
      activeExtractions++;
      resolve();
    });
  });
}

function releaseExtractionSlot(): void {
  activeExtractions = Math.max(0, activeExtractions - 1);
  const next = extractionQueue.shift();
  if (next) next();
}

function outcomeByteSize(outcome: PdfPagePreviewOutcome): number {
  return outcome.kind === "page" ? outcome.bytes.byteLength : 0;
}

function setCachedPdfPreview(key: string, outcome: PdfPagePreviewOutcome): void {
  const bytes = outcomeByteSize(outcome);
  if (bytes > CACHE_MAX_BYTES) return;
  const existing = pdfPreviewCache.get(key);
  if (existing !== undefined) {
    pdfPreviewCacheBytes -= outcomeByteSize(existing);
    pdfPreviewCache.delete(key);
  }
  while (
    pdfPreviewCache.size >= CACHE_MAX_ENTRIES ||
    (bytes > 0 && pdfPreviewCacheBytes + bytes > CACHE_MAX_BYTES)
  ) {
    const oldestKey = pdfPreviewCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = pdfPreviewCache.get(oldestKey)!;
    pdfPreviewCache.delete(oldestKey);
    pdfPreviewCacheBytes -= outcomeByteSize(oldest);
  }
  pdfPreviewCache.set(key, outcome);
  pdfPreviewCacheBytes += bytes;
}

export function clearPdfPagePreviewCacheForTesting(): void {
  pdfPreviewCache.clear();
  pdfPreviewCacheBytes = 0;
}

export async function getOrCreatePdfPagePreview(input: {
  readonly cacheKey: string;
  readonly page: number;
  readonly sourceSize: number;
  readonly withSource: <A>(fn: (source: PdfByteSource) => Promise<A>) => Promise<A>;
}): Promise<PdfPagePreviewOutcome> {
  if (input.sourceSize > MAX_PDF_BYTES_FOR_EXTRACTION) {
    return { kind: "unavailable" };
  }
  if (input.sourceSize <= MIN_PDF_BYTES_FOR_EXTRACTION) {
    return { kind: "full" };
  }

  const fullKey = `${input.cacheKey}:p=${input.page}`;
  const cached = pdfPreviewCache.get(fullKey);
  if (cached !== undefined) {
    pdfPreviewCache.delete(fullKey);
    pdfPreviewCache.set(fullKey, cached);
    return cached;
  }

  const pending = inFlightPdfExtractions.get(fullKey);
  if (pending) return pending;

  const task = (async (): Promise<PdfPagePreviewOutcome> => {
    await acquireExtractionSlot();
    try {
      const outcome = await input.withSource((source) => extractSinglePagePdf(source, input.page));
      setCachedPdfPreview(fullKey, outcome);
      return outcome;
    } catch {
      return { kind: "unavailable" };
    } finally {
      releaseExtractionSlot();
      inFlightPdfExtractions.delete(fullKey);
    }
  })();

  inFlightPdfExtractions.set(fullKey, task);
  return task;
}
