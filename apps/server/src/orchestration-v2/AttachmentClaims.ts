import * as FileSystem from "effect/FileSystem";
import {
  ChatAttachmentId,
  getProviderAttachmentLimitError,
  type ChatAttachment,
  type ChatImageAttachment,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isSvgAttachment } from "@t3tools/shared/image";

import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  planAttachmentClaim,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import {
  aliasImagePreviewCacheForFile,
  getOrCreateTinyImagePreview,
  hasPendingPrewarmForFile,
  scheduleImagePreviewPrewarm,
} from "../assets/imagePreview.ts";
import * as DocumentText from "../provider/DocumentText.ts";

/** Total wall-clock budget shared across all image attachments in one send so sending never stalls. */
const CLAIM_TINY_PREVIEW_TOTAL_BUDGET_MS = 120;

function isChatImageAttachment(attachment: ChatAttachment): attachment is ChatImageAttachment {
  return attachment.type === "image";
}

export class AttachmentClaimError extends Schema.TaggedError<AttachmentClaimError>()(
  "AttachmentClaimError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const validateAttachmentLimits = Effect.fn("AttachmentClaims.validateAttachmentLimits")(
  function* (attachments: ReadonlyArray<ChatAttachment>) {
    const error = getProviderAttachmentLimitError(attachments);
    if (error) return yield* new AttachmentClaimError({ message: error });
  },
);

export interface ClaimedAttachments {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly claimedPaths: ReadonlyArray<string>;
}

export function attachmentIsPendingUpload(attachment: ChatAttachment): boolean {
  return parseThreadSegmentFromAttachmentId(attachment.id) === PENDING_ATTACHMENT_THREAD_SEGMENT;
}

/** Remove partial claims only before dispatch, or after proving they were not accepted. */
export const releaseClaimedAttachments = Effect.fn("AttachmentClaims.releaseClaimedAttachments")(
  function* (claimedPaths: ReadonlyArray<string>) {
    if (claimedPaths.length === 0) return;
    const fileSystem = yield* FileSystem.FileSystem;
    yield* Effect.forEach(
      claimedPaths,
      (path) =>
        fileSystem
          .remove(path)
          .pipe(
            Effect.ignore,
            Effect.andThen(fileSystem.remove(`${path}.txt`, { force: true }).pipe(Effect.ignore)),
          ),
      {
        concurrency: 1,
        discard: true,
      },
    ).pipe(Effect.uninterruptible);
  },
);

/** Copies preserve the pending retry source after failed bootstrap; the pending sweep reclaims it. */
export const claimPendingAttachments = Effect.fn("AttachmentClaims.claimPendingAttachments")(
  function* (input: {
    readonly threadId: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
  }) {
    yield* validateAttachmentLimits(input.attachments);
    if (
      new Set(input.attachments.map((attachment) => attachment.id)).size !==
      input.attachments.length
    ) {
      return yield* new AttachmentClaimError({
        message: "Duplicate attachment ids are not allowed.",
      });
    }
    if (!input.attachments.some(attachmentIsPendingUpload)) {
      return { attachments: input.attachments, claimedPaths: [] } satisfies ClaimedAttachments;
    }
    const serverConfig = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const claimedPaths: string[] = [];
    const claimedImageAliases: Array<{
      readonly index: number;
      readonly fromPath: string;
      readonly finalPath: string;
      readonly mimeType: string;
    }> = [];
    const documents = yield* DocumentText.DocumentText;
    const attachments = yield* Effect.forEach(
      input.attachments.map((attachment, index) => ({ attachment, index })),
      ({ attachment, index }) =>
        Effect.gen(function* () {
          if (!attachmentIsPendingUpload(attachment)) {
            return attachment;
          }
          const claim = planAttachmentClaim({
            attachmentsDir: serverConfig.attachmentsDir,
            threadId: input.threadId,
            attachmentId: attachment.id,
          });
          if (!claim.ok) {
            return yield* new AttachmentClaimError({
              message: `Attachment '${attachment.name}' cannot be sent: ${claim.reason}.`,
            });
          }
          const info = yield* fileSystem.stat(claim.currentPath).pipe(
            Effect.mapError(
              (cause) =>
                new AttachmentClaimError({
                  message: `Attachment '${attachment.name}' cannot be sent: attachment not found.`,
                  cause,
                }),
            ),
          );
          if (Number(info.size) !== attachment.sizeBytes) {
            return yield* new AttachmentClaimError({
              message: `Attachment '${attachment.name}' cannot be sent: stored size does not match.`,
            });
          }
          const normalized: ChatAttachment = {
            ...attachment,
            id: ChatAttachmentId.make(claim.finalId),
            name:
              attachment.type === "file" &&
              isSvgAttachment(attachment) &&
              !/\.svg$/i.test(attachment.name)
                ? `${attachment.name}.svg`
                : attachment.name,
            mimeType: attachment.mimeType.toLowerCase(),
          };
          const expectedPath = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment: normalized,
          });
          if (expectedPath !== claim.finalPath) {
            return yield* new AttachmentClaimError({
              message: `Attachment '${attachment.name}' cannot be sent: attachment type does not match the upload.`,
            });
          }
          // Copies isolate edits from the retry source. Keep the uncancellable copy and rollback registration
          // uninterruptible so cleanup always sees completed writes.
          yield* fileSystem.copyFile(claim.currentPath, claim.finalPath).pipe(
            Effect.mapError(
              (cause) =>
                new AttachmentClaimError({
                  message: `Failed to claim attachment '${attachment.name}' for this thread.`,
                  cause,
                }),
            ),
            Effect.andThen(Effect.sync(() => claimedPaths.push(claim.finalPath))),
            Effect.uninterruptible,
          );
          if (normalized.type === "image") {
            claimedImageAliases.push({
              index,
              fromPath: claim.currentPath,
              finalPath: claim.finalPath,
              mimeType: normalized.mimeType,
            });
          } else {
            const sidecar = `${claim.currentPath}.txt`;
            if (yield* fileSystem.exists(sidecar).pipe(Effect.orElseSucceed(() => false))) {
              yield* fileSystem.copyFile(sidecar, `${claim.finalPath}.txt`).pipe(
                Effect.andThen(Effect.sync(() => claimedPaths.push(`${claim.finalPath}.txt`))),
                Effect.onError(() =>
                  fileSystem.remove(`${claim.finalPath}.txt`, { force: true }).pipe(Effect.ignore),
                ),
                Effect.uninterruptible,
                Effect.ignore,
              );
            } else {
              const extracted = yield* documents.ensure(claim.finalPath);
              if (extracted) claimedPaths.push(extracted);
            }
          }
          return normalized;
        }),
      { concurrency: 1 },
    ).pipe(Effect.onError(() => releaseClaimedAttachments(claimedPaths)));

    if (claimedImageAliases.length === 0) {
      return { attachments, claimedPaths } satisfies ClaimedAttachments;
    }

    // Resolve tiny inline previews concurrently without stalling sends on unfinished upload prewarms:
    // - If upload prewarm already finished, `waitMs: 0` aliases all variants + tiny in <1ms.
    // - If upload prewarm is still running, `waitMs: 0` attaches a background continuation and returns immediately.
    // - Only if no upload prewarm exists at all, try a tiny-only decode within one shared deadline.
    const enrichedAttachments: Array<ChatAttachment> = [...attachments];
    const deadlineMs = performance.now() + CLAIM_TINY_PREVIEW_TOTAL_BUDGET_MS;
    yield* Effect.forEach(
      claimedImageAliases,
      (entry) =>
        Effect.promise(async () => {
          const aliasedTiny = await aliasImagePreviewCacheForFile(entry.fromPath, entry.finalPath, {
            waitMs: 0,
          });
          let tiny = aliasedTiny;
          if (!tiny && !hasPendingPrewarmForFile(entry.finalPath)) {
            const remainingMs = Math.max(0, Math.floor(deadlineMs - performance.now()));
            if (remainingMs > 0) {
              tiny = await getOrCreateTinyImagePreview({
                filePath: entry.finalPath,
                mimeType: entry.mimeType,
                timeoutMs: remainingMs,
                tinyOnly: true,
              });
            }
            scheduleImagePreviewPrewarm({
              filePath: entry.finalPath,
              mimeType: entry.mimeType,
            });
          }
          if (tiny) {
            const current = enrichedAttachments[entry.index];
            if (current && isChatImageAttachment(current)) {
              const updated: ChatImageAttachment = { ...current, preview: tiny };
              enrichedAttachments[entry.index] = updated;
            }
          }
        }),
      { concurrency: "unbounded", discard: true },
    );

    return { attachments: enrichedAttachments, claimedPaths } satisfies ClaimedAttachments;
  },
);
