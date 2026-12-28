import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { thumbHashToAverageRGBA } from "thumbhash";

import { readViewedImageSize } from "./MessageMediaSizes.ts";

const RED_PNG_3X2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEklEQVR42mM8oaHBAAZMDDAAABSMARxuXRE+AAAAAElFTkSuQmCC",
  "base64",
);

it.layer(NodeServices.layer)("readViewedImageSize", (it) => {
  it.effect("reads the image a tool opened, but never touches a network path", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "viewed-image-" });
      yield* fileSystem.writeFile(path.join(root, "shot 100%25#1.png"), RED_PNG_3X2);
      const opened: string[] = [];
      const read = (viewedPath: string) =>
        readViewedImageSize(viewedPath, root).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            realPath: (file) => {
              opened.push(file);
              return fileSystem.realPath(file);
            },
          }),
        );

      const size = yield* read("shot 100%25#1.png");
      assert.deepInclude(size, { width: 3, height: 2 });
      const preview = thumbHashToAverageRGBA(Buffer.from(size?.thumbHash ?? "", "base64"));
      assert.closeTo(preview.r, 200 / 255, 0.05);
      assert.closeTo(preview.g, 40 / 255, 0.05);
      assert.closeTo(preview.b, 40 / 255, 0.05);
      assert.lengthOf(opened, 1);

      // Windows signs in to a share's host as soon as anything opens the path.
      for (const share of [
        "\\\\host\\share\\x.png",
        "//host/share/x.png",
        "file://host/share/x.png",
      ]) {
        assert.isNull(yield* read(share));
      }
      assert.lengthOf(opened, 1);
    }),
  );
});
