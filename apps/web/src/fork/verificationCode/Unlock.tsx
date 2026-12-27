import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { VerificationCodeRefusedError } from "@t3tools/contracts/fork/verificationCode";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react";
import { LockIcon } from "lucide-react";
import { type ReactElement, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "~/components/ui/dialog";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useAtomCommand } from "~/state/use-atom-command";
import { memoryWindowBridge } from "../memoryWindow/bridge";
import { EraseFailedNotice, EraseStorageNotice } from "../memoryWindow/EraseStorageNotice";
import { PairAgainNotice } from "./PairAgainNotice";
import { environmentUnlock, mustPairAgainAtom, useLockedHosts } from "./state";
import { UnlockForm } from "./UnlockForm";

interface LockedHostProps {
  readonly environmentId: EnvironmentId;
  readonly host: string;
}

const isRefusal = Schema.is(VerificationCodeRefusedError);

function Unlock(props: LockedHostProps) {
  const memoryWindow = memoryWindowBridge();
  const mustPairAgain = useAtomValue(mustPairAgainAtom(props.environmentId));
  if (mustPairAgain) return <PairAgainNotice {...props} />;
  return memoryWindow?.active === false ? (
    <EraseStorageNotice host={props.host} memoryWindow={memoryWindow} />
  ) : (
    <>
      {memoryWindow?.eraseFailed ? <EraseFailedNotice /> : null}
      <EnterCode {...props} />
    </>
  );
}

function EnterCode({ environmentId, host }: LockedHostProps) {
  const gt = useGT();
  const m = useMessages();
  const lock = AsyncResult.getOrElse(
    useAtomValue(environmentUnlock.lock(environmentId)),
    () => undefined,
  );
  const checkLock = useAtomCommand(environmentUnlock.checkLock, { reportFailure: false });
  const unlock = useAtomCommand(environmentUnlock.unlock, { reportFailure: false });
  return (
    <UnlockForm
      key={environmentId}
      host={host}
      lock={lock ?? { state: "locked" }}
      checkLock={async () => {
        const result = await checkLock(environmentId);
        return result._tag === "Success" ? (result.value ?? null) : null;
      }}
      unlock={async (code) => {
        const result = await unlock({ environmentId, code });
        if (result._tag === "Success") return { ok: true, wrongCodes: result.value.wrongCodes };
        if (isAtomCommandInterrupted(result)) return { ok: false, error: null };
        const error = squashAtomCommandFailure(result);
        if (isRefusal(error)) return { ok: false, error };
        return {
          ok: false,
          error:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`An error occurred.`,
        };
      }}
    />
  );
}

function LockedTitle({ host }: Pick<LockedHostProps, "host">) {
  return (
    <T>
      <Var>{host}</Var> is locked
    </T>
  );
}

/** In place of what a locked machine would show. */
export function UnlockPanel({ environmentId, host }: LockedHostProps) {
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <LockIcon />
        </EmptyMedia>
        <EmptyTitle>
          <LockedTitle host={host} />
        </EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <Unlock environmentId={environmentId} host={host} />
      </EmptyContent>
    </Empty>
  );
}

/** Fills the main window, which can only be moved by its header. */
export function UnlockPage(props: LockedHostProps) {
  return (
    <>
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <UnlockPanel {...props} />
    </>
  );
}

/** For a window that has nothing else to show: asks which machine to open when several could. */
export function UnlockAnyPage() {
  const hosts = useLockedHosts();
  const [chosen, setChosen] = useState<EnvironmentId | null>(null);
  const only = hosts.size === 1 ? hosts.keys().next().value : undefined;
  const environmentId = chosen !== null && hosts.has(chosen) ? chosen : only;
  const host = environmentId === undefined ? undefined : hosts.get(environmentId);
  if (environmentId !== undefined && host !== undefined) {
    return <UnlockPage environmentId={environmentId} host={host} />;
  }
  return (
    <>
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <LockIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>Which machine do you want to unlock?</T>
          </EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          {[...hosts].map(([id, name]) => (
            <Button key={id} variant="outline" onClick={() => setChosen(id)}>
              {name}
            </Button>
          ))}
        </EmptyContent>
      </Empty>
    </>
  );
}

/** `trigger` opens the code entry over the current page. */
export function UnlockDialog({
  environmentId,
  host,
  trigger,
}: LockedHostProps & { readonly trigger: ReactElement }) {
  return (
    <Dialog>
      <DialogTrigger render={trigger} />
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            <LockedTitle host={host} />
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <Unlock environmentId={environmentId} host={host} />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

export function UnlockButton(props: LockedHostProps) {
  const gt = useGT();
  return (
    <UnlockDialog
      {...props}
      trigger={
        <Button size="xs" variant="outline">
          {gt({ context: "verb, opens a locked machine with a code" })`Unlock`}
        </Button>
      }
    />
  );
}
