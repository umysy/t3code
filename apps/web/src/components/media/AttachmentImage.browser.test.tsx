import { EnvironmentId } from "@t3tools/contracts";
import { act, render, type Screen } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";
import { AttachmentImage } from "./AttachmentImage";
import { decodeImagePreview } from "../files/decodeImagePreview";

vi.mock("../files/decodeImagePreview", () => ({
  decodeImagePreview: vi.fn(),
}));

const revokeUrl = vi.fn();
const bitmap = new Blob(["png"], { type: "image/png" });

function setup() {
  revokeUrl.mockReset();
  vi.mocked(decodeImagePreview).mockReset().mockResolvedValue(bitmap);
}

function image(screen: Screen) {
  const img = screen.container.querySelector("img");
  expect(img).not.toBeNull();
  return img!;
}

// Stands in for the browser failing to decode the current source.
async function failDecode(screen: Screen) {
  const img = image(screen);
  await act(() => {
    img.dispatchEvent(new Event("error"));
  });
  await act(() => vi.dynamicImportSettled());
  return img;
}

it.each([
  { name: "photo.HEIC", mimeType: undefined, heif: true },
  { name: "scan.TIFF", mimeType: undefined, heif: false },
])(
  "converts $name after native decoding fails and releases its preview",
  async ({ name, mimeType, heif }) => {
    setup();
    using _createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:jpeg");
    using _revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(revokeUrl);
    await using screen = await render(
      <AttachmentImage src="https://environment.test/photo" name={name} mimeType={mimeType} />,
    );
    expect(decodeImagePreview).not.toHaveBeenCalled();
    await failDecode(screen);
    expect(image(screen).getAttribute("src")).toBe("blob:jpeg");
    expect(decodeImagePreview).toHaveBeenCalledWith(
      "https://environment.test/photo",
      heif,
      expect.any(AbortSignal),
      false,
    );
    await screen.unmount();
    expect(revokeUrl).toHaveBeenCalledWith("blob:jpeg");
  },
);

it("renders tiny inline preview immediately and swaps cleanly without flicker when crisp image loads", async () => {
  const tinyDataUrl =
    "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  await using screen = await render(
    <AttachmentImage
      src={tinyDataUrl}
      name="photo.png"
      mimeType="image/png"
      tinyPreview={{ dataUrl: tinyDataUrl, width: 1920, height: 1080 }}
      alt="photo.png"
    />,
  );
  // Crisp image is mounted; once it loads, the tiny backdrop disappears without error.
  const crisp = screen.container.querySelector('img[alt="photo.png"]');
  expect(crisp).not.toBeNull();
  await act(() => {
    crisp!.dispatchEvent(new Event("load"));
  });
  expect(screen.container.querySelector('[data-tiny-preview="true"]')).toBeNull();
});

it("sends large originals directly to the browser decoder without a duplicate download", async () => {
  const url = "https://environment.test/large.png";
  const originalFetch = globalThis.fetch;
  const largeImageRequest = vi.fn(() => Promise.resolve(new Response(null, { status: 404 })));
  using _fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, options) =>
      input === url ? largeImageRequest() : originalFetch(input, options),
    );
  await using screen = await render(
    <AttachmentImage
      name="large.png"
      src={url}
      environmentId={EnvironmentId.make("large-image-test")}
      cacheResourceKey="attachment:large"
      sizeBytes={5 * 1024 * 1024}
    />,
  );
  await vi.waitFor(() => expect(image(screen).getAttribute("src")).toBe(url));
  expect(largeImageRequest).not.toHaveBeenCalled();
});

it.each([
  {
    label: "loopback URL",
    src: "http://127.0.0.1:4123/api/assets/tok/photo.png",
    isLocalFile: false,
  },
  {
    label: "local desktop host",
    src: "https://host.local.test/api/assets/tok/photo.png",
    isLocalFile: true,
  },
])(
  "bypasses cross-session JS cache for $label and passes src directly to img",
  async ({ src, isLocalFile }) => {
    const originalFetch = globalThis.fetch;
    const cacheFetch = vi.fn(() => Promise.resolve(new Response(null, { status: 404 })));
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, options) =>
        input === src ? cacheFetch() : originalFetch(input, options),
      );
    await using screen = await render(
      <AttachmentImage
        name="photo.png"
        mimeType="image/png"
        src={src}
        isLocalFile={isLocalFile}
        environmentId={EnvironmentId.make("local-bypass-test")}
        cacheResourceKey="attachment:local-1"
        sizeBytes={256 * 1024}
      />,
    );
    expect(image(screen).getAttribute("src")).toBe(src);
    expect(cacheFetch).not.toHaveBeenCalled();
  },
);
