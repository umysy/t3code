// oxlint-disable effecttsgo/node-builtin-import -- Effect's spawner would end DevDesk with the scope of the call.
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import { DesktopIpc, makeIpcMethod } from "../ipc/DesktopIpc.ts";
import { DEVDESK_OPEN_CHANNEL, DEVDESK_STATUS_CHANNEL } from "./channel.ts";
import { documentSignal, type Renderer } from "./documentSignal.ts";
import { devDeskRecordPath, makeDevDeskLauncher } from "./DevDeskLauncher.ts";

const { logWarning } = makeComponentLogger("devdesk");

const Result = Schema.Literals(["accepted", "not-installed", "incompatible", "unavailable"]);
const Status = Schema.Literals(["ready", "not-installed", "incompatible", "unavailable"]);

export const installDevDeskIpc = Effect.gen(function* () {
  const ipc = yield* DesktopIpc;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  // DevDesk exists for Windows only, and the preload offers it nowhere else.
  if (environment.platform !== "win32") return;
  const env = yield* HostProcess.Environment;
  const launcher = makeDevDeskLauncher({
    recordPath: devDeskRecordPath(
      env.LOCALAPPDATA ?? environment.path.join(environment.homeDirectory, "AppData", "Local"),
    ),
    env,
    spawn: NodeChildProcess.spawn,
  });
  yield* ipc.handle(
    makeIpcMethod({
      channel: DEVDESK_STATUS_CHANNEL,
      payload: Schema.Void,
      result: Status,
      handler: () => Effect.promise(launcher.status),
    }),
  );
  // `DesktopIpc` has already refused every sender but the top frame of the main window.
  yield* ipc.handle(
    makeIpcMethod({
      channel: DEVDESK_OPEN_CHANNEL,
      // The launcher checks it, so that a bad message is answered and not thrown.
      payload: Schema.Unknown,
      result: Result,
      handler: Effect.fn("desktop.ipc.devdesk.open")(function* (message, event) {
        const signal = documentSignal(event?.sender as Renderer | undefined);
        const result = yield* Effect.promise(() => launcher.open(message, signal));
        if (result !== "accepted" && !signal.aborted)
          yield* logWarning("DevDesk did not open", { result });
        return result;
      }),
    }),
  );
});
