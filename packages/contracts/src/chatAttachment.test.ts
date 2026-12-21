import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  CHAT_IMAGE_TINY_PREVIEW_MAX_CHARS,
  ChatAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "./chatAttachment.ts";

const decodeAttachment = Schema.decodeUnknownEffect(ChatAttachment);
const encodeAttachment = Schema.encodeEffect(ChatAttachment);

it.effect("tolerates attachment types from newer builds", () =>
  Effect.gen(function* () {
    const attachment = yield* decodeAttachment({
      type: "somethingnew",
      id: "thread-1-00000000-0000-4000-8000-000000000003-glb",
      name: "scene.glb",
      mimeType: "model/gltf-binary",
      sizeBytes: 12,
    });
    assert.strictEqual(attachment.type, "somethingnew");
  }),
);

it.effect("writes a file past the usual cap in a form older readers accept", () =>
  Effect.gen(function* () {
    const sizeBytes = 300 * 1024 * 1024;
    const file = {
      type: "file" as const,
      id: "thread-1-00000000-0000-4000-8000-000000000004-mp4",
      name: "recording.mp4",
      mimeType: "video/mp4",
      sizeBytes,
    };
    const wire = yield* encodeAttachment(file);
    // Older readers reject the whole thread when `sizeBytes` is past the cap they know.
    assert.deepStrictEqual(wire, {
      ...file,
      sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      fullSizeBytes: sizeBytes,
    });
    assert.deepStrictEqual(yield* decodeAttachment(wire), file);
  }),
);

it.effect(
  "accepts optional bounded inline tiny preview on image attachments and rejects oversized ones",
  () =>
    Effect.gen(function* () {
      const valid = {
        type: "image" as const,
        id: "thread-1-00000000-0000-4000-8000-000000000005",
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 120_000,
        preview: {
          dataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
          width: 1920,
          height: 1080,
        },
      };
      assert.deepStrictEqual(yield* decodeAttachment(valid), valid);

      // Backward-compatible: older servers omit `preview`.
      const legacy = {
        type: "image" as const,
        id: "thread-1-00000000-0000-4000-8000-000000000006",
        name: "legacy.png",
        mimeType: "image/png",
        sizeBytes: 120_000,
      };
      assert.deepStrictEqual(yield* decodeAttachment(legacy), legacy);

      const oversized = {
        ...valid,
        preview: {
          dataUrl: `data:image/jpeg;base64,${"A".repeat(CHAT_IMAGE_TINY_PREVIEW_MAX_CHARS)}`,
          width: 1920,
          height: 1080,
        },
      };
      const exit = yield* Effect.exit(decodeAttachment(oversized));
      assert.strictEqual(exit._tag, "Failure");
    }),
);
