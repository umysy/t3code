import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  download: vi.fn(),
  writeGenerated: vi.fn(),
  dispose: vi.fn(),
  read: vi.fn(),
  close: vi.fn(),
  fetch: vi.fn(),
  files: new Map<string, Uint8Array>(),
  directories: new Set<string>(),
}));
vi.mock("./attachmentDownload", () => ({
  downloadAttachmentForPreview: mocks.download,
  writeGeneratedAttachmentFile: mocks.writeGenerated,
}));
vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));
vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;
    constructor(...parts: Array<string | Directory>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
    get name(): string {
      return this.uri.split("/").at(-1)!;
    }
    get exists(): boolean {
      return mocks.directories.has(this.uri);
    }
    create(): void {
      mocks.directories.add(this.uri);
    }
    list(): Array<Directory | File> {
      const prefix = `${this.uri}/`;
      const results: Array<Directory | File> = [];
      for (const uri of mocks.directories) {
        if (uri.startsWith(prefix) && !uri.slice(prefix.length).includes("/")) {
          results.push(new Directory(uri));
        }
      }
      for (const uri of mocks.files.keys()) {
        if (uri.startsWith(prefix) && !uri.slice(prefix.length).includes("/")) {
          results.push(new File(uri));
        }
      }
      return results;
    }
    delete(): void {
      mocks.directories.delete(this.uri);
      const prefix = `${this.uri}/`;
      for (const uri of mocks.directories) {
        if (uri.startsWith(prefix)) mocks.directories.delete(uri);
      }
      for (const uri of mocks.files.keys()) {
        if (uri.startsWith(prefix)) mocks.files.delete(uri);
      }
    }
  }
  class File {
    readonly uri: string;
    constructor(source: Directory | string, name?: string) {
      this.uri = typeof source === "string" ? source : `${source.uri}/${name!}`;
    }
    get name(): string {
      return this.uri.split("/").at(-1)!;
    }
    get exists(): boolean {
      return mocks.files.has(this.uri);
    }
    get size(): number {
      return mocks.files.get(this.uri)?.byteLength ?? 0;
    }
    write(content: Uint8Array | string): void {
      mocks.files.set(
        this.uri,
        typeof content === "string" ? new TextEncoder().encode(content) : content,
      );
    }
    copy(destination: File): void {
      const bytes = mocks.files.get(this.uri) ?? new TextEncoder().encode("%PDF-1.4\ncopied");
      mocks.files.set(destination.uri, bytes);
    }
    delete(): void {
      mocks.files.delete(this.uri);
    }
    open() {
      const stored = mocks.files.get(this.uri);
      return {
        readBytes: stored ? () => Promise.resolve(stored.subarray(0, 5)) : mocks.read,
        close: mocks.close,
      };
    }
  }
  return {
    Directory,
    File,
    FileMode: { ReadOnly: "r" },
    Paths: { cache: "file:///cache" },
  };
});

import { EnvironmentId } from "@t3tools/contracts";
import {
  clearPdfPreviewCacheForEnvironment,
  evictPdfPreviewCache,
  isPdfPreviewUri,
  pdfLinkUrl,
  preparePdfFirstPagePreview,
  preparePdfPreview,
  resetPdfPreviewMemoryCacheForTesting,
} from "./pdfPreview";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.files.clear();
  mocks.directories.clear();
  resetPdfPreviewMemoryCacheForTesting();
  mocks.download.mockResolvedValue({ uri: "file:///cache/preview.pdf", dispose: mocks.dispose });
  mocks.read.mockResolvedValue(new TextEncoder().encode("%PDF-"));
});

describe("PDF navigation", () => {
  it.each(["javascript:alert(1)", "file:///private/a.pdf"])(
    "ignores unsupported or invalid PDF links: %s",
    (href) => {
      expect(pdfLinkUrl(href, "https://environment.test/a.pdf")).toBeNull();
    },
  );

  it("recognizes signed PDF links with queries and page fragments", () => {
    expect(
      isPdfPreviewUri("https://environment.test/api/assets/token/Syllabus.PDF?x=1#page=8"),
    ).toBe(true);
    expect(isPdfPreviewUri("file:///local/document.pdf")).toBe(true);
    expect(isPdfPreviewUri("https://environment.test/index.html?file=syllabus.pdf")).toBe(false);
    expect(isPdfPreviewUri("invalid")).toBe(false);
  });
});

describe("preparing native PDFs", () => {
  it("downloads from the selected environment without sending the page fragment", async () => {
    const signal = new AbortController().signal;
    const result = await preparePdfPreview("https://remote.test/a.pdf?token=secret#page=8", signal);
    expect(mocks.download).toHaveBeenCalledWith({
      url: "https://remote.test/a.pdf?token=secret",
      attachment: { name: "preview.pdf", mimeType: "application/pdf" },
      signal: expect.any(AbortSignal),
    });
    expect(result?.uri).toBe("file:///cache/preview.pdf");
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(mocks.dispose).not.toHaveBeenCalled();
    result?.dispose();
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it("opens local files without downloading or deleting the caller's file", async () => {
    const result = await preparePdfPreview(
      "file:///draft.pdf#page=3",
      new AbortController().signal,
    );
    expect(result?.uri).toBe("file:///draft.pdf");
    result?.dispose();
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.dispose).not.toHaveBeenCalled();
  });

  it("caches downloaded PDFs across repeat opens and evicts on explicit retry", async () => {
    const share = vi.fn();
    mocks.download.mockResolvedValue({
      uri: "file:///cache/cached.pdf",
      share,
      dispose: mocks.dispose,
    });
    const url = "https://remote.test/cached.pdf?token=stable#page=1";
    const first = await preparePdfPreview(url, new AbortController().signal);
    expect(first?.uri).toBe("file:///cache/cached.pdf");
    first?.dispose();
    // Retained in bounded cache across unmount.
    expect(mocks.dispose).not.toHaveBeenCalled();

    const second = await preparePdfPreview(url, new AbortController().signal);
    expect(second?.uri).toBe("file:///cache/cached.pdf");
    expect(mocks.download).toHaveBeenCalledTimes(1);
    second?.dispose();

    // Evicting disposes the old file and forces a fresh download on the next open.
    evictPdfPreviewCache(url);
    expect(mocks.dispose).toHaveBeenCalledOnce();
    const third = await preparePdfPreview(url, new AbortController().signal);
    expect(third?.uri).toBe("file:///cache/cached.pdf");
    expect(mocks.download).toHaveBeenCalledTimes(2);
    third?.dispose();
    evictPdfPreviewCache(url);
  });

  it("holds a validation lease during async header verification and never resurrects evicted entries", async () => {
    const url = "https://remote.test/race-evict.pdf";
    const disposeFirst = vi.fn();
    const disposeSecond = vi.fn();
    const share = vi.fn();
    mocks.download
      .mockResolvedValueOnce({ uri: "file:///cache/v1.pdf", share, dispose: disposeFirst })
      .mockResolvedValueOnce({ uri: "file:///cache/v2.pdf", share, dispose: disposeSecond });

    const initial = await preparePdfPreview(url, new AbortController().signal);
    initial?.dispose();
    expect(disposeFirst).not.toHaveBeenCalled();

    // Pause verifyPdfHeader while evicting the entry mid-check.
    let resolveHeader!: (bytes: Uint8Array) => void;
    let notifyHeaderStarted!: () => void;
    const headerStarted = new Promise<void>((resolve) => {
      notifyHeaderStarted = resolve;
    });
    mocks.read.mockImplementationOnce(
      () =>
        new Promise<Uint8Array>((resolve) => {
          resolveHeader = resolve;
          notifyHeaderStarted();
        }),
    );
    const secondPromise = preparePdfPreview(url, new AbortController().signal);
    await headerStarted;
    // Evict while verifyPdfHeader is still awaiting: must NOT dispose while validation lease is held!
    evictPdfPreviewCache(url);
    expect(disposeFirst).not.toHaveBeenCalled();

    // Now allow header check to finish: caller must NOT reuse evicted v1; v1 disposes and v2 downloads.
    resolveHeader(new TextEncoder().encode("%PDF-"));
    const second = await secondPromise;
    expect(disposeFirst).toHaveBeenCalledOnce();
    expect(second?.uri).toBe("file:///cache/v2.pdf");
    second?.dispose();
    evictPdfPreviewCache(url);
    expect(disposeSecond).toHaveBeenCalledOnce();
  });

  it("coalesces concurrent downloads for the same URL and avoids same-URL overwrite leaks", async () => {
    const url = "https://remote.test/concurrent.pdf";
    const disposeFile = vi.fn();
    const share = vi.fn();
    let resolveDownload!: (value: {
      uri: string;
      share: typeof share;
      dispose: typeof disposeFile;
    }) => void;
    mocks.download.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDownload = resolve;
        }),
    );

    const p1 = preparePdfPreview(url, new AbortController().signal);
    const p2 = preparePdfPreview(url, new AbortController().signal);
    expect(mocks.download).toHaveBeenCalledTimes(1);

    resolveDownload({ uri: "file:///cache/shared.pdf", share, dispose: disposeFile });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1?.uri).toBe("file:///cache/shared.pdf");
    expect(r2?.uri).toBe("file:///cache/shared.pdf");

    // Evicting while both leases are active defers disposal until both release.
    evictPdfPreviewCache(url);
    expect(disposeFile).not.toHaveBeenCalled();
    r1?.dispose();
    expect(disposeFile).not.toHaveBeenCalled();
    r2?.dispose();
    expect(disposeFile).toHaveBeenCalledOnce();
  });

  it("uses server single-page PDF preview when available and falls back cleanly when unavailable", async () => {
    const url = "https://remote.test/api/assets/tok.sig/report.pdf#page=2";
    const disposePage = vi.fn();
    const share = vi.fn();
    const pageBytes = new TextEncoder().encode("%PDF-1.4\npage2");
    mocks.fetch.mockResolvedValueOnce(
      new Response(pageBytes, {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-length": String(pageBytes.byteLength),
          "x-t3-pdf-preview": "page",
          "x-t3-pdf-page-count": "12",
        },
      }),
    );
    mocks.writeGenerated.mockResolvedValueOnce({
      uri: "file:///cache/preview-page-2.pdf",
      share,
      dispose: disposePage,
    });

    const preview = await preparePdfFirstPagePreview(url, new AbortController().signal);
    expect(mocks.fetch).toHaveBeenCalledWith(
      "https://remote.test/api/assets/tok.sig/report.pdf?pdf-page=2&preview-only=1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(preview).toMatchObject({
      kind: "page",
      uri: "file:///cache/preview-page-2.pdf",
      page: 2,
      pageCount: 12,
    });
    expect(mocks.download).not.toHaveBeenCalled();
    preview?.dispose();
    expect(disposePage).toHaveBeenCalledOnce();

    // Unavailable (204, e.g., encrypted PDF) falls back to full native download.
    const encUrl = "https://remote.test/api/assets/tok.sig/secret.pdf";
    const disposeFull = vi.fn();
    mocks.fetch.mockResolvedValueOnce(
      new Response(null, { status: 204, headers: { "x-t3-pdf-preview": "unavailable" } }),
    );
    mocks.download.mockResolvedValueOnce({
      uri: "file:///cache/secret.pdf",
      share,
      dispose: disposeFull,
    });
    const fallback = await preparePdfFirstPagePreview(encUrl, new AbortController().signal);
    expect(fallback).toMatchObject({ kind: "full", uri: "file:///cache/secret.pdf" });
    expect(mocks.download).toHaveBeenCalledTimes(1);
    fallback?.dispose();
    evictPdfPreviewCache(encUrl);
    expect(disposeFull).toHaveBeenCalledOnce();

    const unknownSize = "https://remote.test/api/assets/tok.sig/streamed.pdf";
    const response = new Response(pageBytes, { headers: { "x-t3-pdf-preview": "full" } });
    const buffer = vi.spyOn(response, "arrayBuffer");
    mocks.fetch.mockResolvedValueOnce(response);
    mocks.writeGenerated.mockResolvedValueOnce({
      uri: "file:///cache/unbounded.pdf",
      share,
      dispose: vi.fn(),
    });
    const streamed = await preparePdfFirstPagePreview(unknownSize, new AbortController().signal);
    expect(buffer).not.toHaveBeenCalled();
    expect(streamed).toMatchObject({ kind: "full", uri: "file:///cache/preview.pdf" });
    streamed?.dispose();
    evictPdfPreviewCache(unknownSize);
  });

  it("discards a PDF download that finishes after its environment is removed", async () => {
    const environmentId = EnvironmentId.make("env-cleared");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const url = "https://remote.test/api/assets/removed/sample.pdf";
    mocks.download.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      return { uri: "file:///cache/late.pdf", share: vi.fn(), dispose: mocks.dispose };
    });
    const pending = preparePdfPreview(url, new AbortController().signal, {
      environmentId,
      resourceKey: "late",
      immutable: true,
    });
    await started.promise;
    await clearPdfPreviewCacheForEnvironment(environmentId);
    finish.resolve();
    expect(await pending).toBeNull();
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it("reuses in-memory cached PDFs across fresh signed tokens when fileRevision is unchanged, misses on replacement, and clears per environment", async () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const share = vi.fn();
    const disposeV1 = vi.fn();
    const disposeV2 = vi.fn();
    const disposeEnvB = vi.fn();
    const pdfBytesV1 = new TextEncoder().encode("%PDF-1.4\nv1-body");
    const pdfBytesV2 = new TextEncoder().encode("%PDF-1.4\nv2-body");
    mocks.download
      .mockImplementationOnce(async () => {
        mocks.files.set("file:///cache/dl-v1.pdf", pdfBytesV1);
        return { uri: "file:///cache/dl-v1.pdf", share, dispose: disposeV1 };
      })
      .mockImplementationOnce(async () => {
        mocks.files.set("file:///cache/dl-v2.pdf", pdfBytesV2);
        return { uri: "file:///cache/dl-v2.pdf", share, dispose: disposeV2 };
      })
      .mockImplementationOnce(async () => {
        mocks.files.set("file:///cache/dl-env-b.pdf", pdfBytesV1);
        return { uri: "file:///cache/dl-env-b.pdf", share, dispose: disposeEnvB };
      })
      .mockImplementationOnce(async () => {
        mocks.files.set("file:///cache/dl-v2-again.pdf", pdfBytesV2);
        return { uri: "file:///cache/dl-v2-again.pdf", share, dispose: vi.fn() };
      });

    const identityV1 = {
      environmentId: envA,
      resourceKey: '["media-file","t1","/repo/sample.pdf"]',
      fileRevision: "1:2:1024:100:100",
    };
    const first = await preparePdfPreview(
      "https://remote.test/api/assets/tok-1/sample.pdf",
      new AbortController().signal,
      identityV1,
    );
    expect(first?.uri).toBe("file:///cache/dl-v1.pdf");
    first?.dispose();
    expect(mocks.download).toHaveBeenCalledTimes(1);

    // Same process reopen after fresh URL mint: unchanged fileRevision hits in-memory cache without re-downloading.
    const sameRevisionNewToken = await preparePdfFirstPagePreview(
      "https://remote.test/api/assets/tok-2/sample.pdf#page=1",
      new AbortController().signal,
      identityV1,
    );
    expect(sameRevisionNewToken?.kind).toBe("full");
    expect(sameRevisionNewToken?.uri).toBe("file:///cache/dl-v1.pdf");
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.download).toHaveBeenCalledTimes(1);
    sameRevisionNewToken?.dispose();

    // Same path replaced on disk -> fresh URL mint reports a new fileRevision -> misses old entry, downloads v2, disposes v1.
    const identityV2 = { ...identityV1, fileRevision: "1:3:2048:200:200" };
    const updated = await preparePdfPreview(
      "https://remote.test/api/assets/tok-3/sample.pdf",
      new AbortController().signal,
      identityV2,
    );
    expect(updated?.uri).toBe("file:///cache/dl-v2.pdf");
    expect(mocks.download).toHaveBeenCalledTimes(2);
    expect(disposeV1).toHaveBeenCalledOnce();
    updated?.dispose();

    // Separate environment entry survives clearing envA.
    const identityEnvB = {
      environmentId: envB,
      resourceKey: '["media-file","t2","/repo/other.pdf"]',
      fileRevision: "9:9:512:1:1",
    };
    const envBFile = await preparePdfPreview(
      "https://remote.test/api/assets/tok-b/other.pdf",
      new AbortController().signal,
      identityEnvB,
    );
    envBFile?.dispose();
    expect(mocks.download).toHaveBeenCalledTimes(3);

    await clearPdfPreviewCacheForEnvironment(envA);
    expect(disposeV2).toHaveBeenCalledOnce();
    expect(disposeEnvB).not.toHaveBeenCalled();

    // envB still hits in-memory cache; envA misses and downloads again.
    const envBAgain = await preparePdfFirstPagePreview(
      "https://remote.test/api/assets/tok-b2/other.pdf",
      new AbortController().signal,
      identityEnvB,
    );
    expect(envBAgain?.kind).toBe("full");
    expect(envBAgain?.uri).toBe("file:///cache/dl-env-b.pdf");
    expect(mocks.download).toHaveBeenCalledTimes(3);
    envBAgain?.dispose();

    const envAAgain = await preparePdfPreview(
      "https://remote.test/api/assets/tok-4/sample.pdf",
      new AbortController().signal,
      identityV2,
    );
    expect(envAAgain?.uri).toBe("file:///cache/dl-v2-again.pdf");
    expect(mocks.download).toHaveBeenCalledTimes(4);
    envAAgain?.dispose();
  });
});
