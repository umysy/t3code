import * as DocumentText from "../provider/DocumentText.ts";
// oxlint-disable effecttsgo/node-builtin-import -- seeds and lists attachment files synchronously to assert what a claim keeps
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  clearImagePreviewCacheForTesting,
  drainImagePreviewPrewarmsForTesting,
  encodePng,
  getOrCreateImagePreview,
  scheduleImagePreviewPrewarm,
  shutdownImagePreviewWorkersForTesting,
} from "../assets/imagePreview.ts";
import {
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { attachmentIsPendingUpload, claimPendingAttachments } from "./AttachmentClaims.ts";

const layerTest = Layer.mergeAll(NodeServices.layer).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-attachment-claims-" })),
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
);

const stagePendingUpload = Effect.fn("test.stagePendingUpload")(function* (input: {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const pendingId = createPendingAttachmentId();
  const attachment: ChatAttachment = {
    type: "image",
    id: ChatAttachmentId.make(pendingId!),
    name: input.name,
    mimeType: input.mimeType,
    sizeBytes: input.bytes.byteLength,
  };
  yield* Effect.sync(() => {
    NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`), input.bytes);
  });
  return attachment;
});

describe("AttachmentClaims", () => {
  it.effect("claims a pending upload into the thread store and rewrites the id", () =>
    Effect.gen(function* () {
      const pending = yield* stagePendingUpload({
        name: "screenshot.png",
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
      });
      const config = yield* ServerConfig.ServerConfig;

      const claimed = yield* claimPendingAttachments({
        threadId: "thread-claims-1",
        attachments: [pending],
      });

      expect(claimed.attachments).toHaveLength(1);
      const attachment = claimed.attachments[0]!;
      expect(attachmentIsPendingUpload(attachment)).toBe(false);
      expect(parseThreadSegmentFromAttachmentId(attachment.id)).toBe("thread-claims-1");
      expect(claimed.claimedPaths).toHaveLength(1);
      expect(NodeFS.existsSync(claimed.claimedPaths[0]!)).toBe(true);
      const pendingFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("pending-"),
      );
      expect(pendingFiles).toHaveLength(1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects a size mismatch and cleans up earlier claims from the batch", () =>
    Effect.gen(function* () {
      const good = yield* stagePendingUpload({
        name: "one.png",
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
      });
      const staged = yield* stagePendingUpload({
        name: "two.png",
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
      });
      const mismatched = { ...staged, sizeBytes: 999 };
      const config = yield* ServerConfig.ServerConfig;

      const result = yield* Effect.exit(
        claimPendingAttachments({
          threadId: "thread-claims-4",
          attachments: [good, mismatched],
        }),
      );

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        const error = result.cause;
        expect(String(error)).toContain("stored size does not match");
      }
      const claimedFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-claims-4-"),
      );
      expect(claimedFiles).toHaveLength(0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("aliases in-flight upload prewarms onto claimed copies without duplicate decode", () =>
    Effect.gen(function* () {
      clearImagePreviewCacheForTesting();
      const width = 1280;
      const height = 720;
      const rgba = new Uint8Array(width * height * 4);
      let seed = 0x13579bdf;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          seed = (seed * 1664525 + 1013904223) >>> 0;
          const i = (y * width + x) * 4;
          rgba[i] = Math.floor((x / width) * 200) + ((seed >>> 27) & 0x1f);
          rgba[i + 1] = Math.floor((y / height) * 200) + ((seed >>> 22) & 0x1f);
          rgba[i + 2] = ((x * 7 + y * 13) ^ (seed >>> 24)) & 0xff;
          rgba[i + 3] = 255;
        }
      }
      const png = encodePng(rgba, width, height);
      expect(png.byteLength).toBeGreaterThan(64 * 1024);
      const pendingA = yield* stagePendingUpload({
        name: "a.png",
        bytes: png,
        mimeType: "image/png",
      });
      const pendingB = yield* stagePendingUpload({
        name: "b.png",
        bytes: png,
        mimeType: "image/png",
      });
      const config = yield* ServerConfig.ServerConfig;

      // Start background upload prewarm right before claiming.
      scheduleImagePreviewPrewarm({
        filePath: NodePath.join(config.attachmentsDir, `${pendingA.id}.png`),
        mimeType: "image/png",
      });
      scheduleImagePreviewPrewarm({
        filePath: NodePath.join(config.attachmentsDir, `${pendingB.id}.png`),
        mimeType: "image/png",
      });

      const claimed = yield* claimPendingAttachments({
        threadId: "thread-claims-5",
        attachments: [pendingA, pendingB],
      });
      expect(claimed.attachments).toHaveLength(2);

      // Once background prewarms settle, both claimed copies must hit cache without re-reading disk.
      yield* Effect.promise(() => drainImagePreviewPrewarmsForTesting());
      for (const claimedPath of claimed.claimedPaths) {
        const st = NodeFS.statSync(claimedPath, { bigint: true });
        const rev = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        let readCalls = 0;
        const hit = yield* Effect.promise(() =>
          getOrCreateImagePreview({
            cacheKey: `${claimedPath}:${rev}`,
            mimeType: "image/png",
            sourceSize: png.byteLength,
            request: { maxWidth: 640, quality: 80 },
            readSource: async () => {
              readCalls++;
              return png;
            },
          }),
        );
        expect(hit).not.toBeNull();
        expect(readCalls).toBe(0);
      }
      yield* Effect.promise(() => shutdownImagePreviewWorkersForTesting());
    }).pipe(Effect.provide(layerTest)),
  );
});
