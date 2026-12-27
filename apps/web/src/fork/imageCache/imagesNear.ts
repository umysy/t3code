import type { LegendListRef } from "@legendapp/list/react";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { classifyMarkdownImageSource } from "@t3tools/shared/markdownLinks";

import type { MessagesTimelineRow } from "../../components/chat/MessagesTimeline.logic";
import { selectMessageImageResources } from "../../session-logic";

export interface ImagesNearTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly cwd: string | undefined;
}

/** The images of the messages within `reach` pixels of the screen, nearest and earlier ones first. */
export function imagesNear(
  rows: ReadonlyArray<MessagesTimelineRow>,
  list: Pick<
    ReturnType<LegendListRef["getState"]>,
    "start" | "end" | "scroll" | "scrollLength" | "positionAtIndex" | "sizeAtIndex"
  >,
  reach: number,
  thread: Pick<ImagesNearTarget, "threadId" | "cwd">,
): ReadonlyArray<AssetResource> {
  const images: Array<AssetResource> = [];
  const add = (row: MessagesTimelineRow | undefined) => {
    if (row?.kind !== "message") return;
    images.push(...selectMessageImageResources(row.message.attachments));
    // Recorded sizes name the host files a reply embeds, so its Markdown needs no second parse.
    for (const destination of Object.keys(row.message.mediaSizes ?? {})) {
      const source = classifyMarkdownImageSource(destination, thread.cwd);
      if (source._tag !== "WorkspaceFile" || thread.threadId === null) continue;
      images.push({
        _tag: "media-file",
        threadId: thread.threadId,
        path: source.path,
        ...(source.relative ? { hostOnly: true as const } : {}),
      });
    }
  };
  const top = list.scroll - reach;
  const bottom = list.scroll + list.scrollLength + reach;
  for (let index = list.start - 1; index >= 0; index -= 1) {
    if (list.positionAtIndex(index) + list.sizeAtIndex(index) < top) break;
    add(rows[index]);
  }
  for (let index = list.end + 1; index < rows.length; index += 1) {
    if (list.positionAtIndex(index) > bottom) break;
    add(rows[index]);
  }
  return images;
}
