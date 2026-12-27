import { useAtomValue } from "@effect/atom-react";
import type { DesktopMemoryWindow } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, Var } from "gt-react";
import { useState } from "react";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { codeHostsAtom } from "./codeHosts";
import { readDeviceKey } from "./deviceKey";

/** Versions that left the key to the window's storage could not export it. */
const pairedByOlderVersionAtom = Atom.make(readDeviceKey.pipe(Effect.map((key) => key === null)));

/** Shows with each unlock while the disk still holds what should be gone. */
export function EraseFailedNotice() {
  return (
    <Alert variant="warning">
      <AlertDescription>
        <T>
          T3 Code couldn’t erase the conversations it saved on this computer before. It tries again
          each time this computer locks or sleeps, and when T3 Code starts.
        </T>
      </AlertDescription>
    </Alert>
  );
}

/** Comes before the first code: a window that shows a locked machine stores nothing on disk. */
export function EraseStorageNotice({
  host,
  memoryWindow,
}: {
  readonly host: string;
  readonly memoryWindow: DesktopMemoryWindow;
}) {
  const hosts = useAtomValue(codeHostsAtom);
  const pairAgain = AsyncResult.getOrElse(useAtomValue(pairedByOlderVersionAtom), () => false);
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex flex-col items-center gap-4 text-sm text-muted-foreground">
      <p>
        <T>
          Before you unlock <Var>{host}</Var>, T3 Code has to stop saving conversations on this
          computer. This erases what it saved here, including messages you haven’t sent. From then
          on, drafts are also lost when this computer locks or sleeps.
        </T>
      </p>
      {pairAgain ? (
        <p>
          <T>
            This computer was paired by an older version of T3 Code, so you need to pair it again
            afterwards.
          </T>
        </p>
      ) : null}
      <Button
        disabled={busy || hosts === null}
        onClick={() => {
          if (hosts === null) return;
          setBusy(true);
          // The window closes and opens again once the desktop app knows.
          memoryWindow.setHosts(hosts).catch(() => setBusy(false));
        }}
      >
        <T>Erase and continue</T>
      </Button>
    </div>
  );
}
