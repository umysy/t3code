import { act, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  AuthFilesystemReadScope,
  EnvironmentId,
  SOURCE_CONTROL_MEDIA_ASSET,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { downloadAttachmentForPreview } from "../../lib/attachmentDownload";
import type { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import type { useMediaActions } from "../../state/mediaActions";

const harness = vi.hoisted(() => ({
  refreshAssetUrl:
    vi.fn<(environmentId: string, resource: { url: string }) => Promise<string | null>>(),
  resolveAssetUrlSuccess: vi.fn<
    (
      environmentId: string,
      resource: unknown,
      signal?: AbortSignal,
      options?: { readonly forceRefresh?: boolean },
    ) => Promise<{
      readonly _tag: "Success";
      readonly url: string;
      readonly fileRevision?: string;
    } | null>
  >(),
  peekReusableAssetUrl: vi.fn<() => string | null>(() => null),
  peekReusableAssetState: vi.fn<
    () => { readonly url: string; readonly fileRevision?: string } | null
  >(() => null),
  alert: vi.fn(),
  share: vi.fn<typeof downloadAndShareAttachment>(),
  download: vi.fn<typeof downloadAttachmentForPreview>(),
  fetch: vi.fn<typeof fetch>(),
  previews: [] as unknown[],
  mounts: 0,
  presentationFinished: false,
}));

vi.mock("../../state/assets", () => ({
  isMutableAssetResource: (resource: { readonly _tag: string }) =>
    resource._tag === "media-file" ||
    resource._tag === "workspace-file" ||
    resource._tag === "draft-workspace-file",
  refreshAssetUrl: harness.refreshAssetUrl,
  resolveAssetUrl: harness.refreshAssetUrl,
  resolveAssetUrlSuccess: async (
    environmentId: string,
    resource: { url: string },
    signal?: AbortSignal,
    options?: { readonly forceRefresh?: boolean },
  ) => {
    if (harness.resolveAssetUrlSuccess.getMockImplementation()) {
      return harness.resolveAssetUrlSuccess(environmentId, resource, signal, options);
    }
    const url = await harness.refreshAssetUrl(environmentId, resource);
    return url ? { _tag: "Success" as const, url } : null;
  },
  peekReusableAssetUrl: harness.peekReusableAssetUrl,
  peekReusableAssetState: harness.peekReusableAssetState,
  useRefreshAssetUrl: (environmentId: string, resource: { url: string }) => () =>
    harness.refreshAssetUrl(environmentId, resource),
}));
vi.mock("../../lib/localAttachmentPreview", () => ({ loadLocalAttachmentPreview: vi.fn() }));
vi.mock("expo/fetch", () => ({ fetch: harness.fetch }));
vi.mock("../../lib/attachmentDownload", () => ({
  writeGeneratedAttachmentFile: () => ({ uri: "file:///cache/page.pdf", dispose: () => {} }),
  downloadAndShareAttachment: harness.share,
  downloadAttachmentForPreview: harness.download,
  nativeViewerErrorMessage: () => "",
  shareLocalAttachment: vi.fn(),
}));
vi.mock("../../lib/previewPresentation", () => ({ usePreviewPresentation: () => {} }));
vi.mock("./Dialog", () => ({ alert: harness.alert }));
vi.mock("./Button", () => ({ Button: () => null }));
vi.mock("./SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("./AppText", () => ({ AppText: () => null }));
vi.mock("../PdfPreview", () => import("../PdfPreview.android"));
vi.mock("../../features/files/FilePasswordPrompt", () => ({ FilePasswordPrompt: () => null }));
vi.mock("../../features/files/FilePreviewFeedback", () => ({
  FilePreviewLoading: ({ message }: { message: string }) => <p>{message}</p>,
  FilePreviewNotice: ({ title }: { title: string }) => <p>{title}</p>,
}));
vi.mock("./ControlPill", () => ({
  ControlPill: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("react-native-pdf-jsi", () => ({
  default: ({ source, onPageChange }: { source: { uri: string }; onPageChange: () => void }) => (
    <button data-pdf={source.uri} onClick={onPageChange}>
      Project manual
    </button>
  ),
}));
vi.mock("expo-file-system", () => ({
  File: class {
    open() {
      return { readBytes: () => new TextEncoder().encode("%PDF-"), close: () => {} };
    }
  },
  FileMode: { ReadOnly: "r" },
}));
vi.mock("../MediaPreviewHeader", () => ({
  MediaPreviewHeader: ({ media }: { media: ReturnType<typeof useMediaActions> }) =>
    media.actions
      .filter(({ id }) => id === "save" || id === "save-to-library")
      .map(({ id, disabled, run, title }) => (
        <button
          key={id}
          data-action={id === "save" ? "share" : id}
          disabled={disabled}
          onClick={run}
        >
          {title}
        </button>
      )),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: (environmentId: string) => environmentId },
}));
const grant = { authenticated: true, scopes: [AuthFilesystemReadScope] };
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: grant, error: null }),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => AsyncResult.success(grant) },
}));
vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-haptics", () => ({ notificationAsync: vi.fn() }));
vi.mock("react-native", () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
  Platform: { OS: "android", Version: 35 },
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
vi.mock("react-native-image-viewing", () => ({
  default: function ImageViewing(props: {
    images: readonly { uri?: string }[];
    imageIndex: number;
    HeaderComponent?: ComponentType<{ imageIndex: number }>;
  }) {
    useState(() => harness.mounts++);
    harness.previews.push({
      kind: "image",
      images: props.images,
      selectedIndex: props.imageIndex,
    });
    const [index, setIndex] = useState(props.imageIndex);
    const Header = props.HeaderComponent;
    if (!Header) return null;
    return (
      <>
        <Header imageIndex={index} />
        {props.images.map(({ uri }, imageIndex) => (
          <button key={uri} data-page={imageIndex} onClick={() => setIndex(imageIndex)} />
        ))}
      </>
    );
  },
}));

import { FilePreviewModal as AndroidFilePreviewModal } from "./FilePreviewModal.android";
import type { FilePreviewItem, FilePreviewViewerProps } from "./FilePreviewModal.types";
import { FilePreviewSession } from "./FilePreviewSession";
import { resetPdfPreviewMemoryCacheForTesting } from "../../lib/pdfPreview";

function Viewer(props: FilePreviewViewerProps) {
  useState(() => harness.mounts++);
  harness.previews.push(props.source);
  const { onPresent } = props;
  // Stands in for the native presentation starting.
  useEffect(() => onPresent?.(() => harness.presentationFinished), [onPresent]);
  return null;
}

const environmentId = EnvironmentId.make("environment");
const image = (url: string): FilePreviewItem => ({
  kind: "image",
  environmentId,
  resource: { _tag: SOURCE_CONTROL_MEDIA_ASSET, cwd: "/repo", url },
});

async function openGallery(
  selected: FilePreviewItem,
  gallery: readonly FilePreviewItem[],
  progressiveGallery: boolean,
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.previews.length = 0;
  harness.mounts = 0;
  harness.alert.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  const onRequestClose = vi.fn();
  const source = { ...selected, gallery };
  await act(async () =>
    root.render(
      progressiveGallery ? (
        <FilePreviewSession
          source={source}
          onRequestClose={onRequestClose}
          progressiveGallery
          Viewer={Viewer}
        />
      ) : (
        <AndroidFilePreviewModal source={source} onRequestClose={onRequestClose} />
      ),
    ),
  );
  return {
    container,
    onRequestClose,
    [Symbol.asyncDispose]: () => act(async () => root.unmount()),
  };
}

it.each([true, false])(
  "keeps the gallery stable while a sibling is still resolving (progressive: %s)",
  async (progressiveGallery) => {
    const slow = Promise.withResolvers<string>();
    harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) =>
      resource.url.endsWith("slow.png") ? slow.promise : "https://signed.test/a.png",
    );
    const selected = image("https://github.com/a.png");
    await using _preview = await openGallery(
      selected,
      [image("https://github.com/slow.png"), selected],
      progressiveGallery,
    );

    if (progressiveGallery) {
      expect(harness.previews.at(-1)).toMatchObject({
        kind: "image",
        selectedIndex: 1,
        images: [
          expect.not.objectContaining({ uri: expect.anything() }),
          { uri: "https://signed.test/a.png" },
        ],
      });
    } else {
      expect(harness.previews).toEqual([]);
    }
    await act(async () => slow.resolve("https://signed.test/slow.png"));
    expect(harness.previews.at(-1)).toMatchObject({
      selectedIndex: 1,
      images: [{ uri: "https://signed.test/slow.png" }, { uri: "https://signed.test/a.png" }],
    });
    expect(harness.mounts).toBe(1);
  },
);

it.each([
  // The progressive viewer already gave the missing image a page; a viewer that waits opens without it.
  [
    true,
    1,
    [{ failed: true }, { uri: "https://signed.test/a.png" }, { uri: "https://signed.test/c.png" }],
  ],
  [false, 0, [{ uri: "https://signed.test/a.png" }, { uri: "https://signed.test/c.png" }]],
])(
  "opens the gallery when a sibling cannot be resolved (progressive: %s)",
  async (progressiveGallery, selectedIndex, images) => {
    harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
      if (resource.url.endsWith("missing.png")) throw new Error("not found");
      return `https://signed.test/${resource.url.split("/").pop()}`;
    });
    const selected = image("https://github.com/a.png");
    await using preview = await openGallery(
      selected,
      [image("https://github.com/missing.png"), selected, image("https://github.com/c.png")],
      progressiveGallery,
    );

    expect(preview.onRequestClose).not.toHaveBeenCalled();
    expect(harness.alert).not.toHaveBeenCalled();
    expect(harness.previews.at(-1)).toEqual({
      kind: "image",
      selectedIndex,
      images: images.map((page) => expect.objectContaining(page)),
    });
  },
);

it("closes the preview when the selected image cannot be resolved", async () => {
  harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
    if (resource.url.endsWith("missing.png")) throw new Error("not found");
    return `https://signed.test/${resource.url.split("/").pop()}`;
  });
  const selected = image("https://github.com/missing.png");
  await using preview = await openGallery(
    selected,
    [image("https://github.com/a.png"), selected],
    true,
  );

  expect(preview.onRequestClose).toHaveBeenCalledOnce();
  expect(harness.alert).toHaveBeenCalledOnce();
});

it("loads a workspace PDF when retried after reconnecting through a new address", async () => {
  const unavailableUrl = "https://previous.test/manual.pdf";
  const currentUrl = "https://reconnected.test/manual.pdf";
  const localPdf = "file:///cache/manual.pdf";
  const resource = {
    _tag: "workspace-file",
    threadId: ThreadId.make("thread"),
    path: "/repo/manual.pdf",
  } as const;
  const pdf = {
    kind: "pdf",
    name: "manual.pdf",
    uri: unavailableUrl,
    actionsSource: { name: "manual.pdf", mimeType: "application/pdf", environmentId, resource },
  } as const;
  let reachableUrl: string | null = null;
  harness.refreshAssetUrl.mockImplementation(async () => reachableUrl);
  harness.download.mockImplementation(async ({ url }) => {
    if (url !== reachableUrl) throw new Error("Address unreachable");
    return { uri: localPdf, share: async () => {}, dispose: () => {} };
  });
  await using preview = await openGallery(pdf, [], false);
  expect(preview.container.textContent).toContain("Could not load PDF");

  reachableUrl = currentUrl;
  const retry = [...preview.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Try again",
  )!;
  await act(async () => retry.click());
  expect(preview.container.textContent).toContain("Loading PDF...");
  await act(async () => preview.container.querySelector<HTMLButtonElement>("[data-pdf]")!.click());
  expect(preview.container.textContent).toBe("Project manual");
});

it("keeps the rendered single page visible until the full PDF paints", async () => {
  const uri = "https://remote.test/api/assets/tok.sig/book.pdf";
  const resource = {
    _tag: "workspace-file",
    threadId: ThreadId.make("thread"),
    path: "/book.pdf",
  } as const;
  const pdf = {
    kind: "pdf",
    name: "book.pdf",
    uri,
    actionsSource: { name: "book.pdf", mimeType: "application/pdf", environmentId, resource },
  } as const;
  harness.fetch.mockResolvedValueOnce(
    new Response("%PDF-", {
      headers: { "content-length": "5", "x-t3-pdf-preview": "page", "x-t3-pdf-page-count": "5" },
    }),
  );
  harness.download.mockClear().mockResolvedValueOnce({
    uri: "file:///cache/full.pdf",
    share: async () => {},
    dispose: () => {},
  });
  await using preview = await openGallery(pdf, [], false);
  const page = () =>
    preview.container.querySelector<HTMLButtonElement>('[data-pdf="file:///cache/page.pdf"]');
  const full = () =>
    preview.container.querySelector<HTMLButtonElement>('[data-pdf="file:///cache/full.pdf"]');
  const first = page();
  expect(first).not.toBeNull();
  expect(harness.download).not.toHaveBeenCalled();
  await act(async () => first!.click());
  expect(preview.container.textContent).not.toContain("Loading PDF...");
  expect(page()).toBe(first);
  const documentView = full();
  expect(documentView).not.toBeNull();
  await act(async () => documentView!.click());
  expect(page()).toBeNull();
  expect(full()).toBe(documentView);
});

it.each([
  {
    label: "media-file",
    resource: { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/sample.pdf" },
  },
  {
    label: "workspace-file",
    resource: {
      _tag: "workspace-file",
      threadId: ThreadId.make("thread"),
      path: "docs/sample.pdf",
    },
  },
  {
    label: "draft-workspace-file",
    resource: { _tag: "draft-workspace-file", cwd: "/repo", path: "docs/sample.pdf" },
  },
] as const)(
  "re-mints and shows updated bytes when a same-path mutable $label PDF is replaced in the same process",
  async ({ resource }) => {
    resetPdfPreviewMemoryCacheForTesting();
    const cachedV1 = {
      _tag: "Success" as const,
      url: "https://remote.test/api/assets/tok-v1/sample.pdf",
      fileRevision: "1:1:122850:100:100",
    };
    const freshV2 = {
      _tag: "Success" as const,
      url: "https://remote.test/api/assets/tok-v2/sample.pdf",
      fileRevision: "1:2:39145:200:200",
    };
    let current = cachedV1;
    harness.peekReusableAssetUrl.mockImplementation(() => cachedV1.url);
    harness.peekReusableAssetState.mockImplementation(() => cachedV1);
    harness.resolveAssetUrlSuccess.mockReset().mockImplementation(async (_e, _r, _s, options) => {
      // Simulate real resolveAssetUrlSuccess returning stale cache unless forceRefresh is true.
      if (options?.forceRefresh !== true) return cachedV1;
      return current;
    });
    harness.fetch.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
    harness.download.mockReset().mockImplementation(async ({ url }) => ({
      uri: url.includes("tok-v2") ? "file:///cache/new-v2.pdf" : "file:///cache/old-v1.pdf",
      share: async () => {},
      dispose: () => {},
    }));

    const pdf: FilePreviewItem = {
      kind: "pdf",
      name: "sample.pdf",
      environmentId,
      resource,
    };

    // First open sees v1.
    {
      await using first = await openGallery(pdf, [], false);
      const renderedV1 = first.container.querySelector<HTMLButtonElement>(
        '[data-pdf="file:///cache/old-v1.pdf"]',
      );
      expect(renderedV1).not.toBeNull();
    }

    // Replace the file at the exact same path on disk while keeping the same process alive.
    current = freshV2;

    // Second open must forceRefresh (never reuse cached v1 URL/revision) and render v2 without flashing v1.
    const pendingV2 = Promise.withResolvers<typeof freshV2>();
    harness.resolveAssetUrlSuccess.mockImplementationOnce(async (_e, _r, _s, options) => {
      expect(options?.forceRefresh).toBe(true);
      return pendingV2.promise;
    });
    await using second = await openGallery(pdf, [], false);
    // Must not flash the old v1 PDF before the fresh URL resolves.
    expect(second.container.querySelector('[data-pdf="file:///cache/old-v1.pdf"]')).toBeNull();

    await act(async () => pendingV2.resolve(freshV2));
    expect(second.container.querySelector('[data-pdf="file:///cache/new-v2.pdf"]')).not.toBeNull();
    expect(second.container.querySelector('[data-pdf="file:///cache/old-v1.pdf"]')).toBeNull();
  },
);

it("keeps session-current URL reuse for immutable attachment PDFs", async () => {
  resetPdfPreviewMemoryCacheForTesting();
  harness.peekReusableAssetUrl.mockReset().mockReturnValue(null);
  harness.peekReusableAssetState.mockReset().mockReturnValue(null);
  harness.resolveAssetUrlSuccess.mockReset().mockResolvedValue({
    _tag: "Success",
    url: "https://remote.test/api/assets/att-1/manual.pdf",
  });
  harness.fetch.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  harness.download.mockReset().mockResolvedValue({
    uri: "file:///cache/att-1.pdf",
    share: async () => {},
    dispose: () => {},
  });
  const pdf: FilePreviewItem = {
    kind: "pdf",
    name: "manual.pdf",
    environmentId,
    resource: { _tag: "attachment", attachmentId: "att-1" },
  };
  await using preview = await openGallery(pdf, [], false);
  expect(harness.resolveAssetUrlSuccess).toHaveBeenCalledWith(
    environmentId,
    pdf.resource,
    expect.any(AbortSignal),
    undefined,
  );
  expect(preview.container.querySelector('[data-pdf="file:///cache/att-1.pdf"]')).not.toBeNull();
});
