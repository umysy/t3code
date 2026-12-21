import * as NodeWorkerThreads from "node:worker_threads";

import { transformImagePreviewBundle, type ImagePreviewRequest } from "./imagePreviewCodec.ts";

interface WorkerJobRequest {
  readonly id: number;
  readonly sourceBytes: Uint8Array;
  readonly mimeType: string;
  readonly requests: ReadonlyArray<ImagePreviewRequest>;
  readonly includeTiny: boolean;
}

const port = NodeWorkerThreads.parentPort;
if (port !== null) {
  port.on("message", (job: WorkerJobRequest) => {
    try {
      const bundle = transformImagePreviewBundle(
        job.sourceBytes,
        job.mimeType,
        job.requests,
        job.includeTiny,
      );
      const transferList: Array<ArrayBuffer> = [];
      for (const item of bundle.variants) {
        if (item.result !== null) {
          const buf = item.result.bytes.buffer;
          if (
            buf instanceof ArrayBuffer &&
            item.result.bytes.byteOffset === 0 &&
            item.result.bytes.byteLength === buf.byteLength
          ) {
            transferList.push(buf);
          }
        }
      }
      port.postMessage({ id: job.id, ok: true, bundle }, transferList);
    } catch (error) {
      port.postMessage({
        id: job.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
