import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "@effect/vitest";

import {
  clearPdfPagePreviewCacheForTesting,
  extractSinglePagePdf,
  getOrCreatePdfPagePreview,
  parsePdfPagePreviewRequest,
  pdfByteSourceFromBytes,
  type PdfByteSource,
} from "./pdfPagePreview.ts";

function makeClassicPdf(options: {
  readonly pages: number;
  readonly paddingPerLaterPageBytes: number;
  readonly encrypt?: boolean;
  readonly inheritMediaBox?: boolean;
}): Uint8Array {
  const chunks: Buffer[] = [];
  const offsets: number[] = [0];
  let pos = 0;
  const push = (strOrBuf: string | Buffer) => {
    const b = typeof strOrBuf === "string" ? Buffer.from(strOrBuf, "latin1") : strOrBuf;
    chunks.push(b);
    pos += b.length;
  };
  const startObj = (id: number) => {
    offsets[id] = pos;
    push(`${id} 0 obj\n`);
  };

  push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  const kids = Array.from({ length: options.pages }, (_, i) => `${4 + i * 2} 0 R`).join(" ");
  startObj(1);
  push("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  startObj(2);
  push(
    `<< /Type /Pages /Kids [ ${kids} ] /Count ${options.pages}${
      options.inheritMediaBox
        ? " /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >>"
        : ""
    } >>\nendobj\n`,
  );
  startObj(3);
  push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

  for (let i = 0; i < options.pages; i++) {
    const pageId = 4 + i * 2;
    const contentId = 5 + i * 2;
    startObj(pageId);
    push(
      options.inheritMediaBox
        ? `<< /Type /Page /Parent 2 0 R /Contents ${contentId} 0 R >>\nendobj\n`
        : `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
    );
    const header = `BT /F1 18 Tf 72 720 Td (Page ${i + 1} Content) Tj ET\n`;
    const body =
      i === 0 || options.paddingPerLaterPageBytes <= 0
        ? Buffer.from(header, "latin1")
        : Buffer.from(
            header +
              `% ${"X".repeat(76)}\n`.repeat(Math.ceil(options.paddingPerLaterPageBytes / 79)),
            "latin1",
          );
    startObj(contentId);
    push(`<< /Length ${body.length} >>\nstream\n`);
    push(body);
    push("\nendstream\nendobj\n");
  }

  const xrefOffset = pos;
  const totalObjs = 4 + options.pages * 2;
  push(`xref\n0 ${totalObjs}\n`);
  push("0000000000 65535 f \n");
  for (let id = 1; id < totalObjs; id++) {
    push(`${String(offsets[id]!).padStart(10, "0")} 00000 n \n`);
  }
  push(
    `trailer\n<< /Size ${totalObjs} /Root 1 0 R${
      options.encrypt ? " /Encrypt << /Filter /Standard /V 2 >>" : ""
    } >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );
  return Buffer.concat(chunks);
}

function makePdf15XrefAndObjStm(): Uint8Array {
  const chunks: Buffer[] = [];
  let pos = 0;
  const push = (strOrBuf: string | Buffer) => {
    const b = typeof strOrBuf === "string" ? Buffer.from(strOrBuf, "latin1") : strOrBuf;
    chunks.push(b);
    pos += b.length;
  };
  push("%PDF-1.5\n%\xE2\xE3\xCF\xD3\n");

  // Object 1 (Catalog) & Object 2 (Pages) & Object 3 (Font) stored inside ObjStm (object 8)
  const obj1 = "<< /Type /Catalog /Pages 2 0 R >>";
  const obj2 = "<< /Type /Pages /Kids [ 4 0 R 6 0 R ] /Count 2 >>";
  const obj3 = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  const objStmHeader = `1 0 2 ${obj1.length + 1} 3 ${obj1.length + 1 + obj2.length + 1} `;
  const objStmRaw = Buffer.from(`${objStmHeader}${obj1} ${obj2} ${obj3}`, "latin1");
  const objStmCompressed = NodeZlib.deflateSync(objStmRaw);

  const offsets = new Map<number, number>();

  // Obj 4: Page 1
  offsets.set(4, pos);
  push(
    "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>\nendobj\n",
  );
  // Obj 5: Page 1 content
  const p1Stream = Buffer.from("BT /F1 18 Tf 72 720 Td (PDF 1.5 First Page) Tj ET\n", "latin1");
  offsets.set(5, pos);
  push(`5 0 obj\n<< /Length ${p1Stream.length} >>\nstream\n`);
  push(p1Stream);
  push("\nendstream\nendobj\n");
  // Obj 6: Page 2
  offsets.set(6, pos);
  push(
    "6 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 7 0 R >>\nendobj\n",
  );
  // Obj 7: Heavy Page 2 content (400 KB)
  const p2Stream = Buffer.from(`% ${"Z".repeat(76)}\n`.repeat(5200), "latin1");
  offsets.set(7, pos);
  push(`7 0 obj\n<< /Length ${p2Stream.length} >>\nstream\n`);
  push(p2Stream);
  push("\nendstream\nendobj\n");
  // Obj 8: ObjStm
  offsets.set(8, pos);
  push(
    `8 0 obj\n<< /Type /ObjStm /N 3 /First ${objStmHeader.length} /Filter /FlateDecode /Length ${objStmCompressed.length} >>\nstream\n`,
  );
  push(objStmCompressed);
  push("\nendstream\nendobj\n");

  // Obj 9: XRef stream (/W [1 4 1], /Size 10)
  const xrefOffset = pos;
  offsets.set(9, xrefOffset);
  const rows = Buffer.alloc(10 * 6);
  const setRow = (id: number, type: number, f2: number, f3: number) => {
    const base = id * 6;
    rows[base] = type;
    rows.writeUInt32BE(f2, base + 1);
    rows[base + 5] = f3;
  };
  setRow(0, 0, 0, 255);
  setRow(1, 2, 8, 0);
  setRow(2, 2, 8, 1);
  setRow(3, 2, 8, 2);
  for (const id of [4, 5, 6, 7, 8, 9]) setRow(id, 1, offsets.get(id)!, 0);
  const xrefCompressed = NodeZlib.deflateSync(rows);
  push(
    `9 0 obj\n<< /Type /XRef /Size 10 /Root 1 0 R /W [1 4 1] /Filter /FlateDecode /Length ${xrefCompressed.length} >>\nstream\n`,
  );
  push(xrefCompressed);
  push(`\nendstream\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

describe("pdfPagePreview", () => {
  it("parses pdf-page and preview-only query parameters", () => {
    expect(parsePdfPagePreviewRequest(new URLSearchParams(""))).toBeNull();
    expect(parsePdfPagePreviewRequest(new URLSearchParams("pdf-page=0"))).toBeNull();
    expect(parsePdfPagePreviewRequest(new URLSearchParams("pdf-page=1"))).toEqual({
      page: 1,
      previewOnly: false,
    });
    expect(parsePdfPagePreviewRequest(new URLSearchParams("pdf-page=4&preview-only=1"))).toEqual({
      page: 4,
      previewOnly: true,
    });
  });

  it("extracts a compact self-contained single page from a large multi-page classic PDF", async () => {
    const pdf = makeClassicPdf({
      pages: 10,
      paddingPerLaterPageBytes: 120_000,
      inheritMediaBox: true,
    });
    expect(pdf.byteLength).toBeGreaterThan(1_000_000);

    const baseSource = pdfByteSourceFromBytes(pdf);
    let rangeReads = 0;
    const countedSource: PdfByteSource = {
      size: baseSource.size,
      readRange: (start, length) => {
        rangeReads += 1;
        return baseSource.readRange(start, length);
      },
    };
    const outcome = await extractSinglePagePdf(countedSource, 1);
    expect(outcome.kind).toBe("page");
    if (outcome.kind !== "page") return;
    // Head + tail cached reads avoid per-object syscall roundtrips on page 1 extraction.
    expect(rangeReads).toBeLessThanOrEqual(3);
    expect(outcome.page).toBe(1);
    expect(outcome.pageCount).toBe(10);
    expect(outcome.bytes.byteLength).toBeLessThan(4096);

    const text = Buffer.from(outcome.bytes).toString("latin1");
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text).toContain("Page 1 Content");
    expect(text).toContain("/MediaBox [0 0 612 792]");
    // Verify nested indirect refs inside << /Font << /F1 N 0 R >> >> were rewritten and Font object included
    expect(text).toContain("/Subtype /Type1");
    expect(text).toContain("/BaseFont /Helvetica");
    expect(text).not.toContain("Page 2 Content");
  });

  it("extracts page 1 from PDF 1.5 cross-reference streams and compressed object streams", async () => {
    const pdf = makePdf15XrefAndObjStm();
    expect(pdf.byteLength).toBeGreaterThan(350_000);

    const outcome = await extractSinglePagePdf(pdfByteSourceFromBytes(pdf), 1);
    expect(outcome.kind).toBe("page");
    if (outcome.kind !== "page") return;
    expect(outcome.pageCount).toBe(2);
    expect(outcome.bytes.byteLength).toBeLessThan(4096);
    expect(Buffer.from(outcome.bytes).toString("latin1")).toContain("PDF 1.5 First Page");
  });

  it("returns unavailable for encrypted PDFs or out-of-range pages, and full for small/1-page PDFs", async () => {
    const encrypted = makeClassicPdf({
      pages: 5,
      paddingPerLaterPageBytes: 100_000,
      encrypt: true,
    });
    expect(await extractSinglePagePdf(pdfByteSourceFromBytes(encrypted), 1)).toEqual({
      kind: "unavailable",
    });

    const singlePage = makeClassicPdf({ pages: 1, paddingPerLaterPageBytes: 0 });
    expect(await extractSinglePagePdf(pdfByteSourceFromBytes(singlePage), 1)).toEqual({
      kind: "full",
    });

    const multi = makeClassicPdf({ pages: 3, paddingPerLaterPageBytes: 200_000 });
    expect(await extractSinglePagePdf(pdfByteSourceFromBytes(multi), 99)).toEqual({
      kind: "unavailable",
    });
  });

  it("caches extracted pages by revision key and invalidates on revision change", async () => {
    clearPdfPagePreviewCacheForTesting();
    const pdf = makeClassicPdf({ pages: 6, paddingPerLaterPageBytes: 120_000 });
    let readCalls = 0;
    const withSource = <A>(fn: (s: PdfByteSource) => Promise<A>): Promise<A> => {
      readCalls += 1;
      return fn(pdfByteSourceFromBytes(pdf));
    };

    const first = await getOrCreatePdfPagePreview({
      cacheKey: "doc:rev1",
      page: 1,
      sourceSize: pdf.byteLength,
      withSource,
    });
    const second = await getOrCreatePdfPagePreview({
      cacheKey: "doc:rev1",
      page: 1,
      sourceSize: pdf.byteLength,
      withSource,
    });
    expect(first.kind).toBe("page");
    expect(second).toBe(first);
    expect(readCalls).toBe(1);

    await getOrCreatePdfPagePreview({
      cacheKey: "doc:rev2",
      page: 1,
      sourceSize: pdf.byteLength,
      withSource,
    });
    expect(readCalls).toBe(2);
  });
});
