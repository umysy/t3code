import { sharedTransferSpeedEstimator } from "@t3tools/client-runtime/transfer-speed";
import { EnvironmentId } from "@t3tools/contracts";
import { lazy, Suspense } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";
import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import { decodeImagePreview } from "./decodeImagePreview";
import PreviewImageContent from "./PreviewImageContent";
import { PreviewError } from "./previewFailure";

vi.mock("./decodeImagePreview", () => ({ decodeImagePreview: vi.fn() }));

function png(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas.toDataURL("image/png");
}

it("fits the image inside a pane with a fractional width", async () => {
  const host = document.createElement("div");
  host.style.cssText = "display:flex;flex-direction:column;width:500.5px;height:600px";
  await using _screen = await render(
    <PreviewImageContent src={png(1600, 900)} name="wide.png" mimeType="image/png" />,
    { container: host },
  );
  const image = host.querySelector("img")!;
  const padding = 32;

  await vi.waitFor(() => {
    const width = image.getBoundingClientRect().width + padding;
    expect(width).toBeGreaterThan(499.5);
    expect(width).toBeLessThanOrEqual(500.5);
  });
});

it("attributes a loaded workspace image to its environment exactly once", async () => {
  const session = cdp();
  const src = "https://image.example.test/api/assets/test/large.png";
  const environmentId = EnvironmentId.make("workspace-images");
  const fulfill = ({ requestId }: { requestId: string }) => {
    void session.send("Fetch.fulfillRequest", {
      requestId,
      responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "image/png" }],
      body: png(100, 100).split(",")[1]!,
    });
  };
  session.on("Fetch.requestPaused", fulfill);
  await session.send("Fetch.enable", { patterns: [{ urlPattern: src }] });
  try {
    const original = performance.getEntriesByName.bind(performance);
    using _timing = vi.spyOn(performance, "getEntriesByName").mockImplementation((name, type) =>
      name === src
        ? [
            {
              name,
              startTime: 12,
              requestStart: 13,
              responseStart: 75,
              responseEnd: 275,
              transferSize: 500300,
              encodedBodySize: 500000,
            } as PerformanceResourceTiming,
          ]
        : original(name, type),
    );
    await using screen = await render(
      <PreviewImageContent src={src} environmentId={environmentId} name="large.png" />,
    );
    await vi.waitFor(() => expect(screen.container.querySelector("img")?.naturalWidth).toBe(100));
    await vi.waitFor(() =>
      expect(sharedTransferSpeedEstimator.getSnapshot(src, environmentId).sampleCount).toBe(1),
    );
    expect(sharedTransferSpeedEstimator.getSnapshot(src).sampleCount).toBe(0);
  } finally {
    sharedTransferSpeedEstimator.resetEnvironment(environmentId);
    session.off("Fetch.requestPaused", fulfill);
    await session.send("Fetch.disable");
  }
});

it("cancels the pending image request when the preview closes", async () => {
  const session = cdp();
  const paused = vi.fn<(event: { networkId?: string }) => void>();
  const failed = vi.fn();
  session.on("Fetch.requestPaused", paused);
  session.on("Network.loadingFailed", failed);
  await session.send("Network.enable");
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-preview.png" }] });
  try {
    const preview = () => (
      <PreviewImageContent src="/pending-preview.png" name="pending-preview.png" />
    );
    // A render discarded before commit must not keep the same request alive.
    const Pending = lazy(() => Promise.withResolvers<never>().promise);
    await using screen = await render(
      <Suspense fallback={null}>
        {preview()}
        <Pending />
      </Suspense>,
    );
    await screen.rerender(preview());
    await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1));
    const requestId = paused.mock.calls[0]![0].networkId;
    expect(requestId).toBeDefined();
    expect(screen.container.querySelector("img")?.complete).toBe(false);
    await screen.unmount();
    await vi.waitFor(() =>
      expect(failed).toHaveBeenCalledWith(expect.objectContaining({ requestId, canceled: true })),
    );
  } finally {
    session.off("Fetch.requestPaused", paused);
    session.off("Network.loadingFailed", failed);
    await session.send("Fetch.disable");
    await session.send("Network.disable");
  }
});

it("fits a retried TIFF to the pane and follows later resizes", async () => {
  const host = document.createElement("div");
  host.style.cssText = "display:flex;flex-direction:column;width:500px;height:600px";
  const decoded = await fetch(png(1600, 900)).then((response) => response.blob());
  vi.mocked(decodeImagePreview)
    .mockRejectedValueOnce(
      new PreviewError({ code: "document-too-large", sizeBytes: 51 * 1024 * 1024 }),
    )
    .mockResolvedValueOnce(decoded);
  await using screen = await render(
    <PreviewImageContent src="data:image/tiff,invalid" name="scan.tiff" />,
    { container: host },
  );

  await screen.getByRole("button", { name: "Load anyway" }).click();
  await vi.waitFor(() => {
    expect(host.querySelector("img")?.getBoundingClientRect().width).toBeCloseTo(468);
  });

  host.style.width = "340px";
  await vi.waitFor(() => {
    expect(host.querySelector("img")?.getBoundingClientRect().width).toBeCloseTo(308);
  });
});
